/**
 * Harness-Studio connects every CLI agent it finds by itself: nobody tells it how to drive a given agent,
 * and the user is never handed a fix to carry out.
 *
 * The ladder, per agent, stopping at the first step that passes its REAL test:
 *
 *  1. LOCAL-HTTP: the agent's own server, when Harness-Studio knows its API (OpenCode's `serve`, whose
 *     OpenAPI document lists per-request tool switches, the model, tokens and structured errors).
 *     Its tools are switched off: the agent is only a brain, and Harness-Studio runs every command.
 *  2. CLI-HEADLESS: a one-shot flag its `--help` shows (`-p`, `--print`, `exec`, `run`…), in a
 *     read-only or plan mode the help lists, held to a JSON reply when the help offers that.
 *  3. ACP: recorded when the agent has it, but not used while "Require harness-owned writes" is on,
 *     because over ACP the agent edits files with its own tools.
 *  4. INTERACTIVE-ONLY: none of the above (Freebuff): the missing capability is named, and the agent
 *     can only work as an MCP worker while it is open.
 *
 * Two facts are kept apart (2026-11-07: Codex was called "connected" after one handshake, with no
 * subscription behind it):
 *  - handshakeOk: the protocol works (the server answered its health check, or the agent ran);
 *  - hasUsableQuota: a real model gave a real answer to a real small task in this session.
 * Only both together make an agent "connected", and the proof is made again on every start.
 *
 * An agent whose own settings send it to an API-key provider (Codex → OpenRouter) is labelled by
 * what really answers, and not used: the router does not use API keys (the user's choice).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { HarnessModelRequest } from "@harness-studio/providers";
import { agentEnv, agentFile, CLI_AGENTS, unwrapShim, type CliAgentDef } from "../agents.js";
import { readCli } from "../cli-reads.js";
import { textOf } from "../model-pool.js";
import { classifyUnavailable, describeUnavailable, type Unavailable } from "./availability.js";
import crypto from "node:crypto";
import { acpBrainStream, closeBrain } from "./acp-brain.js";
import { closeMcpAgent, mcpAgentStream } from "./mcp-agent.js";
import { ptyAgentStream } from "./pty-agent.js";
import { cliTextStream, type Way } from "./cli-text.js";
import { connectorHttpStream } from "./connector-streams.js";
import { applyInjection, prepareInjection, startCountingProxy, type EndpointLookup } from "./local-endpoint.js";
import { deriveEndpointInjection } from "../connectors/index.js";
import { COOKBOOK, type ApprovalPattern } from "../connectors/cookbook.js";
import { createRunSandbox, ephemeralArgs } from "./run-sandbox.js";
import { openCodeHandshake, openCodeServerStream } from "./opencode-server.js";
import { runHeadless, type Runner } from "./transports.js";
import { findWslCli, profileKey, realDeps, targetKey, validateUserCommand, type Target } from "../connectors/index.js";
import { discoverUnknown, explainPlan, notRunnable, recordProof, registerAgentDef, type UnknownCliHooks, type UnknownCliResult } from "./connector-bridge.js";
import type { LocalRelay } from "./local-relay.js";
import { describeTestSpend, notTestedNote, type ProbeConsent, type ProbeVerdict } from "./probe-consent.js";

/**
 * Whether an agent reached this way could edit files with its own tools: it has no read-only
 * mode, or in its try it did the work itself. Such a way runs only between a snapshot and a diff,
 * and only for an agent the user has given direct file access.
 */
export function wayMayAct(way: Way & { id?: string; actsItself?: boolean }): boolean {
  if (way.transport === "LOCAL-HTTP") return way.actsItself === true; // its tools are switched off per request
  if (way.transport === "CLI-ACP") return way.actsItself === true; // Harness-Studio refuses its edits, deletes and commands
  if (way.transport === "PTY") return true; // in its own terminal it keeps its own tools
  return way.actsItself === true || (way.id ?? "").startsWith("no read-only mode");
}

export interface WayOption extends Way {
  /** The model the proof answered with: null = the agent's own default model. */
  model?: string | null;
  /** In its try it did the work itself as well. */
  actsItself?: boolean;
  /** Short name of the way, e.g. "--mode plan · JSON shape · prompt inline". */
  id: string;
  /** The connector layer's planned-way id this option came from (CLIs found by the generic probes). */
  plannedId?: string;
}

/** Raised whenever the ways tried change, so results of an older finder are not kept. */
export const FINDER_VERSION = 11;
/** How long a connection proved with a real answer is trusted across restarts. */
export const KEEP_PROVED_MS = 24 * 60 * 60_000;
/** How long "no way found" stands for the same version: its service can have been down or its free use spent on the day it was tried. */
export const NO_WAY_KEEP_MS = 3 * 24 * 60 * 60_000;
/** How long an agent that could not be used is left alone before the background tries it again (states not listed are tried again at once). */
const HALF_DAY_MS = 12 * 60 * 60_000;
const LEAVE_ALONE_MS: Partial<Record<ConnectionState, number>> = { "quota exhausted": 3 * 60 * 60_000, "not signed in": HALF_DAY_MS, "needs sign-in": HALF_DAY_MS, "uses an API key": HALF_DAY_MS, "interactive only": HALF_DAY_MS };

/** The honest badge for how an agent is reached. */
export type TransportBadge = "CLI-ACP" | "LOCAL-HTTP" | "CLI-HEADLESS" | "MCP-SERVER" | "PTY" | "MCP-WORKER" | "API-KEY" | "INTERACTIVE-ONLY" | "DESKTOP";

export type ConnectionState = "connected" | "testing" | "not tested" | "quota exhausted" | "rate limited" | "busy" | "not signed in" | "needs sign-in" | "uses an API key" | "no way found" | "interactive only";

export interface Connection {
  agentId: string;
  name: string;
  agentVersion: string;
  state: ConnectionState;
  /** How it is reached (or would be). */
  transport: TransportBadge | null;
  way: WayOption | null;
  /** The protocol works: health check passed, or the agent ran and printed something. */
  handshakeOk: boolean;
  /** A real model gave a real answer to a real task, in this session. */
  hasUsableQuota: boolean;
  /** The model that really answered the proof, as the agent reported it; null when it doesn't say. */
  answeredModel: string | null;
  /** When an allowance or limit is in the way: which, and when it resets. */
  unavailable?: Unavailable;
  note: string;
  /** Every attempt, with the real command (prompt left out) and the real error. */
  tried: Array<{ way: string; transport: TransportBadge; command?: string; ok: boolean; ms: number; error?: string; answeredModel?: string | null }>;
  at: number;
  finder?: number;
  /** Why this connection is what it is: the connector layer's plan explanation and one line per way (autopilot and the inventory report show it). */
  explain?: string[];
  /** Set when the CLI is waiting for the user's account, not broken: a state, never a failure. */
  blocked?: "needs-login" | "needs-payment";
  /** Its own settings send every prompt to a program on this computer that is not running (router/local-relay.ts). */
  relayDown?: boolean;
  /** The cookbook approval flags its help listed (names only): kept so the approval gate still has them after a restart. */
  approvalFlags?: string[];
  /**
   * Ladder step "local endpoint": the CLI pointed at the harness's local OpenAI-compatible endpoint. "uses local model" only when that
   * endpoint's request counter moved during the proof; "no local endpoint" when nothing answers there (nothing is faked).
   */
  localModel?: { state: "uses local model" | "no local endpoint" | "not used"; endpoint: string | null; note: string };
}

