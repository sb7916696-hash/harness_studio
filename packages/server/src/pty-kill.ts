/**
 * Stops a process started in a pseudo-terminal (node-pty) cleanly.
 *
 * On Windows node-pty's `kill()` forks a small Node helper (`conpty_console_list_agent`) that attaches to the terminal's
 * console to list the processes still on it. When Harness-Studio runs without a console of its own (hidden background
 * launcher, a service, a test runner), that attach fails: the helper prints an "AttachConsole failed" stack trace into
 * the server's log (and, in the worst case, looks like a crash). The helper only exists to kill leftover children, so
 * on Windows the process tree is ended here first (hidden `taskkill /T`) and the helper is switched off before
 * node-pty's own `kill()` runs. Every other platform keeps node-pty's kill as it is.
 */
import { spawnSync } from "node:child_process";

/** Ends the process and its children. Synchronous and hidden, so nothing flashes up; never throws. */
export function killTreeSync(pid: number | undefined): void {
  if (pid === undefined || !Number.isInteger(pid) || pid <= 0) return;
  try {
    if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
    else {
      try {
        process.kill(-pid, "SIGKILL");
      } catch {
        process.kill(pid, "SIGKILL");
      }
    }
  } catch {
    /* already gone */
  }
}

interface NodePtyAgent {
  _getConsoleProcessList?: () => Promise<number[]>;
}

/** A node-pty terminal (or anything shaped like one). */
export interface ClosablePty {
  pid?: number;
  kill(): void;
}

/** node-pty's console-list helper forks Node and attaches to the terminal's console; that attach fails when the server has no console. */
function disableConsoleListHelper(pty: ClosablePty): void {
  const agent = (pty as unknown as { _agent?: NodePtyAgent })._agent;
  if (agent !== undefined && typeof agent._getConsoleProcessList === "function") agent._getConsoleProcessList = () => Promise.resolve([]);
}

/** Ends a PTY session: its process tree first (Windows), then the terminal itself, without node-pty's console-list helper. Never throws. */
export function quietPtyKill(pty: ClosablePty, opts: { isGone?: boolean } = {}): void {
  if (opts.isGone === true) return;
  if (process.platform === "win32") {
    disableConsoleListHelper(pty);
    killTreeSync(pty.pid);
  }
  try {
    pty.kill();
  } catch {
    /* gone */
  }
}
