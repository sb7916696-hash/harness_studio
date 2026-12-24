/** An app's own grey hint must not be taken for text the user wrote, and the user's text never for a hint. */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const HINTS = ["Ask Freebuff\u2026 Use / for commands, @ for files", "Type a message...", "Ask anything\u2026", "Message the agent, @ to mention files", "Plan, build, / for commands, @ for context", "Describe your task\u2026"];
const WRITTEN = ["Ask John about the invoice", "Type the letter to the bank and send it...", "Build me a snake game", "send 50 to anna", "Write a story about a dragon\u2026", "Message from mum: call me @ home"];

describe.runIf(process.platform === "win32")("telling a hint from the user's text", () => {
  it("knows hints by their words, without pressing a key", () => {
    const src = fs.readFileSync(path.join(import.meta.dirname, "../src/router/desktop/desktop-driver.ps1"), "utf8");
    const fn = /function Test-HintWords[\s\S]*?\n\}/.exec(src)![0];
    const script = fn + "\n$in = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('" + Buffer.from(JSON.stringify([...HINTS, ...WRITTEN])).toString("base64") + "')) | ConvertFrom-Json\n(@($in | ForEach-Object { [string](Test-HintWords $_) }) -join ',')";
    const out = execFileSync("powershell.exe", ["-NoProfile", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], { encoding: "utf8", windowsHide: true }).trim().split(",");
    expect(out).toEqual([...HINTS.map(() => "True"), ...WRITTEN.map(() => "False")]);
  }, 30_000);
});