/** Whether a connection is waiting for a sign-in or a payment (explicit, or read from its state and the unavailability behind it). */
export function blockedOf(c: Pick<Connection, "state" | "unavailable"> & { blocked?: Connection["blocked"] }): "needs-login" | "needs-payment" | null {
  if (c.blocked !== undefined) return c.blocked;
  if (c.unavailable?.state === "BILLING_REQUIRED") return "needs-payment";
  return c.state === "not signed in" || c.state === "needs sign-in" ? "needs-login" : null;
}

interface ConnectionsFile {
  version: 1;
  agents: Record<string, Connection>;
}

/** The cookbook approval flags a help text lists (as whole flags; a flag with a value needs the value in the help too). */
export function approvalOptionsFromHelp(help: string): ApprovalPattern[] {
  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return COOKBOOK.approval.filter((a) => new RegExp("(?:^|[\\s,|\\[=])" + esc(a.flag) + "(?![\\w-])").test(help) && (a.value === undefined || new RegExp("\\b" + esc(a.value) + "\\b", "i").test(help)));
}

/** The flags in a help text that keep an agent from changing anything itself. */
const READ_ONLY: Array<{ flag: string; value: string; when: RegExp }> = [
  { flag: "--mode", value: "plan", when: /--mode\b[^\n]*\bplan\b/ },
  { flag: "--permission-mode", value: "plan", when: /--permission-mode\b[\s\S]{0,400}?\bplan\b/ },
  { flag: "--approval-mode", value: "plan", when: /--approval-mode\b[\s\S]{0,400}?\bplan\b/ },
  { flag: "--sandbox", value: "read-only", when: /--sandbox\b[\s\S]{0,400}?read-only/ },
  { flag: "--agent", value: "plan", when: /--agent\b[^\n]*\bplan\b/ },
];

function withoutFlag(args: string[], flag: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === flag) {
      i++;
      continue;
    }
    out.push(args[i]!);
  }
  return out;
}

/** The one-shot ways an agent's help allows, best first. Only what the help shows is used. */
export function waysFromHelp(def: CliAgentDef, help: string, shell: boolean): WayOption[] {
  const base = def.args("{prompt}", "read", help);
  if (!base.includes("{prompt}")) return [];
  // Where the help lists a flag that stops the agent keeping this call's session, it is used.
  base.push(...ephemeralArgs(def.id, help).filter((f) => !base.includes(f)));
  // Its own read-only mode, if the default line doesn't already have one.
  let readOnly = base;
  let guard = READ_ONLY.find((r) => base.includes(r.flag))?.flag ?? null;
  if (guard === null) {
    const found = READ_ONLY.find((r) => r.when.test(help));
    if (found !== undefined) {
      readOnly = [...base, found.flag, found.value];
      guard = found.flag;
    }
  }
  // A forced reply shape, if the help offers one. Some take the schema's JSON, some a file with
  // it, some either: both are tried (the JSON only where no shell reads the command line).
  let shapedJson: string[] | null = null;
  let shapedFile: string[] | null = null;
  if (/--json-schema\b/.test(help)) {
    const plain = [...withoutFlag(withoutFlag(readOnly, "--output-format"), "--format"), ...(/--output-format\b/.test(help) ? ["--output-format", "json"] : [])];
    shapedJson = [...plain, "--json-schema", "{schemaJson}"];
    shapedFile = [...plain, "--json-schema", "{schema}"];
  } else if (/--output-schema\b/.test(help)) {
    shapedFile = [...readOnly, "--output-schema", "{schema}"];
  }
  const guardName = guard === null ? "no read-only mode" : readOnly.slice(readOnly.indexOf(guard), readOnly.indexOf(guard) + 2).join(" ");
  const ways: WayOption[] = [];
  const add = (args: string[] | null, inline: boolean, shape: "json" | "file" | null) => {
    if (args === null || ((inline || shape === "json") && shell)) return;
    const reply = shape === null ? "<tool_call> text" : shape === "json" ? "JSON shape" : "JSON shape (file)";
    const id = [guardName, reply, inline ? "prompt inline" : "prompt in a file"].join(" · ");
    if (!ways.some((w) => w.id === id)) ways.push({ id, args, inline, structured: shape !== null, transport: "CLI-HEADLESS" });
  };
  add(shapedJson, true, "json");
  add(shapedFile, true, "file");
  add(readOnly, true, null);
  add(shapedFile, false, "file");
  add(readOnly, false, null);
  return ways;
}

/** The small task each way is tried with. */
const PROBE: HarnessModelRequest = {
  model: "probe",
  system: "",
  tools: [{ name: "Write", description: "Write a file", parameters: { type: "object", properties: { file_path: { type: "string" }, content: { type: "string" } }, required: ["file_path", "content"] } as never }],
  messages: [{ id: "probe", role: "user", blocks: [{ kind: "text", text: "Create the file probe.txt containing the word ok." }] }],
};

/** Fresh live ACP sessions that must each pass the proof. */
export const ACP_PROOF_SAMPLES = 2;

// agy took 70–200 s for one small step here, so a try gets five minutes.
const TRY_MS = 300_000;

export interface TryResult {
  ok: boolean;
  ms: number;
  error?: string;
  actsItself?: boolean;
  answeredModel?: string | null;
  /** Something came back from the agent at all (its protocol works), even if not an answer. */
  handshake: boolean;
  unavailable?: Unavailable;
}

/**
 * One way, one try, with a real task: did a real model answer with the right command? Whether the
 * agent also did the work itself is checked on disk and recorded.
 */
