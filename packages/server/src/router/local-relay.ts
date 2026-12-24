/**
 * An agent whose own settings send every prompt to a program on this computer (ANTHROPIC_BASE_URL=http://127.0.0.1:8045 and the like)
 * cannot answer while that program is off: it waits minutes for it and fails with nothing useful. This finds that out in a moment,
 * for any agent: its settings files are read for a base-URL variable that points at this computer, and the port is tried once.
 * Only the variable's name and address are read; nothing is changed and no other value is kept.
 */
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

export interface LocalRelay {
  file: string;
  key: string;
  url: string;
  port: number;
}

const FILES = ["settings.json", "settings.local.json", "config.json", "config.toml", "config.yaml", ".env"];
/** An environment-style name (all capitals) applies to the whole agent; a provider entry in lower case is one choice among several. */
const BASE_URL = /["']?([A-Z][A-Z0-9_]*(?:BASE_URL|API_BASE|ENDPOINT))["']?\s*[:=]\s*["']?(https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::(\d{1,5}))?[^\s"',}]*)/;

/** The program on this computer an agent's own settings send its prompts to, or null. `commands` are the agent's program names. */
export function localRelayOf(commands: readonly string[], home = os.homedir()): LocalRelay | null {
  for (const command of commands) {
    for (const dir of [path.join(home, "." + command), path.join(home, ".config", command)]) {
      for (const name of FILES) {
        let text: string;
        try {
          text = fs.readFileSync(path.join(dir, name), "utf8");
        } catch {
          continue;
        }
        const hit = BASE_URL.exec(text);
        if (hit === null) continue;
        const url = new URL(hit[2]!);
        return { file: path.join(dir, name), key: hit[1]!, url: url.origin, port: hit[3] !== undefined ? Number(hit[3]) : url.protocol === "https:" ? 443 : 80 };
      }
    }
  }
  return null;
}

/** Whether anything listens on a port of this computer. */
export function listening(port: number, timeoutMs = 1500): Promise<boolean> {
  const tryHost = (host: string) => new Promise<boolean>((resolve) => {
    const socket = net.connect({ port, host });
    const done = (ok: boolean) => { socket.destroy(); resolve(ok); };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
  return Promise.all([tryHost("127.0.0.1"), tryHost("::1")]).then((r) => r.some(Boolean));
}

const seen = new Map<number, { at: number; up: boolean }>();
/** Whether the program behind a local address runs, remembered for a few seconds (the provider list asks for several at once, often). */
export async function localServerUp(baseUrl: string): Promise<boolean> {
  const url = new URL(baseUrl);
  const port = url.port !== "" ? Number(url.port) : url.protocol === "https:" ? 443 : 80;
  const known = seen.get(port);
  if (known !== undefined && Date.now() - known.at < 5_000) return known.up;
  const up = await listening(port, 400);
  seen.set(port, { at: Date.now(), up });
  return up;
}

/** The relay an agent depends on when it is not running; null when there is none or it is up. */
export async function deadLocalRelay(commands: readonly string[], home?: string): Promise<LocalRelay | null> {
  const relay = localRelayOf(commands, home);
  return relay === null || (await listening(relay.port)) ? null : relay;
}
