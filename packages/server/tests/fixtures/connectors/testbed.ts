/**
 * Shared definition of the synthetic test bed: the fake CLIs (real child processes), what the generic layer is
 * expected to conclude for each, and a local stand-in OpenAI-compatible endpoint. Used by the vitest file and by
 * scripts/live/connectors-testbed.ts, so both run the very same cases.
 */
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { MechanismId, Outcome, Target } from "../../../src/connectors/types.js";

const here = path.dirname(fileURLToPath(import.meta.url));
export const FAKES_JS = path.join(here, "fakes.mjs");
export const SHIM_CMD = path.join(here, "fake-shim.cmd");

export const fake = (kind: string): Target => ({ command: process.execPath, baseArgs: [FAKES_JS, "--fake=" + kind] });

export const TOKEN = "TOKEN-7731";
export const PROMPT = "Reply with the word " + TOKEN + " and nothing else.";

export interface BedCase {
  id: string;
  label: string;
  target: Target;
  /** Mechanism of the first way in the plan; null when the plan has no answering way. */
  top: MechanismId | null;
  /** Result of running the plan. */
  outcome: Outcome;
  /** Mechanism that finally answered (when outcome is ok). */
  answeredBy?: MechanismId;
  needsPty?: boolean;
  windowsOnly?: boolean;
  /** Shorter probe time box (hang cases). */
  timeoutMs?: number;
}

export const CASES: BedCase[] = [
  { id: "acp-stdio", label: "ACP over stdio", target: fake("acp"), top: "acp", outcome: "ok", answeredBy: "acp" },
  { id: "mcp-stdio", label: "MCP server over stdio (tools only)", target: fake("mcp"), top: null, outcome: "not-applicable" },
  { id: "headless-text", label: "headless -p, plain text", target: fake("headless-text"), top: "headless-text", outcome: "ok", answeredBy: "headless-text" },
  { id: "headless-stream-json", label: "headless -p, --output-format stream-json", target: fake("headless-json"), top: "headless-structured", outcome: "ok", answeredBy: "headless-structured" },
  { id: "exec-subcommand", label: "exec subcommand, --json events", target: fake("exec"), top: "headless-structured", outcome: "ok", answeredBy: "headless-structured" },
  { id: "message-flag", label: "--message (Aider-like) with banner", target: fake("message"), top: "headless-text", outcome: "ok", answeredBy: "headless-text" },
  { id: "pty-repl", label: "PTY-only REPL with > prompt", target: fake("pty-repl"), top: "pty", outcome: "ok", answeredBy: "pty", needsPty: true },
  { id: "pty-ansi-spinner-paste", label: "REPL with ANSI colours, spinner, bracketed paste", target: fake("repl-ansi"), top: "pty", outcome: "ok", answeredBy: "pty", needsPty: true },
  { id: "http-server", label: "serve subcommand, OpenAI-compatible HTTP", target: fake("http-serve"), top: "http-api", outcome: "ok", answeredBy: "http-api" },
  { id: "approval-flag", label: "needs an approval flag to run non-interactively", target: fake("approval"), top: "headless-text", outcome: "ok", answeredBy: "headless-text" },
  { id: "slow-start", label: "slow starter (1.5 s)", target: fake("slow-start"), top: "headless-text", outcome: "ok", answeredBy: "headless-text" },
  { id: "stdin-reader", label: "reads stdin until EOF before answering", target: fake("stdin-hang"), top: "headless-text", outcome: "ok", answeredBy: "headless-text" },
  { id: "login-required", label: "prints login required", target: fake("login"), top: "headless-text", outcome: "needs-login" },
  { id: "payment-required", label: "prints 402 / insufficient credits", target: fake("payment"), top: "headless-text", outcome: "needs-payment" },
  { id: "acp-advertised-but-broken", label: "acp advertised, handshake fails; -p works", target: fake("broken-acp"), top: "headless-text", outcome: "ok", answeredBy: "headless-text" },
  { id: "structured-broken-fallback", label: "stream-json crashes at run time; plain -p works", target: fake("broken-structured"), top: "headless-structured", outcome: "ok", answeredBy: "headless-text" },
  { id: "cmd-shim", label: "Windows .cmd shim", target: { command: SHIM_CMD }, top: "headless-text", outcome: "ok", answeredBy: "headless-text", windowsOnly: true },
  { id: "silent-no-way", label: "prints nothing at all", target: fake("silent"), top: null, outcome: "not-applicable" },
  { id: "hang-help", label: "--help never returns (grandchild left behind)", target: fake("hang"), top: null, outcome: "not-applicable", timeoutMs: 1500 },
  { id: "not-installed", label: "not on PATH", target: { command: "definitely-not-installed-cli-xyz" }, top: null, outcome: "not-applicable" },
];

export interface OpenAiMock {
  /** Includes /v1 */
  baseUrl: string;
  hits(): number;
  close(): Promise<void>;
}

export function startOpenAiMock(): Promise<OpenAiMock> {
  let hits = 0;
  const server = http.createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/v1/models") return void res.end(JSON.stringify({ data: [{ id: "fake-model" }] }));
    if (req.url === "/v1/chat/completions" && req.method === "POST") {
      let d = "";
      req.on("data", (c: Buffer) => (d += c.toString()));
      req.on("end", () => {
        hits++;
        const msgs = (JSON.parse(d) as { messages: Array<{ content: string }> }).messages;
        res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "LOCAL-ENDPOINT-ANSWER: " + (msgs.at(-1)?.content ?? "") } }] }));
      });
      return;
    }
    res.statusCode = 404;
    res.end("{}");
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as { port: number }).port;
      resolve({ baseUrl: "http://127.0.0.1:" + port + "/v1", hits: () => hits, close: () => new Promise((r) => server.close(() => r())) });
    });
  });
}