export async function tryWay(agentId: string, way: Way, run: Runner, opts: { modelId?: string | null; timeoutMs?: number } = {}): Promise<TryResult> {
  const timeoutMs = opts.timeoutMs ?? TRY_MS;
  // The probe's folder is a harness-owned sandbox (not a bare temp dir), removed when the try ends.
  const sandbox = createRunSandbox({ taskId: "probe", agentId });
  const dir = sandbox.path("work");
  fs.mkdirSync(dir);
  const started = Date.now();
  const signal = AbortSignal.timeout(timeoutMs);
  let wrote = false;
  let said = "";
  let error: { kind?: string; status?: number; detail: string; retryAfterMs?: number } | undefined;
  let answeredModel: string | null | undefined;
  let modelSource: "reported" | "requested" | undefined;
  let anything = false;
  let wroteBoth = true;
  // Over ACP a single sample is not proof (defect D-1, 2026-11-24: OpenCode in plan mode passed one sample and
  // then answered "plan only, approve and I'll apply it" in the real task, 4 of 6 runs): two fresh live sessions
  // must each answer with the right command, and an answer without one ("Answered without a command") fails the way.
  const samples = way.transport === "CLI-ACP" ? ACP_PROOF_SAMPLES : 1;
  try {
    for (let n = 0; n < samples; n++) {
      let wroteNow = false;
      const probeKey = "probe-" + crypto.randomUUID();
      const stream = way.transport === "LOCAL-HTTP" && way.connector !== undefined
        ? connectorHttpStream(agentId, way, PROBE, dir, signal)
        : way.transport === "LOCAL-HTTP"
        ? openCodeServerStream(opts.modelId ?? "big-pickle", PROBE, dir, signal, way.structured)
        : way.transport === "CLI-ACP"
          ? acpBrainStream(probeKey, agentId, opts.modelId ?? null, PROBE, dir, signal)
          : way.transport === "MCP-SERVER" && way.file !== undefined
            ? mcpAgentStream(agentId, { file: way.file, args: way.args }, agentEnv(agentId, dir), PROBE, dir, signal)
            : way.transport === "PTY" && way.file !== undefined
              ? ptyAgentStream(agentId, { file: way.file, args: way.args }, agentEnv(agentId, dir), PROBE, dir, signal)
              : cliTextStream(agentId, opts.modelId ?? null, PROBE, dir, signal, run, way);
      const closeProbe = way.transport === "CLI-ACP" ? () => closeBrain(probeKey, agentId) : way.transport === "MCP-SERVER" ? () => closeMcpAgent(agentId, dir) : null;
      said = "";
      error = undefined;
      try {
        for await (const e of stream) {
          anything = true;
          if (e.type === "answered-by") {
            answeredModel = e.modelId;
            modelSource = e.modelSource;
          }
          else if (e.type === "tool-call" && /^write$/i.test(e.name) && e.argsDelta.includes("probe.txt")) wroteNow = true;
          else if (e.type === "text-delta") said += e.text;
          else if (e.type === "error") error = e.error;
        }
      } finally {
        await closeProbe?.();
      }
      wrote ||= wroteNow;
      if (!wroteNow) {
        wroteBoth = false;
        break;
      }
      if (fs.existsSync(path.join(dir, "probe.txt"))) break; // it did the work itself: nothing more to prove
    }
  } catch (e) {
    error = { detail: (e as Error).message };
    wroteBoth = false;
  }
  const actedItself = fs.existsSync(path.join(dir, "probe.txt"));
  sandbox.dispose();
  const ms = Date.now() - started;
  // Only a model the agent reported is called the one that answered; otherwise it's the one asked for.
  const shown = answeredModel === undefined ? undefined : answeredModel === null ? null : modelSource === "reported" ? answeredModel : answeredModel + " (requested; the agent doesn't report which model answered)";
  const base = { ms, ...(shown !== undefined ? { answeredModel: shown } : {}) };
  if ((wrote && wroteBoth) || actedItself) return { ok: true, handshake: true, ...base, ...(actedItself ? { actsItself: true } : {}) };
  // A request too big for a model says nothing about the agent being unavailable.
  const classified = error !== undefined ? (classifyUnavailable(error) ?? undefined) : undefined;
  const unavailable = classified?.state === "CONTEXT_LIMIT" ? undefined : classified;
  if (signal.aborted && !anything) return { ok: false, handshake: false, ...base, error: "No answer within " + Math.round(timeoutMs / 1000) + "s" };
  return { ok: false, handshake: anything, ...base, ...(unavailable !== undefined ? { unavailable } : {}), error: (error?.detail ?? (said.trim() !== "" ? "Answered without a command: " + said.trim().slice(0, 160) : "No answer")).replace(/\s+/g, " ").slice(0, 300) };
}

/** The command line a way runs, with the prompt and schema left out (for the record). */
function commandOf(file: string, way: WayOption): string {
  if (way.transport === "LOCAL-HTTP" && way.connector !== undefined) return path.basename(file) + " (local server found by probe)  →  POST /v1/chat/completions (its own tools not reachable)";
  if (way.transport === "LOCAL-HTTP") return path.basename(file) + " serve  →  POST /session/:id/prompt_async (all tools off)";
  if (way.transport === "CLI-ACP") return path.basename(file) + " acp  →  session/prompt (its edits, deletes and commands refused)";
  if (way.transport === "MCP-SERVER") return path.basename(file) + " " + way.args.join(" ") + "  →  tools/call (prompt tool from its schema, read-only where offered)";
  if (way.transport === "PTY") return path.basename(file) + "  (in a hidden terminal: prompt pasted, screen read)";
  return [path.basename(file), ...way.args.map((a) => (a === "{prompt}" ? "<prompt>" : a === "{schema}" ? "<schema file>" : a === "{schemaJson}" ? "<schema JSON>" : a))].join(" ");
}

/**
 * What really answers behind an agent, read from its own documented settings. Codex's
 * `~/.codex/config.toml` names a `model_provider`; anything but OpenAI's own sign-in is an
 * API-key provider (here: "openrouter", running on OpenRouter's free tier).
 */
export function apiKeyBacking(agentId: string, home = os.homedir()): string | null {
  if (agentId !== "codex") return null;
  try {
    const toml = fs.readFileSync(path.join(home, ".codex", "config.toml"), "utf8");
    const provider = /^\s*model_provider\s*=\s*"([^"]+)"/m.exec(toml)?.[1];
    const model = /^\s*model\s*=\s*"([^"]+)"/m.exec(toml)?.[1];
    if (provider !== undefined && provider !== "openai") return provider + (model !== undefined ? " (model " + model + ")" : "");
  } catch { /* no settings: Codex's default sign-in */ }
  return null;
}

export interface ConnectHooks {
  run?: Runner;
  help?: (def: CliAgentDef, file: string, args: string[]) => Promise<string>;
  locate?: (def: CliAgentDef) => Promise<string | null>;
  now?: () => number;
  /** The model to prove a way with (a free one from the agent's list). */
  probeModel?: (agentId: string) => string | null;
  /** More free models to try when the first one's allowance is used up (per-model limits). */
  probeModels?: (agentId: string) => string[];
  /** OpenCode's server health check (tests replace it). */
  openCodeHandshake?: () => Promise<{ ok: boolean; version: string | null; error?: string }>;
  /** A way was proved with a real answer: the model pool keeps it as that model's test (no second prompt). */
  onProved?: (agentId: string, modelId: string | null, ms: number) => void;
  /** The local program an agent's own settings depend on, when it is not running (absent: not looked for). */
  deadRelay?: (def: CliAgentDef) => Promise<LocalRelay | null>;
  /** Codex and the like: what really answers behind them (tests replace it). */
  apiKeyBacking?: (agentId: string) => string | null;
  /**
   * The generic connector layer for CLIs the table and catalog do not know (and for known ones whose help shows no way):
   * read-only probes, a learned profile per CLI, and the ways found. Absent: nothing is probed (tests, and the old behaviour).
   */
  unknownCli?: UnknownCliHooks;
  /**
   * Chooses the local OpenAI-compatible endpoint (resolveLocalEndpoint). Absent: the endpoint step is skipped. It runs only when every
   * other way failed, for a CLI whose help documents a base-URL flag, variable or config file.
   */
  localEndpoint?: () => Promise<EndpointLookup>;
  /** Where a proved injection keeps its generated files (a harness-owned folder per agent). Default: ~/.harness/local-endpoint/<agent>. */
  injectionDir?: (agentId: string) => string;
  /**
   * Which agents may get a REAL prompt without an explicit "Test connection" (default: none; free-local ones). With it, a connect of any
   * other agent stays read-only (help, listings, handshakes) and ends in the state "not tested". Absent: every agent is tried (tests only).
   */
  consent?: ProbeConsent;
  /** The user's switch per app (app-use.ts); an agent that is off has no way in. */
  mayUse?: (agentId: string) => boolean;
}

/** What a connect call knows about an agent. `command` names a program to probe when the table has no definition for it. */
export interface ConnectAgent {
  id: string;
  name: string;
  ready: boolean;
  version: string;
  command?: string;
  /** The exact program to probe (a program inside WSL: `wsl.exe -d <distro> --exec <path>`); wins over the hook's lookup by command. */
  target?: Target;
}

/** The id the model pool and the router use for a CLI named by its command: one id per agent (never `auto-opencode` next to `opencode`). */
export function canonicalAgentId(command: string, table: readonly CliAgentDef[] = CLI_AGENTS): string {
  const key = profileKey(command);
  const defs = table.filter((d) => d.commands.some((c) => profileKey(c) === key));
  return (defs.find((d) => !d.id.startsWith("auto-")) ?? defs[0])?.id ?? "auto-" + key;
}

