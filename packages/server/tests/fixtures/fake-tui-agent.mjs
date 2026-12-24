// A stand-in interactive-only agent (no one-shot flag, no ACP, no server): a prompt on screen, one
// message in, an answer printed. Colours and cursor codes like a real TUI.
import fs from "node:fs";
process.stdout.write("\x1b[1;32mFake Agent\x1b[0m ready\r\n\x1b[36m> \x1b[0m");
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => {
  buf += d;
  if (!buf.includes("\r") && !buf.includes("\n")) return;
  const msg = buf.replace(/\x1b\[20[01]~/g, "");
  if (!msg.includes("Harness-Studio")) return; // wait for the whole pasted prompt
  if (process.env.FAKE_TUI_LOG) fs.appendFileSync(process.env.FAKE_TUI_LOG, msg);
  buf = "";
  setTimeout(() => {
    process.stdout.write("\r\n\x1b[2mthinking…\x1b[0m\r\n");
    process.stdout.write('<tool_call>{"name": "Write", "arguments": {"file_path": "probe.txt", "content": "ok"}}</tool_call>\r\n\x1b[36m> \x1b[0m');
  }, 200);
});