/**
 * Subcommand ways (`run`, `exec`) are the documented non-interactive form; a bare `--prompt` is, for such agents, the flag that
 * pre-fills the interactive TUI (OpenCode: `opencode --prompt` "connected" after a 301 s run). Where the top-level help lists the
 * subcommand, the TUI-flag ways are dropped, so the way finder never proves (or uses) a TUI flag.
 */
export function preferNonInteractive<T extends Way>(ways: T[], topHelp: string): T[] {
  const lists = (sub: string) => new RegExp("^\\s+\\S*\\s*" + sub + "\\b", "m").test(topHelp);
  const subcommand = ways.some((w) => w.transport === "CLI-HEADLESS" && (w.args[0] === "run" || w.args[0] === "exec") && lists(w.args[0]!));
  if (!subcommand) return ways;
  return ways.filter((w) => !(w.transport === "CLI-HEADLESS" && w.args[0] !== "run" && w.args[0] !== "exec" && w.args.includes("--prompt")));
}

/** Agent ids whose definition was built by the probes (the table does not know them). */
const PROBE_MADE = new Set<string>();

/** An agent's error that is about its account, not about the way it was run. */
const ACCOUNT_PROBLEM = /not (?:signed|logged)[ -]?in|log ?in\b|sign ?in\b|oauth|authenticat|(?:api[ _-]?key|token|credentials?)\W{0,12}(?:is |are )?(?:missing|invalid|not (?:set|found|provided)|required|expired)|(?:missing|invalid|no|bad) (?:api[ _-]?key|token|credentials?)|unauthori[sz]ed|\b401\b/i;

/** The agent's own short message when every attempt failed on an account problem; null otherwise. */
export function signInProblem(tried: Array<{ ok: boolean; error?: string }>): string | null {
  if (tried.length === 0 || tried.some((t) => t.ok)) return null;
  const hit = tried.find((t) => t.error !== undefined && ACCOUNT_PROBLEM.test(t.error));
  return hit?.error === undefined ? null : hit.error.replace(/\s+/g, " ").trim().slice(0, 160);
}

/** A name that did not resolve or a network that is not there, in the words Node and the CLIs print. */
const NETWORK_DOWN = /\b(?:ENOTFOUND|EAI_AGAIN|ENETUNREACH|ENETDOWN|EHOSTUNREACH)\b/;

const connectionStateOf =(u: Unavailable): ConnectionState => (u.state === "QUOTA_EXHAUSTED" || u.state === "BILLING_REQUIRED" ? "quota exhausted" : u.state === "AUTH" || u.state === "CAPABILITY_MISMATCH" ? "not signed in" : "rate limited");

export class Connections {
  private data: ConnectionsFile;
  private readonly running = new Map<string, Promise<Connection>>();
  /** Agents proved with a real answer since this process started: proved once per start, not per call. */
  private readonly provedThisRun = new Set<string>();
  private readonly listeners = new Set<() => void>();
  /** CLIs the user added by command (agent id -> command): probed by the generic connector layer, kept across scans. */
  private readonly userCommands = new Map<string, string>();
  private readonly approvalByAgent = new Map<string, ApprovalPattern[]>();

  constructor(private readonly file: string | null, private readonly hooks: ConnectHooks = {}) {
    this.data = { version: 1, agents: {} };
    if (file !== null) {
      try {
        const loaded = JSON.parse(fs.readFileSync(file, "utf8")) as ConnectionsFile;
        if (loaded.version === 1 && typeof loaded.agents === "object") this.data = loaded;
      } catch { /* first run */ }
    }
    // One id per agent: a record an older build stored as `auto-<name>` for a CLI the table knows moves to the table's id.
    for (const id of Object.keys(this.data.agents)) {
      if (!id.startsWith("auto-")) continue;
      const canon = canonicalAgentId(id.slice(5));
      if (canon === id) continue;
      const old = this.data.agents[id]!;
      delete this.data.agents[id];
      if (this.data.agents[canon] === undefined) this.data.agents[canon] = { ...old, agentId: canon, state: old.state === "connected" ? "testing" : old.state, hasUsableQuota: false };
    }
    // A connection proved with a real answer in the last few hours, by this finder, is kept on a
    // restart: proving every agent again on each start spent a real prompt of each one's
    // allowance every time. If it fails when used, the router moves on and marks it.
    for (const c of Object.values(this.data.agents)) {
      const fresh = c.state === "connected" && c.hasUsableQuota && c.finder === FINDER_VERSION && this.now() - c.at < KEEP_PROVED_MS;
      // A proof of an agent the user has not allowed (made before testing needed permission) is not kept.
      if (fresh && hooks.consent !== undefined && !hooks.consent.mayPrompt(c.agentId, { freeLocal: c.localModel?.state === "uses local model" })) {
        Object.assign(c, { state: "not tested", hasUsableQuota: false, way: null, note: notTestedNote(c.name, "not-allowed") });
        continue;
      }
      if (fresh) {
        this.provedThisRun.add(c.agentId);
        continue;
      }
      if (c.state === "testing" || c.state === "connected") c.state = "testing";
      c.hasUsableQuota = false;
    }
  }

  private now(): number {
    return this.hooks.now?.() ?? Date.now();
  }

  private save(): void {
    for (const l of this.listeners) l();
    if (this.file === null) return;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.writeFileSync(this.file, JSON.stringify(this.data, null, 2));
    } catch { /* kept in memory */ }
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** A connection's state for an agent (undefined: never seen). */
  stateOf(agentId: string): ConnectionState | undefined {
    return this.data.agents[agentId]?.state;
  }

  /** Whether a prompt may be sent to this agent, and why (null: nothing decides that here). */
  promptVerdict(agentId: string): ProbeVerdict | null {
    return this.hooks.consent?.verdict(agentId) ?? null;
  }

  /** Which agents the user allowed or refused real test prompts for. */
  consentList(): { allowed: string[]; denied: string[] } {
    return this.hooks.consent?.list() ?? { allowed: [], denied: [] };
  }

  /** The user's own yes or no to real prompts for an agent (kept across restarts). A "no" also stops routing to it. */
  setConsent(agentId: string, allowed: boolean): void {
    if (allowed) {
      this.hooks.consent?.allow(agentId);
      return;
    }
    this.hooks.consent?.deny(agentId);
    const c = this.data.agents[agentId];
    if (c === undefined) return;
    Object.assign(c, { state: "not tested", hasUsableQuota: false, way: null, note: notTestedNote(c.name, "denied") });
    this.provedThisRun.delete(agentId);
    this.save();
  }

  /** What a test of this agent will spend, shown to the user before they confirm it. */
  describeTest(agentId: string, name?: string): string {
    return describeTestSpend(this.data.agents[agentId]?.name ?? name ?? agentId);
  }

  /**
   * "Test connection": the user's explicit action. Remembers the permission and sends the small real prompts now. `agent` is what
   * the scan knows; without it the command the user added is probed again. Null: nothing is known under that id.
   */
  testConnection(agentId: string, agent?: ConnectAgent): Promise<Connection> | null {
    const command = this.userCommands.get(agentId);
    if (agent === undefined && command === undefined) return null;
    this.hooks.consent?.allow(agentId);
    return command !== undefined && (agent === undefined || command.startsWith("wsl:"))
      ? this.addCommand(command, { force: true, allowPrompt: true })
      : this.connect(agent!, { force: true, allowPrompt: true });
  }

  /** The way Harness-Studio proved for an agent in this session, or null while it has none. */
  wayFor(agentId: string): WayOption | null {
    if (this.hooks.mayUse?.(agentId) === false) return null;
    const c = this.data.agents[agentId];
    return c?.state === "connected" && c.hasUsableQuota ? c.way : null;
  }

  /** The CLIs the user added by command, with their current connection state. */
  /** The cookbook approval flags this agent's help lists (empty until it has been connected once). Feeds ModelRouter.approvalOptions. */
  approvalOptionsFor(agentId: string): readonly ApprovalPattern[] {
    const live = this.approvalByAgent.get(agentId);
    if (live !== undefined) return live;
    // Saved names are matched against the cookbook again: the file can never introduce a flag or change its risk.
    const saved = this.data.agents[agentId]?.approvalFlags ?? [];
    return COOKBOOK.approval.filter((a) => saved.includes(a.flag));
  }

  userAdded(): Array<{ id: string; name: string; state: string; transport: string | null }> {
    return [...this.userCommands.keys()].map((id) => {
      const c = this.data.agents[id];
      return { id, name: c?.name ?? id, state: c?.state ?? "testing", transport: c?.transport ?? null };
    });
  }

  view(): Connection[] {
    return Object.values(this.data.agents).sort((a, b) => a.name.localeCompare(b.name));
  }

  /** Records a connection as found (tests). */
  set(connection: Connection): void {
    this.data.agents[connection.agentId] = connection;
    this.save();
  }

  /** The router saw this agent's allowance run out: no more calls until it resets. */
  markUnavailable(agentId: string, u: Unavailable): void {
    const c = this.data.agents[agentId];
    if (c === undefined) return;
    c.unavailable = u;
    if (u.state === "QUOTA_EXHAUSTED" || u.state === "BILLING_REQUIRED") {
      c.state = "quota exhausted";
      c.hasUsableQuota = false;
    }
    c.note = describeUnavailable(c.name, u);
    this.save();
  }

  /**
   * A CLI the user names by hand (a command on PATH or a path): probed read-only by the generic connector layer and connected like any
   * other agent, with its learned profile stored. Needs the `unknownCli` hook; without it nothing is probed.
   */
  async addCommand(input: string, opts: { force?: boolean; allowPrompt?: boolean } = {}): Promise<Connection> {
    const uh = this.hooks.unknownCli;
    const deps = uh?.deps ?? realDeps();
    const v = validateUserCommand(input, deps);
    if (!v.ok) throw new Error(v.error);
    if (v.kind === "wsl") {
      const found = await findWslCli(v.wsl, deps, { ...(uh?.wsl !== undefined ? { wsl: uh.wsl } : {}), ...(uh?.timeoutMs !== undefined ? { timeoutMs: uh.timeoutMs } : {}) });
      if (!found.found) {
        // An honest state, never a made-up connection: wsl missing, no distro, or the program is not in it.
        const id = "auto-wsl-" + profileKey(v.wsl.distro ?? "any") + "-" + profileKey(v.wsl.command);
        this.userCommands.set(id, v.command);
        const conn: Connection = { agentId: id, name: v.command + " (added by you)", agentVersion: "?", at: this.now(), finder: FINDER_VERSION, state: "no way found", transport: null, way: null, handshakeOk: false, hasUsableQuota: false, answeredModel: null, note: found.reason, tried: [], explain: ["WSL: " + found.reason] };
        this.data.agents[id] = conn;
        this.save();
        return conn;
      }
      const id = "auto-" + targetKey(found.target);
      this.userCommands.set(id, v.command);
      if (opts.allowPrompt === true) this.hooks.consent?.allow(id);
      return this.connect({ id, name: v.command + " in WSL " + found.distro + " (added by you)", ready: true, version: "?", command: found.target.command, target: found.target }, opts);
    }
    // The pool's id for this program when the table knows it (OpenCode: `opencode`), else `auto-<name>`: one id per agent.
    const id = canonicalAgentId(v.command);
    this.userCommands.set(id, v.command);
    // Adding with "test it now" is the user's explicit yes for this agent.
    if (opts.allowPrompt === true) this.hooks.consent?.allow(id);
    const known = CLI_AGENTS.find((d) => d.id === id);
    return this.connect({ id, name: known !== undefined ? known.name : profileKey(v.command) + " (added by you)", ready: true, version: "?", command: v.command }, opts);
  }

  /** Connects every agent given, side by side. */
  async connectAll(agents: ConnectAgent[], opts: { force?: boolean; allowPrompt?: boolean } = {}): Promise<void> {
    // An agent this scan didn't find (uninstalled, or found by an older rule) is no longer listed.
    const present = new Set(agents.map((a) => a.id));
    for (const id of Object.keys(this.data.agents)) if (!present.has(id) && !this.userCommands.has(id)) delete this.data.agents[id];
    this.save();
    await Promise.all(agents.map((a) => this.connect(a, opts).catch(() => undefined)));
  }

  connect(agent: ConnectAgent, opts: { force?: boolean; allowPrompt?: boolean } = {}): Promise<Connection> {
    const running = this.running.get(agent.id);
    if (running !== undefined) return running;
    const job = this.work(agent, opts).finally(() => this.running.delete(agent.id));
    this.running.set(agent.id, job);
    return job;
  }

  private leftAlone(known: Connection, version: string): boolean {
    const wait = LEAVE_ALONE_MS[known.state];
    if (wait === undefined || known.finder !== FINDER_VERSION || this.now() - known.at >= wait || this.now() < known.at) return false;
    // An unread version ("?") is not a new one.
    return known.agentVersion === version || known.agentVersion === "?" || version === "?";
  }

  private async work(agent: ConnectAgent, opts: { force?: boolean; allowPrompt?: boolean }): Promise<Connection> {
    const known = this.data.agents[agent.id];
    // A record made under an older name of the agent takes its present one.
    if (known !== undefined && known.name !== agent.name) {
      known.note = known.note.replaceAll(known.name, agent.name);
      known.name = agent.name;
      this.save();
    }
    if (!opts.force && known?.state === "connected" && known.hasUsableQuota && known.agentVersion === agent.version && this.provedThisRun.has(agent.id)) return known;
    // An agent that was tried and could not be used stays as it was for a while: each try starts its program again (and some of
    // those open windows or web pages of their own). "Connect" and "Test" try at once; so does a new version of the agent.
    if (!opts.force && opts.allowPrompt !== true && known !== undefined && !this.userCommands.has(agent.id) && this.leftAlone(known, agent.version)) return known;
    const explainNow: { v?: string[] } = {};
    const localNote: { v?: NonNullable<Connection["localModel"]> } = {};
    const record = (c: Omit<Connection, "agentId" | "name" | "agentVersion" | "at" | "finder">): Connection => {
      const conn: Connection = { agentId: agent.id, name: agent.name, agentVersion: agent.version, at: this.now(), finder: FINDER_VERSION, ...c };
      if (conn.explain === undefined && explainNow.v !== undefined) conn.explain = explainNow.v;
      if (conn.localModel === undefined && localNote.v !== undefined) conn.localModel = localNote.v;
      const flags = this.approvalByAgent.get(agent.id)?.map((a) => a.flag) ?? known?.approvalFlags;
      if (flags !== undefined) conn.approvalFlags = flags;
      this.data.agents[agent.id] = conn;
      this.save();
      return conn;
    };
    // An allowance that is known to be used up is not spent on again before it resets.
    if (!opts.force && known?.unavailable !== undefined && known.unavailable.until > this.now() && known.unavailable.state !== "BUSY") {
      this.data.agents[agent.id] = { ...known, state: connectionStateOf(known.unavailable), hasUsableQuota: false };
      this.save();
      return this.data.agents[agent.id]!;
    }
    let def = CLI_AGENTS.find((d) => d.id === agent.id);
    // A CLI the table and catalog do not know: the generic connector layer probes it (read-only, time-boxed) and the ways it
    // finds are tried like any other. A remembered login/payment block is reported as a state and not tried again until forced.
    const uh = this.hooks.unknownCli;
    let probed: UnknownCliResult | null = null;
    // A remembered login/payment block of a CLI probed before is a state, reported without trying again (a forced connect clears it).
    if (uh !== undefined && opts.force !== true) {
      const t = agent.target ?? uh.target(agent, def);
      const stored = t === null ? null : (uh.profiles?.load(targetKey(t)) ?? null);
      if (stored?.blocked != null) {
        const pay = stored.blocked.outcome === "needs-payment";
        return record({ state: pay ? "quota exhausted" : "needs sign-in", transport: null, way: null, handshakeOk: true, hasUsableQuota: false, answeredModel: null, note: (pay ? "Needs payment or credits" : "Needs sign-in") + ": the last try ended '" + stored.blocked.outcome + "'. Sign in or pay in the app's own way, then connect again.", tried: [], blocked: stored.blocked.outcome, explain: ["last try ended '" + stored.blocked.outcome + "': sign in / pay in the app's own way, then retry"] });
      }
    }
    const probeFor = async (d: CliAgentDef | undefined): Promise<Connection | null> => {
      const target = agent.target ?? uh?.target(agent, d) ?? null;
      // Its interactive screen is opened only when the user asks for a connection: in the background, some agents answer that by
      // opening a sign-in or model page in the browser.
      if (uh === undefined || target === null) return null;
      probed = await discoverUnknown(uh, target, opts.force === true, d === undefined && opts.force === true ? "auto" : "never").catch(() => null);
      if (probed?.blocked != null) {
        const pay = probed.blocked === "needs-payment";
        return record({ state: pay ? "quota exhausted" : "needs sign-in", transport: null, way: null, handshakeOk: true, hasUsableQuota: false, answeredModel: null, note: (pay ? "Needs payment or credits: " : "Needs sign-in: ") + probed.discovered.plan.explanation.join("; "), tried: [], blocked: probed.blocked, explain: explainPlan(probed.discovered.plan) });
      }
      return null;
    };
    // A command the user added is probed again on every connect, even when an earlier finding is registered: its version may have changed.
    const reprobe = def !== undefined && uh !== undefined && this.userCommands.has(agent.id);
    if (def === undefined || reprobe) {
      // A definition that comes only from the probes has no documented form of its own.
      if (def === undefined) PROBE_MADE.add(agent.id);
      const blockedConn = await probeFor(undefined);
      if (blockedConn !== null) return blockedConn;
      const made = (probed as UnknownCliResult | null)?.def ?? null;
      if (made !== null) def = registerAgentDef({ ...made, id: agent.id, name: agent.name });
    }
    // No one-shot, ACP or server way: still reachable through a hidden terminal (PTY, last rung).
    const interactiveOnly = def !== undefined && (!agent.ready || def.acpOnly === true) && def.acp === undefined && probed === null;
    if (def === undefined) {
      return record({ state: "interactive only", transport: "INTERACTIVE-ONLY", way: null, handshakeOk: false, hasUsableQuota: false, answeredModel: null, note: "Its help shows no one-shot prompt flag, no ACP server and no local server, so it can't take a prompt from another program. It can work only as an MCP worker while it is open.", tried: [] });
    }
    const file = await (this.hooks.locate ?? agentFile)(def);
    if (file === null) return record({ state: "no way found", transport: null, way: null, handshakeOk: false, hasUsableQuota: false, answeredModel: null, note: "Not found on this device any more.", tried: [] });
    // What really answers behind it: an API-key provider is not used (the user's choice).
    // What really answers behind it: an agent whose own settings send it to an API-key provider is
    // used (the router takes API-key models again), but labelled by what answers, not by its name.
    const backing = (this.hooks.apiKeyBacking ?? apiKeyBacking)(agent.id);
    const backingNote = backing !== null ? " Its own settings send every prompt to " + backing + ", which runs on an API key: that provider is what answers." : "";
    const readHelp = this.hooks.help ?? ((d: CliAgentDef, f: string, args: string[]) => readCli(f, args, () => textOf(f, args, 30_000)).catch(() => ""));
    const help = await readHelp(def, file, def.helpArgs);
    const topHelp = def.helpArgs.length > 1 ? await readHelp(def, file, ["--help"]) : help;
    // The approval flags its own help lists: what the router's gate (approval-gate.ts) may choose from; none is applied by this.
    this.approvalByAgent.set(agent.id, approvalOptionsFromHelp(help + "\n" + topHelp));
    const shell = unwrapShim(file) === null && /\.(cmd|bat)$/i.test(file);
    const ways: WayOption[] = [];
    // Ladder step 1: its own server, when Harness-Studio knows that server's API.
    if (agent.id === "opencode" && /^\s+\S*\s*serve\b/m.test(topHelp)) ways.push({ id: "opencode serve · tools off · " + "<tool_call> text", args: [], inline: true, structured: false, transport: "LOCAL-HTTP" });
    // Ladder step 1b: one live ACP session, its own edits and commands refused by Harness-Studio. Fastest
    // for multi-step work: started once, keeps the conversation, streams its thinking.
    if (def.acp !== undefined) ways.push({ id: "ACP · live session · own changes refused · <tool_call> text", args: [], inline: true, structured: false, transport: "CLI-ACP" });
    // Ladder step 1c: the agent as an MCP server (`<agent> mcp-server`): from its docs (catalog) or
    // its own --help, never assumed.
    const mcpArgs = def.mcpServer ?? (/^\s+mcp-server\b/m.test(topHelp) ? ["mcp-server"] : null);
    if (mcpArgs !== null) ways.push({ id: "MCP server · " + mcpArgs.join(" ") + " · prompt tool from its schema", args: mcpArgs, inline: true, structured: false, transport: "MCP-SERVER", file });
    // Ladder step 2: one-shot ways from its help (and, for catalog agents, its documented form).
    if (probed !== null) ways.push(...(probed as UnknownCliResult).ways.filter((w) => w.transport === "CLI-HEADLESS" || (w.transport === "LOCAL-HTTP" && w.connector !== undefined) || (w.transport === "MCP-SERVER" && !ways.some((x) => x.transport === "MCP-SERVER"))));
    else if (!interactiveOnly) ways.push(...waysFromHelp(def, help, shell));
    // A table agent that is probed as well (added by command): its documented form (`run`) comes first, probed duplicates after it.
    if (probed !== null && !def.id.startsWith("auto-") && !PROBE_MADE.has(def.id) && !interactiveOnly) {
      const documented = waysFromHelp(def, help, shell);
      ways.splice(0, ways.length, ...documented, ...ways.filter((w) => !documented.some((d) => d.id === w.id)));
    }
    // A catalog agent whose help shows no way at all gets the generic probes before it is left to the hidden terminal.
    if (ways.length === 0 && probed === null && uh !== undefined) {
      const blockedConn = await probeFor(def);
      if (blockedConn !== null) return blockedConn;
      if (probed !== null) ways.push(...(probed as UnknownCliResult).ways.filter((w) => w.transport === "CLI-HEADLESS" || (w.transport === "LOCAL-HTTP" && w.connector !== undefined) || (w.transport === "MCP-SERVER" && !ways.some((x) => x.transport === "MCP-SERVER")) || (w.transport === "CLI-ACP" && def!.acp === undefined)));
    }
    // Ladder step 3 (last): a hidden terminal, for an agent with NO other way in. The agent keeps
    // its own tools there, so this runs only with direct file access, between a snapshot and a diff.
    // Never a fall-back for an agent whose other ways failed: an agent that is not signed in or has no setup
    // shows a first-run menu in a terminal, and a key pressed there picks an option or opens a web page
    // (Cline opened openrouter.ai/models on every start). Such an agent is reported as needing setup instead.
    if (ways.length === 0) ways.push((probed as UnknownCliResult | null)?.ways.find((w) => w.transport === "PTY") ?? { id: "hidden terminal (PTY) · its own tools on · <tool_call> text", args: [], inline: true, structured: false, transport: "PTY", file, actsItself: true });
    const seen = probed === null ? [] : notRunnable((probed as UnknownCliResult).discovered.plan);
    const acpNote = seen.length > 0 ? " Also seen by the probes, not driven by the router: " + seen.join("; ") + "." : "";
    if (probed !== null) {
      const dsc = (probed as UnknownCliResult).discovered;
      // A changed CLI version (or moved program) is said, so the user sees why the old finding was not reused.
      explainNow.v = [...(dsc.reprobed && dsc.staleReason !== null && dsc.staleReason !== "no stored profile" ? ["probed again: " + dsc.staleReason] : []), ...explainPlan(dsc.plan)];
    }
    if (ways.length === 0) return record({ state: "no way found", transport: null, way: null, handshakeOk: false, hasUsableQuota: false, answeredModel: null, note: "Its help shows no one-shot prompt flag and no server Harness-Studio can drive." + acpNote, tried: [] });
    // A way that worked before is proved again first (one call), so "connected" is never stale.
    const previous = !opts.force && known?.way !== null && known?.way !== undefined && known.agentVersion === agent.version && known.finder === FINDER_VERSION ? known.way : null;
    // Never a TUI flag where a documented non-interactive subcommand exists.
    ways.splice(0, ways.length, ...preferNonInteractive(ways, topHelp));
    // Ways where the agent can't edit files come first (harness-owned writes): a previous way that
    // can is tried after them, not before, or OpenCode's own server (tools off) is never reached.
    const safe = ways.filter((w) => !wayMayAct(w));
    const order = previous !== null && !wayMayAct(previous)
      ? [previous, ...ways.filter((w) => w.id !== previous.id)]
      : [...safe, ...ways.filter((w) => wayMayAct(w))];
    // Nothing worked before and nothing new is possible: kept, until the agent changes.
    const triedBefore = new Set(known?.tried.map((t) => t.way) ?? []);
    if (!opts.force && known?.state === "no way found" && known.agentVersion === agent.version && known.finder === FINDER_VERSION && this.now() - known.at < NO_WAY_KEEP_MS && ways.every((w) => triedBefore.has(w.id))) return known;
    // Read-only by default: a REAL prompt goes only to an agent the user allowed (or one proven free-local), or on an explicit test.
    if (this.hooks.consent !== undefined && opts.allowPrompt !== true) {
      const verdict = this.hooks.consent.verdict(agent.id, { freeLocal: known?.localModel?.state === "uses local model" });
      if (!verdict.allowed) {
        return record({ state: "not tested", transport: order[0]?.transport ?? null, way: null, handshakeOk: false, hasUsableQuota: false, answeredModel: null, note: notTestedNote(agent.name, verdict.basis), tried: [], explain: [...(explainNow.v ?? []), "would try: " + order.map((w) => w.id).join(" | ")] });
      }
    }
    // Every way would wait minutes for the same missing program, so none is tried and no prompt is sent.
    const relay = (await this.hooks.deadRelay?.(def).catch(() => null)) ?? null;
    if (relay !== null) {
      return record({ state: "busy", relayDown: true, transport: order[0]?.transport ?? null, way: null, handshakeOk: false, hasUsableQuota: false, answeredModel: null, note: "Its own settings (" + relay.key + " in " + relay.file + ") send every prompt to " + relay.url + ", and nothing is running there. Start that program, or remove the setting and sign in to " + agent.name + " itself, then press Test connection.", tried: [] });
    }
    record({ state: "testing", transport: null, way: null, handshakeOk: false, hasUsableQuota: false, answeredModel: null, note: "Trying " + (order.length === 1 ? "the one way" : order.length + " ways") + " its help allows, with a real small task", tried: [] });
    const tried: Connection["tried"] = [];
    let handshakeOk = false;
    if (agent.id === "opencode" && order.some((w) => w.transport === "LOCAL-HTTP" && w.connector === undefined)) {
      const h = await (this.hooks.openCodeHandshake ?? openCodeHandshake)();
      handshakeOk = h.ok;
      if (!h.ok) tried.push({ way: "opencode serve · health check", transport: "LOCAL-HTTP", command: "opencode serve → GET /global/health", ok: false, ms: 0, error: h.error ?? "not healthy" });
    }
    const probeModel = this.hooks.probeModel?.(agent.id) ?? null;
    // Ladder step 4 (last): the CLI pointed at the harness's local endpoint, when its help documents how and the others failed.
    const rescue = async (): Promise<Connection | null> => {
      const lookup = this.hooks.localEndpoint;
      const headless = ways.find((w) => w.transport === "CLI-HEADLESS" && w.parser === undefined) ?? ways.find((w) => w.transport === "CLI-HEADLESS");
      if (lookup === undefined || headless === undefined) return null;
      const basics = (probed as UnknownCliResult | null)?.discovered.evidence.basics;
      const helpAll = [help, topHelp, basics?.help ?? "", ...Object.values(basics?.subHelpText ?? {})].join("\n");
      const supported = deriveEndpointInjection({ help: helpAll, baseUrl: "http://127.0.0.1:1/v1", sandboxDir: "x" });
      if (supported.via === "none" || supported.confidence !== "documented") return null;
      const found = await lookup();
      if (found.endpoint === null) {
        localNote.v = { state: "no local endpoint", endpoint: null, note: found.reason };
        return null;
      }
      const proxy = await startCountingProxy(found.endpoint.baseUrl);
      const sandbox = createRunSandbox({ taskId: "endpoint-probe", agentId: agent.id });
      let result: TryResult;
      let moved = 0;
      try {
        const prep = prepareInjection(helpAll, { baseUrl: proxy.baseUrl, ...(found.endpoint.model !== undefined ? { model: found.endpoint.model } : {}) }, sandbox.path("inject"));
        const base = this.hooks.run ?? runHeadless;
        const injected: Runner = (req) => base(applyInjection(req, prep.plan));
        result = await tryWay(agent.id, headless, injected, { modelId: null });
        moved = proxy.hits();
      } finally {
        await proxy.close();
        sandbox.dispose();
      }
      const label = headless.id + " + local endpoint " + found.endpoint.baseUrl;
      tried.push({ way: label, transport: "CLI-HEADLESS", command: "(injected: " + supported.via + ", " + supported.confidence + ")", ok: result.ok && moved > 0, ms: result.ms, ...(result.error !== undefined ? { error: result.error } : {}) });
      if (!(result.ok && moved > 0)) {
        localNote.v = { state: "not used", endpoint: found.endpoint.baseUrl, note: result.ok ? "it answered, but the local endpoint's request counter did not move: not claimed as using the local model" : "tried against the local endpoint: " + (result.error ?? "no answer") };
        return null;
      }
      // Proved: the persistent injection points at the real endpoint (not the counting relay), its files in a harness-owned folder.
      const dir = (this.hooks.injectionDir ?? ((id: string) => path.join(os.homedir(), ".harness", "local-endpoint", id)))(agent.id);
      const keep = prepareInjection(helpAll, { baseUrl: found.endpoint.baseUrl, ...(found.endpoint.model !== undefined ? { model: found.endpoint.model } : {}) }, dir);
      localNote.v = { state: "uses local model", endpoint: found.endpoint.baseUrl, note: "the local endpoint served " + moved + " request(s) during the proof (" + supported.via + ", " + supported.confidence + ")" };
      this.provedThisRun.add(agent.id);
      return record({
        state: "connected",
        transport: "CLI-HEADLESS",
        way: { ...headless, model: null, inject: { env: keep.plan.env, args: keep.plan.args, via: keep.plan.via, confidence: keep.plan.confidence, endpoint: found.endpoint.baseUrl } },
        handshakeOk: true,
        hasUsableQuota: true,
        answeredModel: found.endpoint.model ?? null,
        note: "Its other ways failed; pointed at the local endpoint " + found.endpoint.baseUrl + " a real task was answered in " + Math.round(result.ms / 1000) + "s and the endpoint's request counter moved (" + moved + "): it uses the local model. Harness-Studio runs its commands." + acpNote + backingNote,
        tried,
      });
    };
    for (const way of order) {
      const openCodeServe = way.transport === "LOCAL-HTTP" && way.connector === undefined;
      if (openCodeServe && !handshakeOk) continue;
      let usedModel: string | null = probeModel;
      let result = await tryWay(agent.id, way, this.hooks.run ?? runHeadless, { modelId: probeModel });
      // OpenCode Zen limits each free model on its own: a used-up one hands over to the next free one.
      if (openCodeServe) {
        for (const next of (this.hooks.probeModels?.(agent.id) ?? []).filter((m) => m !== probeModel).slice(0, 3)) {
          // A model the server cannot even start (no answer begun) hands over too: another model may.
          if (result.ok || (result.unavailable?.state !== "QUOTA_EXHAUSTED" && !/started no answer/.test(result.error ?? ""))) break;
          tried.push({ way: way.id, transport: "LOCAL-HTTP", command: commandOf(file, way) + " · model " + usedModel, ok: false, ms: result.ms, ...(result.error !== undefined ? { error: result.error } : {}) });
          usedModel = next;
          result = await tryWay(agent.id, way, this.hooks.run ?? runHeadless, { modelId: next });
        }
      }
      // The model asked for was refused or answered nothing usable: the agent's own default model
      // gets one try on the same way (agy, 2026-11-08: "invalid model selection" for a listed model;
      // on 2026-11-07 its default model answered on this very way). Not for a used-up allowance.
      if (!result.ok && probeModel !== null && !openCodeServe && (result.unavailable === undefined || result.unavailable.state === "BUSY")) {
        tried.push({ way: way.id, transport: way.transport ?? "CLI-HEADLESS", command: commandOf(file, way) + " --model " + probeModel, ok: false, ms: result.ms, ...(result.error !== undefined ? { error: result.error } : {}) });
        usedModel = null;
        result = await tryWay(agent.id, way, this.hooks.run ?? runHeadless, { modelId: null });
      }
      handshakeOk ||= result.handshake;
      if (probed !== null && uh !== undefined) recordProof(uh, (probed as UnknownCliResult).discovered, way, { ok: result.ok, ms: result.ms, ...(result.error !== undefined ? { error: result.error } : {}) }, this.now());
      tried.push({ way: way.id, transport: way.transport ?? "CLI-HEADLESS", command: commandOf(file, way), ok: result.ok, ms: result.ms, ...(result.error !== undefined ? { error: result.error } : {}), ...(result.answeredModel !== undefined ? { answeredModel: result.answeredModel } : {}) });
      // Shown while the next way is tried: a connection can take several minutes, and silence reads as a hang.
      if (!result.ok) record({ state: "testing", transport: null, way: null, handshakeOk, hasUsableQuota: false, answeredModel: null, note: "Still looking for a way in: " + tried.length + " tr" + (tried.length === 1 ? "y has" : "ies have") + " given no correct answer so far (" + order.length + " way" + (order.length === 1 ? "" : "s") + " to try)", tried: [...tried] });
      // The provider's host cannot be reached: every way of this agent needs it, so the others are not spent minutes on.
      // Said after two tries agree, never "no way found" (which reads as a broken app).
      const unreachable = !result.ok && tried.filter((t) => !t.ok && NETWORK_DOWN.test(t.error ?? "")).length >= 2 && NETWORK_DOWN.test(result.error ?? "");
      if (unreachable) {
        const local = await rescue();
        if (local !== null) return local;
        return record({ state: "busy", transport: null, way: null, handshakeOk, hasUsableQuota: false, answeredModel: null, note: "Its provider could not be reached from this device (" + (result.error ?? "").slice(0, 160) + "). Check the network, then connect again." + acpNote + backingNote, tried });
      }
      if (result.ok) {
        this.provedThisRun.add(agent.id);
        try {
          this.hooks.onProved?.(agent.id, usedModel, result.ms);
        } catch { /* the pool's record is a convenience */ }
        const acts = result.actsItself === true;
        return record({
          state: "connected",
          transport: way.transport ?? "CLI-HEADLESS",
          // The model the proof worked with (null: the agent's own default) is the one the router uses first.
          way: { ...way, model: usedModel, ...(acts ? { actsItself: true } : {}) },
          handshakeOk: true,
          hasUsableQuota: true,
          answeredModel: result.answeredModel ?? null,
          note: "A real model answered a real task in " + Math.round(result.ms / 1000) + "s" + (result.answeredModel != null ? " (" + result.answeredModel + ")" : " (the agent doesn't report which model)") + ". " + (acts ? "It also edited files itself, so it runs only with direct file access allowed, between a snapshot and a diff." : "Harness-Studio runs its commands.") + acpNote + backingNote,
          tried,
        });
      }
      // The same for every way: stop, and try again when it resets. (Not for OpenCode's server: its
      // limits are per model, and the one-shot way may still reach a model that has allowance.)
      const u = result.unavailable;
      if (u !== undefined && u.state !== "BUSY" && !openCodeServe) {
        const local = await rescue();
        if (local !== null) return local;
        return record({
          state: connectionStateOf(u),
          transport: way.transport ?? "CLI-HEADLESS",
          way,
          handshakeOk,
          hasUsableQuota: false,
          answeredModel: result.answeredModel ?? null,
          unavailable: u,
          note: describeUnavailable(agent.name, u) + "." + acpNote + backingNote,
          tried,
        });
      }
    }
    // Every way failed, and the agent's own error is about the account: say so (with its words) instead of "no way found".
    const local = await rescue();
    if (local !== null) return local;
    const signIn = signInProblem(tried);
    if (signIn !== null) return record({ state: "needs sign-in", transport: null, way: null, handshakeOk, hasUsableQuota: false, answeredModel: null, note: "Needs sign-in: " + signIn + acpNote + backingNote, tried });
    return record({ state: "no way found", transport: null, way: null, handshakeOk, hasUsableQuota: false, answeredModel: null, note: (order.length === 1 ? "The one way its help allows gave no correct answer." : "None of the " + order.length + " ways its help allows gave a correct answer.") + acpNote + backingNote, tried });
  }
}
