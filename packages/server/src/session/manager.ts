/**
 * Session runtime manager (spec 14 / master §10): one `SessionRuntime` per
 * active session, each owning an `AgentLoop`. The server layer is pure
 * transport: every decision below is a call into `@harness-studio/harness`.
 *
 * Lifecycle rules that matter:
 * - Collaborators (permissions/hooks/checkpointer/questions/plan) are created
 *   once per session, so a pending approval survives overlay reconnects.
 * - The `AgentLoop` is created lazily and discarded after a cancelled turn:
 *   `AgentLoop.abort()` permanently aborts its controller, so resuming
 *   requires a fresh loop with history rehydrated from SQLite.
 * - Turn submission is fire-and-forget; the engine emits
 *   `turn.started`/`turn.completed` itself, so the server never fabricates them.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  AgentLoop,
  CommandRouter,
  HookRunner,
  LspManager,
  PermissionEngine,
  PlanApprovalEngine,
  ProcessRegistry,
  QuestionEngine,
  SessionStore,
  TurnCheckpointer,
  assembleSystemPrompt,
  initAgentsMd,
  orderCompactedHistory,
  bashTool,
  commandRoots,
  createBuiltinTools,
  createComputerTool,
  createVlmDesktop,
  createSpillStore,
  describeSettings,
  exportTranscript as formatTranscript,
  formatContext,
  formatHooks,
  formatStatus,
  harnessVersion,
  listBackground,
  listBackgroundShells,
  listOutputStyles,
  loadLayeredSettings,
  loadMemoryHierarchy,
  defaultDataDir,
  enabledPluginComponents,
  loadAgents,
  loadHookConfigs,
  loadPermissionRules,
  permissionRuleSources,
  scanSkillCatalog,
  skillRoots,
  skillsForTask,
  taskSkillNote,
  type BuiltinTool,
  type HarnessRuntimeEvent,
  type HookConfig,
  type HookEventName,
  type HookPayload,
  type LspServerSpec,
  type WorkspaceTrustStore,
  type PermissionMode,
  type PlanVerdict,
  type SessionRow,
  type TurnUsage,
  analyzeProjectStack,
  resolveThinking,
  type ProjectStack,
} from "@harness-studio/harness";
import {
  ModelInfoSchema,
  OpenAICompatAdapter,
  catalogForProvider,
  loadStaticCatalog,
  type ModelInfo,
  type OpenAICompatProfile,
  type ProviderAdapter,
  type ProviderAuthContext,
  type ProviderRegistry,
} from "@harness-studio/providers";
import { MessageSchema, type CanonicalMessage } from "@harness-studio/shared";
import { badRequest, conflict, notFound } from "../errors.js";
import type { SseHub, SnapshotEvent } from "../hub/hub.js";
import { SseTranslator } from "../hub/translator.js";
import type { McpController } from "../mcp/controller.js";
import { removeUploads } from "../uploads.js";
import type { BridgeHub } from "../bridge.js";
import type { ModelPool } from "../model-pool.js";
import { pictureWords } from "../router/desktop/picture-words.js";
import { appOfModelId, ROUTER_PROVIDER, RouterAdapter, type ModelRouter, type Router, type RouterSettings } from "../router/index.js";
import type { Vault } from "../vault/vault.js";
import { purposeTitle } from "../router/purpose.js";
import { harnessExec } from "../router/verify.js";
import { ledgerFor, runInTurnOutcomes, settleTurnOutcomes } from "../outcomes/index.js";
import { changedFilesSince, checkpointDiffs, checkpointMarks, finishRoutedTurn } from "./verify-turn.js";
import { LiveTask } from "./live-task.js";
import { TrajectoryRecorder } from "../rlvr/index.js";
import type { TaskStore } from "./task-state.js";
import { projectContext } from "../workspace-state.js";

export interface CustomProviderProfile extends OpenAICompatProfile {
  /** Human display name from the settings file. */
  displayName?: string;
}


/** A provider, its model and the auth context one run uses (parent or a subagent's own pick). */
type ResolvedModel = {
  adapter: ProviderAdapter;
  model: ModelInfo;
  auth: ProviderAuthContext;
};

export interface RuntimeDeps {
  store: SessionStore;
  vault: Vault;
  registry: ProviderRegistry;
  hub: SseHub;
  mcp: McpController;
  /** Absolute workspace root at the time the manager was created. */
  workspaceRoot: string;
  userHome?: string;
  /** Data root for spill files (defaults to the vault data dir). */
  dataRoot?: string;
  /** Static provider catalog (injectable for tests). */
  catalog?: ModelInfo[];
  /** Custom OpenAI-compatible profiles (settings `customProviders`). */
  customProviders?: Record<string, CustomProviderProfile>;
  /** Extra roots for the path guard (`--add-dir`). */
  extraRoots?: string[];
  /**
   * Mode new sessions start in when the caller does not request one. Already
   * origin-resolved (spec 15 §S9): project settings can never make this
   * "bypass".
   */
  defaultMode?: PermissionMode;
  /** Server-owned tools added to every session (the shared Browser). */
  extraTools?: BuiltinTool[];
  /** Decides whether a folder's own hooks and rules may apply. */
  trust: WorkspaceTrustStore;
  /** The router's thinking level and benchmark scores. */
  routerSettings?: RouterSettings;
  /** The models each agent can run, and their daily windows. */
  modelPool?: ModelPool;
  /** query → router → a model on this device. */
  router?: Router;
  /** Picks a model per prompt; Harness-Studio runs the tools it asks for. */
  modelRouter?: ModelRouter;
  /** Desktop apps pulling work over MCP. */
  bridge?: BridgeHub;
  /** Persistent task state: each routed turn is one task with one attempt and a workspace lease (session/live-task.ts). */
  tasks?: TaskStore;
  log?: (level: "warn" | "error", message: string) => void;
}

export interface CreateSessionInput {
  workspacePath?: string;
  title?: string;
  mode?: PermissionMode;
  providerId?: string;
  modelId?: string;
  agentName?: string;
}

export interface SubmitInput {
  content: string;
  attachments?: Array<{ type: "file" | "image"; path: string; lineRange?: [number, number] }>;
  modeOverride?: PermissionMode;
}

export interface SessionUsageView {
  inputTokens: number;
  outputTokens: number;
  costUsd: number | null;
}

const MODES: readonly PermissionMode[] = ["default", "auto", "acceptEdits", "plan", "bypass"];

function isMode(value: unknown): value is PermissionMode {
  return typeof value === "string" && (MODES as readonly string[]).includes(value);
}

function autoMemoryEnabled(home: string): boolean {
  try {
    const doc = JSON.parse(fs.readFileSync(path.join(home, ".harness", "settings.json"), "utf-8")) as { autoMemory?: unknown };
    return doc.autoMemory !== false;
  } catch {
    return true;
  }
}

function desktopControlEnabled(home: string): boolean {
  try {
    const doc = JSON.parse(fs.readFileSync(path.join(home, ".harness", "settings.json"), "utf-8")) as { desktopControl?: unknown };
    return doc.desktopControl === true;
  } catch {
    return false;
  }
}

function sessionId(): string {
  return "ses_" + crypto.randomUUID().replace(/-/g, "").slice(0, 24);
}

const SHELL_OUTPUT_CAP = 30_000;

/** The command in a `!command`, or null. */
function shellCommandOf(text: string): string | null {
  const command = text.startsWith("!") ? text.slice(1).trim() : "";
  return command === "" ? null : command;
}

/** Composes attachment paths into the text the loop receives (spec 14 pills). */
function composeUserText(content: string, attachments: SubmitInput["attachments"]): string {
  if (attachments === undefined || attachments.length === 0) return content;
  const lines = attachments.map((a) => {
    const range = a.lineRange !== undefined ? `:${a.lineRange[0]}-${a.lineRange[1]}` : "";
    return `- ${a.type}: ${a.path}${range}`;
  });
  return `${content}\n\nAttached context:\n${lines.join("\n")}`;
}

/**
 * A run that never finished: the newest message is the user's (nothing answered it), or the newest reply holds a tool call that a
 * restart cut off (reconcileRunning marked it failed "server restarted"). Once a later message exists the run has been resumed.
 */
function isInterrupted(messages: Array<{ role: string; blocks: unknown[] }>, toolCalls: Array<Record<string, unknown>>): boolean {
  const last = messages.at(-1);
  if (last === undefined) return false;
  if (last.role === "user") return true;
  const cut = new Set(toolCalls.filter((t) => t.state === "failed" && t.error === "server restarted").map((t) => String(t.id)));
  return cut.size > 0 && last.role === "assistant" && last.blocks.some((b) => typeof b === "object" && b !== null && (b as { kind?: string }).kind === "tool_use" && cut.has(String((b as { toolUseId?: string }).toolUseId)));
}

export class SessionRuntime {
  readonly sessionId: string;
  readonly workspaceRoot: string;
  /** Sent while a run is going. Messages are read between its steps; commands wait for it to end. */
  private stackCache: ProjectStack | undefined;
  /** On "Universal Router · Auto": the Brain's sub-model this session is running on. */
  private lastPrompt = "";
  private readonly queued: Array<{ id: string; text: string; kind: "message" | "command"; attachments?: SubmitInput["attachments"] }> = [];
  /** set while what was queued is being worked through, so anything new joins the end */
  private runningQueue = false;
  /** a `!command` the user is running */
  private shell: { controller: AbortController; processes: ProcessRegistry } | null = null;
  private repeatTimer: ReturnType<typeof setInterval> | null = null;
  private repeatPrompt: string | null = null;
  private readonly deps: RuntimeDeps;
  private readonly translator: SseTranslator;
  private readonly permissions: PermissionEngine;
  private readonly questions: QuestionEngine;
  private readonly planEngine: PlanApprovalEngine;
  private readonly hooksRunner: HookRunner;
  private readonly checkpointer: TurnCheckpointer;
  private readonly spillStore: ReturnType<typeof createSpillStore>;
  private readonly router: CommandRouter;
  private readonly skillBodies: ReturnType<typeof scanSkillCatalog>["bodies"];
  private readonly agents: ReturnType<typeof loadAgents>;
  private readonly pluginHooks: HookConfig[];
  private readonly pluginLsp: LspServerSpec[];
  /** language servers; processes start only when the Lsp tool is used */
  private readonly lsp: LspManager;
  /** set when provider settings change mid-turn; the loop is rebuilt after that turn */
  private loopStale = false;
  /** The latest context reading, for /cost and /doctor. */
  private lastContextTokens: number | undefined;
  private lastContextWindow: number | undefined;

  private loop: AgentLoop | null = null;
  private activeTurn: { turnId: string; startedAt: number } | null = null;
  private mode: PermissionMode;
  private providerId: string;
  private modelId: string | null;
  private agentName: string | null;
  private disposed = false;

  constructor(deps: RuntimeDeps, row: SessionRow) {
    this.deps = deps;
    this.sessionId = row.id;
    this.workspaceRoot = row.workspace;
    this.mode = isMode(row.mode) ? row.mode : "default";
    this.providerId = row.provider_id ?? "anthropic";
    this.modelId = row.model_id ?? null;
    this.agentName = row.agent_name ?? null;
    this.translator = new SseTranslator(row.id);

    const home = deps.userHome ?? os.homedir();
    const plugins = enabledPluginComponents(home);
    const trusted = deps.trust.isAllowed(this.workspaceRoot);
    this.pluginHooks = plugins.hooks;
    this.pluginLsp = plugins.lspServers;
    this.lsp = new LspManager({
      workspaceRoot: this.workspaceRoot,
      ...(deps.userHome !== undefined ? { home: deps.userHome } : {}),
      // Project language-server config starts processes, so it needs trust.
      allowed: trusted,
      pluginServers: this.pluginLsp,
      ...(deps.log !== undefined ? { log: (message: string) => deps.log?.("warn", message) } : {}),
    });
    const skills = scanSkillCatalog([...plugins.skillRoots, ...skillRoots(this.workspaceRoot, home)]);
    this.skillBodies = skills.bodies;
    this.agents = loadAgents(this.workspaceRoot, home, plugins.agentDirs);

    this.permissions = new PermissionEngine({
      workspaceRoot: this.workspaceRoot,
      mode: this.mode,
      sessionId: this.sessionId,
      settingsLocalPath: path.join(this.workspaceRoot, ".harness", "settings.local.json"),
      // A repository cannot pre-approve its own tools: its rules need trust first.
      loadPersistedRules: trusted,
      wrapPersist: (write) => deps.trust.editByUser(this.workspaceRoot, write),
      rules: loadPermissionRules(this.workspaceRoot, permissionRuleSources(this.workspaceRoot, home, trusted)),
      headlessAutoDeny: false,
      ...(deps.extraRoots !== undefined ? { extraRoots: deps.extraRoots } : {}),
    });

    this.questions = new QuestionEngine((event) => this.forward(event));
    this.planEngine = new PlanApprovalEngine((event) => this.forward(event));

    this.hooksRunner = new HookRunner({
      configs: this.activeHooks(trusted),
      sessionId: this.sessionId,
      cwd: this.workspaceRoot,
    });

    this.checkpointer = new TurnCheckpointer({
      store: deps.store,
      sessionId: this.sessionId,
      workspaceRoot: this.workspaceRoot,
    });

    this.spillStore = createSpillStore(
      path.join(deps.dataRoot ?? deps.vault.getDataDir(), "spill", this.sessionId),
    );

    this.router = new CommandRouter({ roots: [...plugins.commandRoots, ...commandRoots(this.workspaceRoot, home)] });
    this.router.setSkills(this.skillBodies.values());
    this.router.setMcpPrompts(deps.mcp.promptCommands());
  }

  /** The user's and plugins' hooks, plus the folder's own in a trusted folder. */
  private activeHooks(trusted: boolean): HookConfig[] {
    const home = this.deps.userHome ?? os.homedir();
    return [
      ...loadHookConfigs([
        { base: home, file: path.join(".harness", "settings.json"), source: "user" },
        ...(trusted
          ? [
              { base: this.workspaceRoot, file: path.join(".harness", "settings.json"), source: "project" as const },
              { base: this.workspaceRoot, file: path.join(".harness", "settings.local.json"), source: "local" as const },
            ]
          : []),
      ]),
      ...this.pluginHooks,
    ];
  }

  /** Used by RuntimeManager to fan out ConfigChange and worktree events. */
  async fireHook(
    event: HookEventName,
    payload: Omit<HookPayload, "event" | "sessionId" | "cwd" | "timestamp">,
  ): Promise<void> {
    try {
      await this.hooksRunner.fire(event, payload);
    } catch { /* a broken hook never breaks the request that triggered it */ }
  }

  /** Takes effect immediately, including in an open session, in both directions. */
  applyWorkspaceTrust(): void {
    const home = this.deps.userHome ?? os.homedir();
    const trusted = this.deps.trust.isAllowed(this.workspaceRoot);
    this.hooksRunner.setConfigs(this.activeHooks(trusted));
    this.permissions.setWorkspaceRules(
      trusted,
      loadPermissionRules(this.workspaceRoot, permissionRuleSources(this.workspaceRoot, home, trusted))
        .filter((rule) => rule.source !== "user"),
    );
  }

  // ==== metadata ====

  get isBusy(): boolean {
    return this.activeTurn !== null || this.runningQueue;
  }

  get currentTurnId(): string | null {
    return this.activeTurn?.turnId ?? null;
  }

  get currentMode(): PermissionMode {
    return this.mode;
  }

  row(): SessionRow {
    const row = this.deps.store.getSession(this.sessionId);
    if (row === undefined) throw notFound(`Unknown session: ${this.sessionId}`);
    return row;
  }

  // ==== turn lifecycle ====

  /**
   * Accepts a prompt or slash command. Built-in commands execute inline and
   * publish a `session.updated` command output; prompts become agent turns.
   */
  async submit(input: SubmitInput): Promise<{ turnId: string; queued?: boolean }> {
    if (this.disposed) throw conflict("session.closed", "Session runtime is disposed");

    const text = input.content.trim();
    if (text.length === 0) throw badRequest("Message content must not be empty");

    const shellCommand = shellCommandOf(text);
    // Changing the model doesn't need the run to end: its next request uses the new one.
    if (this.activeTurn !== null && /^\/model(\s|$)/.test(text)) return this.runCommand(text, input.attachments);

    if (this.isBusy) {
      const turnId = this.activeTurn?.turnId ?? "queued";
      const id = "queued_" + crypto.randomUUID().slice(0, 12);
      if (shellCommand !== null) {
        this.queued.push({ id, text, kind: "command" });
      } else if (text.startsWith("/")) {
        // Refused now rather than at the end of the run, when the typo is long forgotten.
        if (!this.router.knows(text)) throw badRequest(`Unknown command: ${text.split(/\s/)[0] ?? text}`);
        this.queued.push({ id, text, kind: "command", ...(input.attachments !== undefined ? { attachments: input.attachments } : {}) });
      } else {
        // The agent reads it at its next step, without stopping what it is doing.
        this.queued.push({ id, text: composeUserText(text, input.attachments), kind: "message" });
      }
      this.publishQueue();
      return { turnId, queued: true };
    }

    if (shellCommand !== null) return this.startShell(shellCommand);
    if (text.startsWith("/")) return this.runCommand(text, input.attachments, input.modeOverride);

    this.nameAfterFirstMessage(text);
    return this.startTurn(composeUserText(text, input.attachments), input.modeOverride);
  }

  private async runCommand(text: string, attachments: SubmitInput["attachments"], modeOverride?: PermissionMode): Promise<{ turnId: string }> {
    const outcome = await this.router.execute(text, this.workspaceRoot, {
      catalog: () => this.router.catalog(),
      loop: (request) => this.setRepeat(request),
      clear: () => {
        // The saved transcript stays; the model just doesn't get it from the next turn on.
        this.deps.store.clearHistoryView(this.sessionId);
        this.loop = null;
        this.lastContextTokens = 0;
        this.publish("session.updated", { kind: "context.budget", estimatedTokens: 0, contextWindow: this.lastContextWindow ?? 0, compacted: false, cleared: true });
        return "Context cleared. The model starts fresh from your next message; the transcript above is kept for you.";
      },
      memory: () => {
        const file = assembleSystemPrompt({ workspaceRoot: this.workspaceRoot, mode: this.mode, skillBodies: this.skillBodies, hasTodos: true, ...(this.deps.userHome !== undefined ? { userHome: this.deps.userHome } : {}) }).memoryPath;
        return file !== undefined ? "Memory file in the prompt: " + file : "No AGENTS.md yet. Run /init to create one.";
      },
      todos: () => {
        const items = this.deps.store.listTodos(this.sessionId);
        if (items.length === 0) return "No todos in this session.";
        const mark: Record<string, string> = { completed: "[x]", in_progress: "[~]", pending: "[ ]" };
        return items.map((item) => (mark[item.status] ?? "[ ]") + " " + item.content).join("\n");
      },
      cost: () => {
        const usage = this.deps.store.sumUsage(this.sessionId);
        const context = this.contextUsage();
        return [
          "Tokens this session: " + usage.input_tokens.toLocaleString("en-US") + " in, " + usage.output_tokens.toLocaleString("en-US") + " out.",
          context === null ? "Context: not measured yet." : "Context now: about " + context.used.toLocaleString("en-US") + " of " + context.window.toLocaleString("en-US") + " tokens (" + Math.round((context.used / context.window) * 100) + "%).",
        ].join("\n");
      },
      resume: () => {
        const rows = this.deps.store.listSessions(this.workspaceRoot).filter((row) => row.id !== this.sessionId).slice(0, 10);
        if (rows.length === 0) return "No other sessions in this folder.";
        return ["Other sessions in this folder (open one from the sidebar):", ...rows.map((row) => "- " + (row.title ?? "(untitled)") + "  " + new Date(row.updated_at).toLocaleString())].join("\n");
      },
      plan: () => {
        this.setMode(this.mode === "plan" ? "default" : "plan");
        return this.mode === "plan" ? "Plan mode on: I'll research and write a plan, and change nothing." : "Plan mode off (Manual).";
      },
      init: () => {
        const { created, file } = initAgentsMd(this.workspaceRoot);
        this.loopStale = true;
        return (created ? "Created " : "Already there: ") + file;
      },
      doctor: () => this.doctor(),
      revert: (id) => {
        const list = this.deps.store.listCheckpoints(this.sessionId);
        if (id === undefined) {
          if (list.length === 0) return "No checkpoints yet. One is taken before each turn that changes files.";
          return ["Checkpoints (newest last); run /revert <id>:", ...list.slice(-10).map((c) => "- " + c.ckpt_id + "  " + new Date(c.created_at).toLocaleString())].join("\n");
        }
        const done = this.revert(id);
        return "Reverted to " + id + ": " + done.restored.length + " restored, " + done.deleted.length + " removed.";
      },
      compact: (focus) => this.compact(focus).then((r) =>
        `Compacted: ${r.beforeTokens} → ${r.afterTokens} tokens (${r.droppedMessages} dropped)`),
      agents: () => this.agents.defs.map((a) => `${a.name} — ${a.description}`).join("\n"),
      permissions: () => `mode=${this.mode}; session allows: ${this.permissions.sessionRulePatterns().join(", ") || "none"}`,
      mcp: () => this.deps.mcp.list().map((s) => `${s.name} [${s.status}] ${s.tools.length} tools`).join("\n"),
      model: (target) => this.switchModel(target),
      status: () => this.statusText(),
      context: () => this.contextText(),
      config: () => describeSettings(this.layeredSettings()),
      exportTranscript: (file) => this.exportConversation(file),
      hooks: () => formatHooks(this.activeHooks(this.deps.trust.isAllowed(this.workspaceRoot))),
      skills: () => this.skillsText(),
      addDir: (dir) => this.addFolder(dir),
      outputStyle: (id) => this.switchOutputStyle(id),
      tasks: () => this.tasksText(),
    });

    if (outcome.kind === "builtin") {
      this.publish("session.updated", {
        kind: "command.output",
        command: "/" + outcome.name,
        output: outcome.output,
      });
      return { turnId: "cmd_" + crypto.randomUUID().slice(0, 12) };
    }
    if (outcome.kind === "unknown") {
      throw badRequest(outcome.message, [{ path: "content", message: outcome.message }]);
    }
    const prompt = outcome.kind === "mcp_prompt"
      ? await this.deps.mcp.expandPrompt(outcome.server, outcome.prompt, outcome.args).catch((e: unknown) => {
          throw badRequest((e as Error).message);
        })
      : outcome.prompt;
    return this.startTurn(composeUserText(prompt, attachments), modeOverride);
  }

  private startTurn(userText: string, modeOverride?: PermissionMode): { turnId: string } {
    const turnId = "turn_" + crypto.randomUUID().replace(/-/g, "").slice(0, 16);
    this.activeTurn = { turnId, startedAt: Date.now() };
    void this.runTurn(userText, turnId, modeOverride).finally(() => {
      if (this.activeTurn?.turnId === turnId) this.activeTurn = null;
      void this.runQueued();
    });
    return { turnId };
  }

  /** `!command`: the user's own command, so it asks nobody. Its output joins the conversation and the agent responds. */
  private startShell(command: string): { turnId: string } {
    const turnId = "turn_" + crypto.randomUUID().replace(/-/g, "").slice(0, 16);
    this.activeTurn = { turnId, startedAt: Date.now() };
    void this.runShell(command, turnId).finally(() => {
      if (this.activeTurn?.turnId === turnId) this.activeTurn = null;
      void this.runQueued();
    });
    return { turnId };
  }

  private async runShell(command: string, turnId: string): Promise<void> {
    const shell = { controller: new AbortController(), processes: new ProcessRegistry() };
    this.shell = shell;
    let output: string;
    try {
      const result = await bashTool.execute(
        { command, timeout: 600_000 },
        { workspaceRoot: this.workspaceRoot, readFiles: new Map(), signal: shell.controller.signal, processes: shell.processes },
      );
      output = result.text.length > SHELL_OUTPUT_CAP ? "(earlier output cut)\n" + result.text.slice(-SHELL_OUTPUT_CAP) : result.text;
    } catch (e) {
      output = (e as Error).message;
    } finally {
      this.shell = null;
    }
    if (shell.controller.signal.aborted) {
      this.publish("session.updated", { kind: "command.output", command: "!" + command, output: "Stopped." });
      return;
    }
    const text = "I ran this in the shell myself:\n$ " + command + "\n" + output;
    this.publish("session.updated", { kind: "user.injected", id: turnId, text });
    await this.runTurn(text, turnId);
  }

  /**
   * What the run left, in the order it was sent: commands, which wait for its end, and
   * messages it ended before reading (Stop, or a provider error). A command that starts a
   * run of its own pauses this; the end of that run picks it up again.
   */
  private async runQueued(): Promise<void> {
    if (this.runningQueue) return;
    this.runningQueue = true;
    try {
      while (this.activeTurn === null && !this.disposed) {
        const next = this.queued[0];
        if (next === undefined) break;
        if (next.kind === "message") {
          this.startTurn(this.drainQueue(true).join("\n\n"));
          break;
        }
        this.queued.shift();
        this.publishQueue();
        const shellCommand = shellCommandOf(next.text);
        if (shellCommand !== null) {
          this.startShell(shellCommand);
          break;
        }
        try {
          await this.runCommand(next.text, next.attachments);
        } catch (e) {
          this.publish("session.updated", { kind: "command.output", command: next.text, output: (e as Error).message });
        }
      }
    } finally {
      this.runningQueue = false;
    }
  }

  private queueView(): Array<{ id: string; text: string; kind: "message" | "command" }> {
    return this.queued.map(({ id, text, kind }) => ({ id, text, kind }));
  }

  private publishQueue(): void {
    this.publish("session.updated", { kind: "queue.changed", queued: this.queueView() });
  }

  /**
   * Hands queued messages over to be sent, and tells the app they are now in the conversation.
   * Commands stay queued. `upToCommand` keeps the order when one is still waiting ahead of later messages.
   */
  private drainQueue(upToCommand = false): string[] {
    const firstCommand = upToCommand ? this.queued.findIndex((item) => item.kind === "command") : -1;
    const candidates = firstCommand < 0 ? this.queued : this.queued.slice(0, firstCommand);
    const items = candidates.filter((item) => item.kind === "message");
    if (items.length === 0) return [];
    for (const item of items) this.queued.splice(this.queued.indexOf(item), 1);
    this.publishQueue();
    for (const item of items) this.publish("session.updated", { kind: "user.injected", id: item.id, text: item.text });
    return items.map((item) => item.text);
  }

  /** Moves running commands to the background, a subagent's too. Says how many; the run carries on. */
  moveToBackground(): number {
    return this.activeTurn === null ? 0 : ((this.shell?.processes ?? this.loop?.processes)?.moveToBackground(true) ?? 0);
  }

  /**
   * Gets queued messages read now. A command this run is waiting on moves to the background and
   * they're read in this same run. Anything that can't move, or the model mid-reply, is interrupted
   * and they go next. Queued commands wait for the end of the run regardless, so a `!command`
   * ahead of the messages means ending the run for it.
   */
  sendNow(): { moved: number; interrupted: boolean } {
    const firstMessage = this.queued.findIndex((item) => item.kind === "message");
    if (this.activeTurn === null || firstMessage < 0) return { moved: 0, interrupted: false };
    const firstShell = this.queued.findIndex((item) => item.kind === "command" && shellCommandOf(item.text) !== null);
    if (firstShell >= 0 && firstShell < firstMessage) return { moved: 0, interrupted: this.abort() };
    const processes = this.shell?.processes ?? this.loop?.processes;
    const moved = processes?.moveToBackground() ?? 0;
    if (moved === 0 || processes === undefined) return { moved: 0, interrupted: this.abort() };
    // Another command from the same step would otherwise run before the agent gets to read them.
    processes.moveNewCommands = true;
    return { moved, interrupted: false };
  }

  /** Takes back a message that hasn't been read yet. False if it's too late. */
  cancelQueued(id: string): boolean {
    const index = this.queued.findIndex((item) => item.id === id);
    if (index < 0) return false;
    this.queued.splice(index, 1);
    this.publishQueue();
    return true;
  }

  /** The live task of the routed turn in progress: the router reports each attempt to it (session/live-task.ts). */
  private activeLive: LiveTask | null = null;
  /** Set by resumeTask: the next routed turn continues this saved task (only its remaining work) instead of starting a new one. */
  private pendingResume: { taskId: string; approved: boolean } | null = null;

  /**
   * POST /api/tasks/:id/resume and /approve: continues a SUSPENDED / INTERRUPTED / AWAITING_APPROVAL task in this session.
   * Starts a routed turn on the SAME task (a new attempt, lease taken or refused, continuity = remaining work). Refused when a turn runs.
   */
  resumeTask(taskId: string, approved: boolean): { turnId: string } | { refused: string } {
    const rec = this.deps.tasks?.get(taskId);
    if (rec === undefined) return { refused: "no such task" };
    if (this.activeTurn !== null) return { refused: "this session is busy with another turn" };
    this.pendingResume = { taskId, approved };
    return this.startTurn(rec.request);
  }

  private async runTurn(userText: string, turnId: string, modeOverride?: PermissionMode): Promise<void> {
    const restoreMode = this.mode;
    const routed = this.providerId === ROUTER_PROVIDER && this.deps.router !== undefined;
    const ledger = ledgerFor(this.deps.dataRoot ?? defaultDataDir());
    // Passes the router records during this turn wait here until the harness has had its say (outcomes/turn-scope.ts).
    await runInTurnOutcomes(async (scope) => {
      let live: LiveTask | null = null;
      let liveVerification: Awaited<ReturnType<typeof finishRoutedTurn>>["verification"] = null;
      let liveStop = "stop";
      const decisionsSeen = new Set(this.deps.router?.decisions ?? []);
      let liveError: string | undefined;
      try {
        if (routed && this.deps.tasks !== undefined) {
          const resumeReq = this.pendingResume;
          this.pendingResume = null;
          const started = resumeReq !== null
            ? LiveTask.resume(this.deps.tasks, { taskId: resumeReq.taskId, sessionId: this.sessionId, turnId, approved: resumeReq.approved })
            : LiveTask.begin(this.deps.tasks, { workspace: this.workspaceRoot, request: userText, sessionId: this.sessionId, turnId });
          if (!started.ok) {
            // Another execution is writing this workspace: never two writers (docs/engineering/QUOTA_MANAGEMENT_REPORT.md, leases).
            this.publish("turn.error", { turnId, message: "Not started: " + started.reason });
            return;
          }
          live = started.task;
          this.activeLive = live;
          // A significant downgrade waits for the user: the approval request is shown in the session stream (and the Tasks tab) with the task id.
          live.onAttempt = (a) => this.publish("session.updated", { kind: "route.attempt", appId: a.appId, modelId: a.modelId, transport: a.transport });
          live.onApproval = (info) => this.publish("session.updated", { kind: "command.output", command: "task:approval", output: "Approval needed for task " + info.taskId + ". " + info.note + " Approve, resume or cancel it in Settings > Routing > Tasks (POST /api/tasks/" + info.taskId + "/approve)." });
        }
        if (modeOverride !== undefined) {
          this.permissions.setMode(modeOverride);
          this.loop?.setMode(modeOverride);
        }
        const loop = await this.ensureLoop();
        await this.applyTurnThinking(userText);
        const checkpointRows = () => this.deps.store.listCheckpoints(this.sessionId).map((c) => ({ ckpt_id: c.ckpt_id, manifest_json: c.manifest_json }));
        const before = checkpointMarks(checkpointRows());
        // The files this turn changed so far, from the checkpoint marks: what a continuation after a limit must not redo.
        live?.setProgress(() => changedFilesSince(before, checkpointRows(), this.workspaceRoot).map((f) => ({ path: f.path, status: f.change })));
        // Their diffs (from the harness checkpoints) go into the continuity a taking-over app is given.
        live?.setDiffs(() => checkpointDiffs(before, checkpointRows(), this.workspaceRoot, this.checkpointer.dir));
        const decisionsBefore = new Set(this.deps.router?.decisions ?? []);
        const turnStartedAt = Date.now();
        // RLVR trajectories go under the data dir only (the recorder refuses a git checkout); a failure to open it is not a failure of the turn.
        let rlvrRecorder: TrajectoryRecorder | null = null;
        try {
          if (routed && (this.deps.dataRoot !== undefined || process.env.VITEST === undefined)) rlvrRecorder = new TrajectoryRecorder(this.deps.dataRoot ?? defaultDataDir());
        } catch { /* recording off */ }
        const skillNote = this.skillNoteFor(userText);
        const result = await loop.run(userText, skillNote === null ? [] : [skillNote]);
        liveStop = result.stopReason;
        liveError = result.error;
        // The loop's abort controller is one-shot: a cancelled turn must not be
        // reused or every later turn aborts instantly.
        if (result.stopReason === "cancelled" || loop.signal.aborted) {
          this.loop = null;
        }
        // Usage is stored per model call as it happens (usage.call), keyed by call id, so a turn's
        // total is not stored a second time here (that is how one call's tokens were counted twice).
        void result.usage;
        if (result.error !== undefined && result.stopReason === "error") {
          this.deps.log?.("warn", `turn ${turnId} failed: ${result.error}`);
        }
        // A routed turn that changed files is verified with the project's own check, repaired in this same session, and reported.
        if (routed && result.stopReason !== "cancelled" && result.stopReason !== "error" && !loop.signal.aborted) {
          let turnIndex = result.turns;
          const finished = await finishRoutedTurn({
            workspaceRoot: this.workspaceRoot,
            userHome: this.deps.userHome ?? os.homedir(),
            projectTrusted: this.deps.trust.isAllowed(this.workspaceRoot),
            before,
            rows: checkpointRows,
            exec: harnessExec(this.permissions, bashTool, this.workspaceRoot),
            repair: async (prompt) => {
              scope.round++;
              live?.noteVerificationFailure(prompt);
              this.publish("session.updated", { kind: "user.injected", id: "verify-" + crypto.randomUUID().slice(0, 8), text: prompt });
              const repaired = await loop.run(prompt);
              turnIndex = repaired.turns;
              if (repaired.stopReason === "cancelled" || loop.signal.aborted) this.loop = null;
              return repaired.stopReason !== "cancelled" && repaired.stopReason !== "error";
            },
            signal: () => this.loop?.signal,
            decisions: () => (this.deps.router?.decisions ?? []).filter((d) => !decisionsBefore.has(d)),
            title: () => this.row().title ?? null,
            scope,
            ledger,
            publish: {
              begin: () => this.forward({ type: "turn.started", turnIndex: ++turnIndex }),
              report: (text) => {
                try {
                  this.deps.store.appendMessage(this.sessionId, "report-" + crypto.randomUUID().slice(0, 12), "assistant", JSON.stringify([{ kind: "text", text }]));
                } catch (e) {
                  this.deps.log?.("warn", "task report was not saved: " + (e as Error).message);
                }
                this.forward({ type: "message.delta", text });
                this.forward({ type: "turn.completed", turnIndex, stopReason: "stop", usage: { inputTokens: 0, outputTokens: 0 } });
              },
            },
            ...(this.deps.log !== undefined ? { log: this.deps.log } : {}),
            ...(rlvrRecorder !== null && live !== null ? { rlvr: { recorder: rlvrRecorder, ids: () => live!.ids(), startedAt: turnStartedAt, intentRepairs: () => live!.repairRoundsUsed() } } : {}),
          });
          liveVerification = finished.verification;
        }
      } catch (e) {
        const message = (e as Error).message;
        this.deps.log?.("error", `turn ${turnId} crashed: ${message}`);
        this.publish("turn.error", { turnId, message });
        liveStop = "error";
        liveError = message;
      } finally {
        // The task's record: what the router used, its fallbacks, and the final verification (session/live-task.ts).
        this.activeLive = null;
        if (live !== null) {
          live.noteDecisions((this.deps.router?.decisions ?? []).filter((d) => !decisionsSeen.has(d)));
          live.finish({ stopReason: liveStop, error: liveError, cancelled: liveStop === "cancelled" || this.loop?.signal.aborted === true, verification: liveVerification, changedFiles: liveVerification !== null });
        }
        // Whatever the turn did not settle (a stopped or failed turn, a turn that was not verified) is written as the router saw it.
        settleTurnOutcomes(scope, ledger, { kind: "none" });
        if (modeOverride !== undefined) {
          this.permissions.setMode(restoreMode);
          this.loop?.setMode(restoreMode);
        }
      }
    });
  }

  abort(): boolean {
    if (this.activeTurn === null) return false;
    if (this.shell !== null) {
      // The loop is idle: aborting it would only spoil it for the next run.
      this.shell.controller.abort();
      return true;
    }
    this.loop?.abort();
    // A tool waiting on an approval would otherwise wait forever: questions and
    // plans listen for the abort signal, but permission asks only end by resolving.
    for (const request of this.permissions.pendingRequests()) {
      this.permissions.resolve({ requestId: request.requestId, decision: "deny", feedback: "Stopped by the user." });
    }
    // Mark the runtime free immediately; the loop settles asynchronously.
    return true;
  }

  async compact(focus?: string): Promise<{
    beforeTokens: number;
    afterTokens: number;
    droppedMessages: number;
  }> {
    const loop = await this.ensureLoop();
    const result = await loop.compactNow(focus);
    return {
      beforeTokens: result.beforeTokens,
      afterTokens: result.afterTokens,
      droppedMessages: result.droppedMessages,
    };
  }

  revert(checkpointId: string): { restored: string[]; deleted: string[] } {
    const manifestRow = this.deps.store
      .listCheckpoints(this.sessionId)
      .find((c) => c.ckpt_id === checkpointId);
    if (manifestRow === undefined) throw notFound(`Unknown checkpoint: ${checkpointId}`);

    const result = this.checkpointer.revertTo(checkpointId);
    let createdAt = manifestRow.created_at;
    try {
      const manifest = JSON.parse(manifestRow.manifest_json) as { createdAt?: number };
      if (typeof manifest.createdAt === "number") createdAt = manifest.createdAt;
    } catch { /* keep row timestamp */ }
    this.deps.store.deleteMessagesAfterTime(this.sessionId, createdAt);
    // History is now stale; the next turn rehydrates from SQLite.
    this.loop = null;

    this.publish("session.updated", {
      kind: "reverted",
      checkpointId,
      restored: result.restored.length,
      deleted: result.deleted.length,
    });
    return { restored: result.restored, deleted: result.deleted };
  }

  // ==== suspensions ====

  resolvePermission(
    requestId: string,
    decision: "allow_once" | "allow_session" | "allow_project" | "deny",
    updatedInput?: unknown,
    feedback?: string,
  ): boolean {
    return this.permissions.resolve({
      requestId,
      decision,
      ...(updatedInput !== undefined ? { updatedInput } : {}),
      ...(feedback !== undefined ? { feedback } : {}),
    });
  }

  resolveQuestion(
    questionId: string,
    answers: Record<string, string | string[]> | undefined,
    approved?: boolean,
    editedPlan?: string,
    nextMode?: "default" | "acceptEdits",
  ): boolean {
    // A question id resolves an AskUser pause; a plan id resolves the plan card.
    const questionOk = this.questions.resolve(questionId, toAnswers(answers));
    if (questionOk) return true;
    if (approved === undefined) {
      const verdict: PlanVerdict = { kind: "reject", feedback: "Plan rejected by user" };
      return this.planEngine.resolve(questionId, verdict);
    }
    const verdict: PlanVerdict = approved
      ? {
          kind: "approve",
          proceedMode: nextMode ?? "acceptEdits",
          ...(editedPlan !== undefined ? { editedPlan } : {}),
        }
      : { kind: "keep_planning" };
    const resolved = this.planEngine.resolve(questionId, verdict);
    if (resolved && approved && nextMode !== undefined) this.setMode(nextMode);
    return resolved;
  }

  setMode(mode: PermissionMode): void {
    this.mode = mode;
    this.permissions.setMode(mode);
    this.deps.store.updateSession(this.sessionId, { mode });
    if (this.loop !== null) {
      // Emits `mode.changed` → translator → `session.updated`.
      this.loop.setMode(mode);
    } else {
      this.publish("session.updated", { kind: "mode.changed", mode });
    }
  }

  setProviderAndModel(providerId: string, modelId?: string | null): void {
    this.providerId = providerId;
    this.modelId = modelId ?? null;
    this.deps.store.updateSession(this.sessionId, {
      provider_id: providerId,
      ...(modelId !== undefined && modelId !== null ? { model_id: modelId } : {}),
    });
    // A running loop takes the new model at its next request. Dropping it would leave Stop unable to reach it.
    if (this.activeTurn !== null && this.loop !== null) void this.applyModelToRunningLoop();
    // Otherwise it takes effect on a fresh loop.
    else this.loop = null;
    this.publish("session.updated", { kind: "model.changed", providerId, modelId: modelId ?? null });
  }

  /** What this folder is built in, worked out once per session. */
  private stack(): ProjectStack {
    this.stackCache ??= analyzeProjectStack(this.workspaceRoot);
    return this.stackCache;
  }

  /** Cascade: each turn starts on a fast model; easy turns stay there. */

  /** Fan-Out: each subagent task goes to the next of the role's best apps in turn. */
  private fanOutTurn = new Map<string, number>();

  /** The prompt bar's thinking level, for the session's model (the router passes it on to agents itself). */
  private async applyTurnThinking(prompt: string): Promise<void> {
    this.lastPrompt = prompt;
    const level = this.deps.routerSettings?.thinking ?? "default";
    if (this.loop === null || this.providerId === ROUTER_PROVIDER) return;
    const effort = level !== "default" ? level : resolveThinking("auto", prompt, this.stack());
    this.loop.setEffort(effort);
    this.publish("session.updated", { kind: "thinking.changed", level: effort });
  }

  private async applyModelToRunningLoop(): Promise<void> {
    try {
      const { adapter, model, auth } = await this.resolveProvider();
      this.loop?.setModel(adapter, model, auth);
    } catch (e) {
      // The run carries on with the model it has; the next one reports this properly.
      this.loopStale = true;
      this.publish("session.updated", { kind: "command.output", command: "/model", output: (e as Error).message });
    }
  }

  /** Drops the cached loop so the next turn rebuilds it (config changed). */
  invalidateLoop(): void {
    // Changing settings must not kill work in progress.
    if (this.activeTurn !== null) {
      this.loopStale = true;
      return;
    }
    if (this.loop !== null) {
      this.loop.abort();
      this.loop = null;
    }
  }

  setAgent(agentName: string | null): void {
    this.agentName = agentName;
    this.deps.store.updateSession(this.sessionId, { agent_name: agentName });
    this.loop = null;
    this.publish("session.updated", { kind: "agent.changed", agentName });
  }

  /** Sessions are found again by what they were for; only one still unnamed gets this. */
  private nameAfterFirstMessage(text: string): void {
    if (this.deps.store.getSession(this.sessionId)?.title !== "New session") return;
    // Named after its PURPOSE (router/purpose.ts), never overwriting a title the user set.
    this.setTitle(purposeTitle(text));
  }

  setTitle(title: string): void {
    this.deps.store.updateSession(this.sessionId, { title });
    this.publish("session.updated", { kind: "title.changed", title });
  }

  // ==== hydration ====

  full(): Record<string, unknown> {
    const row = this.row();
    const usage = this.deps.store.sumUsage(this.sessionId);
    const toolCalls = this.deps.store.listToolCalls(this.sessionId);
    const messages = this.deps.store.listMessages(this.sessionId).map((m) => ({
      id: m.id,
      role: m.role,
      seq: m.seq,
      blocks: parseBlocks(m.blocks_json),
    }));
    return {
      id: row.id,
      workspace: row.workspace,
      title: row.title ?? null,
      mode: row.mode ?? "default",
      providerId: row.provider_id ?? null,
      modelId: row.model_id ?? null,
      agentName: row.agent_name ?? null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      busy: this.isBusy,
      turnId: this.currentTurnId,
      // A run that never finished: the last message is the user's and nothing answered it, or a tool call was
      // cut off by a restart (reconcileRunning). Never left looking like it is still running.
      interrupted: !this.isBusy && isInterrupted(messages as Array<{ role: string; blocks: unknown[] }>, toolCalls),
      messages,
      toolCalls,
      todos: this.deps.store.listTodos(this.sessionId),
      checkpoints: this.deps.store.listCheckpoints(this.sessionId).map((c) => {
        let files: unknown[] = [];
        try {
          const manifest = JSON.parse(c.manifest_json) as { files?: unknown[] };
          files = manifest.files ?? [];
        } catch { /* malformed manifest stays empty */ }
        return { ckptId: c.ckpt_id, turnId: c.turn_id, createdAt: c.created_at, files: files.length };
      }),
      queuedMessages: this.queueView(),
      pendingApprovals: this.permissions.pendingRequests(),
      pendingQuestions: this.questions.listPending(),
      pendingPlans: this.planEngine.listPending(),
      usage: {
        inputTokens: usage.input_tokens,
        outputTokens: usage.output_tokens,
        costUsd: this.costOf(usage.input_tokens, usage.output_tokens),
      },
      permissions: this.deps.store.listPermissions(this.sessionId),
    };
  }

  /** Snapshot events a fresh SSE subscriber sees before the live tail. */
  snapshot(): SnapshotEvent[] {
    const row = this.row();
    const events: SnapshotEvent[] = [
      {
        event: "session.updated",
        data: {
          kind: "snapshot",
          session: {
            id: row.id,
            title: row.title ?? null,
            mode: row.mode ?? "default",
            providerId: row.provider_id ?? null,
            modelId: row.model_id ?? null,
            agentName: row.agent_name ?? null,
            busy: this.isBusy,
            turnId: this.currentTurnId,
          },
        },
      },
      { event: "todos.updated", data: { items: this.deps.store.listTodos(this.sessionId) } },
    ];
    for (const request of this.permissions.pendingRequests()) {
      events.push({ event: "permission.requested", data: request });
    }
    for (const question of this.questions.listPending()) {
      events.push({
        event: "question.requested",
        data: {
          questionId: question.questionId,
          toolCallId: question.toolCallId,
          question: question.payload,
        },
      });
    }
    for (const plan of this.planEngine.listPending()) {
      const history = this.planEngine.history.find((h) => h.requestId === plan.requestId);
      events.push({
        event: "plan.requested",
        data: {
          requestId: plan.requestId,
          toolCallId: plan.toolCallId,
          planMarkdown: history?.planMarkdown ?? "",
          version: history?.version ?? this.planEngine.version,
        },
      });
    }
    const usage = this.deps.store.sumUsage(this.sessionId);
    events.push({
      event: "usage.updated",
      data: {
        cumulative: { inputTokens: usage.input_tokens, outputTokens: usage.output_tokens },
      },
    });
    // A page that connects mid-session gets the meter's last reading, not 0.
    if (this.lastContextTokens !== undefined) {
      events.push({
        event: "session.updated",
        data: { kind: "context.budget", estimatedTokens: this.lastContextTokens, contextWindow: this.lastContextWindow ?? 0, compacted: false },
      });
    }
    return events;
  }

  // ==== loop assembly ====

  private async ensureLoop(): Promise<AgentLoop> {
    if (this.loopStale) {
      this.loopStale = false;
      this.loop = null;
    }
    if (this.loop !== null) return this.loop;
    if (this.disposed) throw conflict("session.closed", "Session runtime is disposed");

    const { adapter, model, auth } = await this.resolveProvider();
    const localTools: BuiltinTool[] = [
      ...createBuiltinTools({
        skillBodies: this.skillBodies,
        subagents: { defs: this.agents.defs, bodies: this.agents.bodies },
        memory: autoMemoryEnabled(this.deps.userHome ?? os.homedir()),
        lsp: this.lsp,
      }),
      ...(this.deps.extraTools ?? []),
      // Only the user's own settings can turn this on, never a project's.
      ...(desktopControlEnabled(this.deps.userHome ?? os.homedir()) ? [createComputerTool(), createVlmDesktop()] : []),
    ];
    // Local tools win over MCP bridges on name collision (spec 8).
    const seen = new Set(localTools.map((t) => t.name));
    const bridged: BuiltinTool[] = [];
    for (const tool of this.deps.mcp.bridgedTools()) {
      if (seen.has(tool.name)) continue;
      seen.add(tool.name);
      bridged.push(tool);
    }
    const tools = [...localTools, ...bridged];
    this.router.setMcpPrompts(this.deps.mcp.promptCommands());

    const assembled = assembleSystemPrompt({
      workspaceRoot: this.workspaceRoot,
      mode: this.mode,
      skillBodies: this.skillBodies,
      hasTodos: tools.some((t) => t.name === "TodoWrite"),
      ...(this.deps.userHome !== undefined ? { userHome: this.deps.userHome } : {}),
    });
    // InstructionsLoaded tells a hook which memory files are in the prompt.
    if (assembled.memoryPath !== undefined) {
      void this.hooksRunner
        .fire("InstructionsLoaded", { files: [assembled.memoryPath], source: "memory" })
        .catch(() => undefined);
    }

    this.loop = new AgentLoop({
      drainQueuedMessages: () => this.drainQueue(),
      provider: adapter,
      onModelSuccess: (_provider, modelId, stats) => {
        this.deps.routerSettings?.profiles.recordSuccess(this.actualModel().providerId + "/" + modelId, stats.latencyMs, stats.outputTokens);
      },
      auth,
      model,
      tools,
      systemPrompt: assembled.systemPrompt,
      workspaceRoot: this.workspaceRoot,
      home: this.deps.userHome ?? os.homedir(),
      history: this.loadHistory(),
      config: { maxTurns: 200, budgetFraction: 0.8, parallelReads: 6, loopGuardLimit: 3 },
      onEvent: (event) => this.forward(event),
      permissions: this.permissions,
      hooksRunner: this.hooksRunner,
      checkpointer: this.checkpointer,
      spill: this.spillStore,
      store: this.deps.store,
      sessionId: this.sessionId,
      questions: this.questions,
      planEngine: this.planEngine,
      checkEdit: (file) => this.lsp.problemsAfterEdit(file),
      // The router reads pictures itself, once it knows whether the model it chose can see (router/models.ts open).
      describeImage: async (image) => (this.providerId === ROUTER_PROVIDER ? null : pictureWords(image)),
      subagents: { defs: this.agents.defs, bodies: this.agents.bodies },
      resolveSubagentModel: (spec) => this.resolveSubagentModelFor(spec),
      mode: this.mode,
      depth: 0,
    });
    return this.loop;
  }

  /** The model's context as of the last request, or null before the first one. */
  private contextUsage(): { used: number; window: number } | null {
    const window = this.lastContextWindow;
    if (window === undefined || window <= 0 || this.lastContextTokens === undefined) return null;
    return { used: this.lastContextTokens, window };
  }

  private home(): string {
    return this.deps.userHome ?? os.homedir();
  }

  private layeredSettings(): ReturnType<typeof loadLayeredSettings> {
    return loadLayeredSettings({ cwd: this.workspaceRoot, home: this.home(), trusted: this.deps.trust.isAllowed(this.workspaceRoot) });
  }

  private statusText(): string {
    const actual = this.actualModel();
    const trusted = this.deps.trust.isAllowed(this.workspaceRoot);
    const text = formatStatus({
      sessionId: this.sessionId,
      version: harnessVersion,
      provider: actual.providerId,
      model: actual.modelId ?? "(default)",
      mode: this.mode,
      cwd: this.workspaceRoot,
      trusted,
      settingsFiles: this.layeredSettings().sources,
      mcpServers: this.deps.mcp.list().length,
      hooks: this.activeHooks(trusted).length,
      skills: this.skillBodies.size,
    });
    const extra = this.permissions.roots.slice(1);
    return text + (extra.length > 0 ? "\nExtra folders: " + extra.join(", ") : "");
  }

  private contextText(): string {
    const home = this.home();
    const tools = createBuiltinTools({
      skillBodies: this.skillBodies,
      subagents: { defs: this.agents.defs, bodies: this.agents.bodies },
      memory: autoMemoryEnabled(home),
      lsp: this.lsp,
    });
    const measured = this.contextUsage();
    const text = formatContext({
      systemPrompt: assembleSystemPrompt({ workspaceRoot: this.workspaceRoot, mode: this.mode, skillBodies: this.skillBodies, userHome: home, hasTodos: tools.some((t) => t.name === "TodoWrite") }).systemPrompt,
      toolSchemasChars: JSON.stringify(tools.map((t) => t.name + t.description)).length,
      history: this.loadHistory(),
      contextWindow: measured?.window ?? 0,
      memoryFiles: loadMemoryHierarchy(this.workspaceRoot, home).files.map((f) => f.path),
    });
    return measured === null
      ? text
      : text + "\nLast request, as the provider counted it: " + measured.used.toLocaleString("en-US") + " of " + measured.window.toLocaleString("en-US") + " tokens.";
  }

  /** The skills already named or loaded in this session: said once, they are in the conversation. */
  private readonly skillsTold = new Set<string>();

  /** The installed skills that fit this prompt, told to the model with it (skill-router.ts). Null: none fits, or they were told before. */
  private skillNoteFor(prompt: string): string | null {
    if (this.skillBodies.size === 0) return null;
    try {
      const found = skillsForTask(prompt, this.skillBodies.values(), { stack: analyzeProjectStack(this.workspaceRoot) }).filter((f) => !this.skillsTold.has(f.skill.id));
      const note = taskSkillNote(found);
      if (note === null) return null;
      for (const f of found) this.skillsTold.add(f.skill.id);
      this.publish("session.updated", { kind: "skills.matched", skills: found.map((f) => f.skill.id) });
      return note;
    } catch { return null; }
  }

  private skillsText(): string {
    const skills = [...this.skillBodies.values()];
    if (skills.length === 0) return "No skills installed.";
    return ["Skills (" + skills.length + "):", ...skills.map((b) => "- " + b.id + (b.description !== "" ? ": " + b.description : ""))].join("\n");
  }

  /** `/export [file]`: the whole saved conversation as Markdown, in the workspace. */
  private exportConversation(file: string | undefined): string {
    // F14: same rules as harness/src/commands/export-path.ts (kept inline: the server consumes the built barrel).
    const root = path.resolve(this.workspaceRoot);
    const win = process.platform === "win32";
    const fold = (p: string): string => (win ? p.toLowerCase() : p);
    const within = (base: string, p: string): boolean => {
      const r = path.relative(fold(base), fold(p));
      return r === "" || (!r.startsWith("..") && !path.isAbsolute(r));
    };
    const overwrite = /(^|\s)(--force|--overwrite|-f)(?=\s|$)/.test(file ?? "");
    const given = (file ?? "").replace(/(^|\s)(--force|--overwrite|-f)(?=\s|$)/g, " ").trim();
    const name = given !== "" ? given : "session-" + this.sessionId + ".md";
    if (/[\0\r\n]/.test(name)) throw badRequest("/export: invalid file name.");
    if (win) {
      if (/^[a-zA-Z]:(?![\\/])/.test(name) || /^[\\/]/.test(name)) throw badRequest("/export: drive-relative, UNC and device paths are not allowed.");
      if (name.replace(/^[a-zA-Z]:/, "").includes(":") || /[<>"|?*]/.test(name)) throw badRequest("/export: the file name has characters that are not allowed.");
    }
    let target = path.resolve(root, name);
    if (path.extname(target).toLowerCase() !== ".md") target += ".md";
    if (!within(root, target) || fold(target) === fold(root)) throw badRequest("/export writes inside the workspace only: " + root);
    let realRoot = root;
    try { realRoot = fs.realpathSync.native(root); } catch { /* keep lexical */ }
    let probe = target;
    const tail: string[] = [];
    let realTarget: string | null = null;
    for (;;) {
      try { realTarget = path.join(fs.realpathSync.native(probe), ...tail.reverse()); break; } catch { /* go up */ }
      const up = path.dirname(probe);
      if (up === probe) break;
      tail.push(path.basename(probe));
      probe = up;
    }
    if (realTarget === null || !within(realRoot, realTarget)) throw badRequest("/export: " + target + " leads outside the workspace (symlink or junction); refused.");
    const blocked = path.relative(realRoot, realTarget).split(/[\\/]/).slice(0, -1).map((s) => s.toLowerCase()).find((s) => [".git", ".harness", "node_modules", ".openclaw-harness-state"].includes(s));
    if (blocked !== undefined) throw badRequest("/export does not write inside " + blocked + ".");
    let existing: fs.Stats | null = null;
    try { existing = fs.lstatSync(target); } catch { /* new file */ }
    if (existing !== null) {
      if (existing.isSymbolicLink() || !existing.isFile()) throw badRequest("/export: " + target + " is not a regular file; refused.");
      if (!overwrite) throw badRequest("/export: " + target + " already exists. Add --force to overwrite it.");
    }
    const history: CanonicalMessage[] = [];
    for (const message of this.deps.store.listMessagesAfter(this.sessionId, 0)) {
      const parsed = MessageSchema.safeParse({ id: message.id, role: message.role, blocks: parseBlocks(message.blocks_json) });
      if (parsed.success) history.push(parsed.data);
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const fd = fs.openSync(target, overwrite ? "w" : "wx");
    try {
      fs.writeSync(fd, formatTranscript(history, this.row().title ?? "Session " + this.sessionId));
    } finally {
      fs.closeSync(fd);
    }
    return "Exported " + history.length + " messages to " + target;
  }

  /** `/add-dir <path>`: the file tools may use this folder without asking, for this session only. */
  private addFolder(dir: string): string {
    // F14: same rules as harness/src/commands/export-path.ts validateAddDir (inline: the server consumes the built barrel).
    const given = dir.trim().replace(/^["']|["']$/g, "");
    const win = process.platform === "win32";
    const fold = (p: string): string => (win ? p.toLowerCase() : p);
    const within = (base: string, p: string): boolean => {
      const r = path.relative(fold(base), fold(p));
      return r === "" || (!r.startsWith("..") && !path.isAbsolute(r));
    };
    if (given === "" || given.includes("\0")) return "Usage: /add-dir <path>";
    if (win && /^[\\/]{2}/.test(given)) return "Refused: network (UNC) and device paths cannot be added.";
    const lexical = path.resolve(this.workspaceRoot, given);
    let abs: string;
    try {
      if (!fs.statSync(lexical).isDirectory()) return "Not a folder: " + lexical;
      abs = fs.realpathSync.native(lexical).replace(/^\\\\\?\\(?=[a-zA-Z]:)/, "");
    } catch {
      return "Not a folder: " + lexical;
    }
    if (win && /^[\\/]{2}/.test(abs)) return "Refused: network (UNC) paths cannot be added: " + abs;
    if (fold(path.parse(abs).root) === fold(abs)) return "Refused: " + abs + " is a drive/filesystem root. Add a project folder instead.";
    let home = os.homedir();
    try { home = fs.realpathSync.native(home); } catch { /* keep lexical */ }
    if (within(abs, home)) return "Refused: " + abs + " is your home folder (or contains it). Add a project folder instead.";
    const protectedNames = [".ssh", ".aws", ".gnupg", ".harness", ".openclaw-harness-state"];
    const hit = abs.split(/[\\/]/).map((s) => s.toLowerCase()).find((s) => protectedNames.includes(s));
    if (hit !== undefined) return "Refused: " + abs + " is inside a protected folder (" + hit + ").";
    for (const p of [".ssh", ".aws", ".gnupg", ".azure", ".kube", ".docker", ".harness", ".openclaw-harness-state"]) {
      const guarded = path.join(home, p);
      if (within(guarded, abs) || within(abs, guarded)) return "Refused: " + abs + " is or contains a protected location (" + guarded + ").";
    }
    const sysRoot = process.env["SystemRoot"];
    if (win && sysRoot !== undefined && sysRoot !== "" && within(sysRoot, abs)) return "Refused: " + abs + " is a system folder.";
    if (this.permissions.roots.some((r) => path.resolve(r) === abs)) return "Already available: " + abs;
    this.permissions.addRoot(abs);
    return "Added " + abs + ". The file tools can use it without asking, for this session.";
  }

  private switchOutputStyle(id: string | undefined): string {
    const home = this.home();
    const styles = listOutputStyles(home);
    const file = path.join(home, ".harness", "settings.json");
    let doc: Record<string, unknown> = {};
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf-8"));
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) doc = parsed as Record<string, unknown>;
    } catch { /* no settings yet */ }
    const current = typeof doc.outputStyle === "string" ? doc.outputStyle : "default";
    if (id === undefined) {
      return ["Output styles (current: " + current + "); switch with /output-style <id>:", ...styles.map((s) => "- " + s.id + (s.id === current ? " (current)" : "") + ": " + s.description)].join("\n");
    }
    if (!styles.some((s) => s.id === id)) return "Unknown style \"" + id + "\". Available: " + styles.map((s) => s.id).join(", ");
    doc.outputStyle = id;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(doc, null, 2), "utf-8");
    this.loopStale = true;
    return "Output style set to " + id + ". It applies from your next message.";
  }

  private tasksText(): string {
    const shells = listBackgroundShells();
    const jobs = listBackground(this.home());
    const lines: string[] = [];
    for (const s of shells) {
      lines.push("- " + s.id + "  " + (s.running ? "running" : "exited " + String(s.exitCode)) + "  pid " + s.pid + "  " + s.command);
    }
    for (const j of jobs) {
      lines.push("- " + j.id + "  " + (j.running ? "running" : "finished") + "  pid " + j.pid + "  " + j.task);
    }
    const queued = this.queued.length;
    if (queued > 0) lines.push("Queued in this session: " + queued);
    return lines.length === 0 ? "No background commands or jobs." : ["Background commands and jobs:", ...lines].join("\n");
  }

  private async doctor(): Promise<string> {
    const lines: string[] = [];
    const actual = this.actualModel();
    lines.push("Model: " + actual.providerId + "/" + (actual.modelId ?? "(default)") + (this.providerId === ROUTER_PROVIDER ? " (Universal Router)" : ""));
    try {
      await this.resolveProvider();
      lines.push("Provider: reachable config, key found");
    } catch (e) {
      lines.push("Provider: " + (e as Error).message.split("\n")[0]);
    }
    lines.push("Workspace: " + this.workspaceRoot);
    const servers = this.deps.mcp.list();
    const broken = servers.filter((s) => s.status !== "connected");
    lines.push("MCP: " + servers.length + " server(s)" + (broken.length > 0 ? ", not connected: " + broken.map((s) => s.name + " [" + s.status + "]").join(", ") : ""));
    lines.push("Skills: " + this.skillBodies.size + ", subagents: " + this.agents.defs.length);
    try {
      await import("playwright");
      lines.push("Browser: Playwright available");
    } catch {
      lines.push("Browser: Playwright not installed (npm install && npx playwright install chromium)");
    }
    const context = this.contextUsage();
    if (context !== null) lines.push("Context: " + context.used.toLocaleString("en-US") + " / " + context.window.toLocaleString("en-US") + " tokens");
    return lines.join("\n");
  }

  private loadHistory(): CanonicalMessage[] {
    const row = this.row();
    const after = row.history_compacted_up_to > 0 ? row.history_compacted_up_to - 1 : 0;
    const out: CanonicalMessage[] = [];
    for (const message of this.deps.store.listMessagesAfter(this.sessionId, after)) {
      const parsed = MessageSchema.safeParse({
        id: message.id,
        role: message.role,
        blocks: parseBlocks(message.blocks_json),
      });
      if (parsed.success) out.push(parsed.data);
    }
    return orderCompactedHistory(out);
  }

  /** `/loop`: repeats a prompt in this session. A tick during a running turn is skipped, not queued. */
  private setRepeat(request: { intervalMs: number; prompt: string } | null | undefined): string {
    if (request === undefined) return this.repeatPrompt !== null ? "Repeating: " + this.repeatPrompt : "No loop running.";
    this.stopRepeat();
    if (request === null) return "Loop stopped.";
    this.repeatPrompt = request.prompt;
    this.repeatTimer = setInterval(() => {
      if (this.isBusy || this.disposed || this.repeatPrompt === null) return;
      try {
        this.startTurn(this.repeatPrompt);
      } catch (e) {
        this.deps.log?.("warn", "/loop turn failed to start: " + (e as Error).message);
      }
    }, request.intervalMs);
    this.repeatTimer.unref();
    return "Repeating every " + Math.round(request.intervalMs / 60_000) + " min while this session stays open. Stop with /loop stop.";
  }

  private stopRepeat(): void {
    if (this.repeatTimer !== null) clearInterval(this.repeatTimer);
    this.repeatTimer = null;
    this.repeatPrompt = null;
  }

  /** The real provider and model behind this session, which differ when it runs on the router. */
  /** Who answered the last model call, as the router reported it. */
  private lastAnsweredBy: { appId: string; modelId: string | null; transport: string } | null = null;

  private actualModel(): { providerId: string; modelId: string | null } {
    if (this.providerId === ROUTER_PROVIDER && this.lastAnsweredBy !== null) return { providerId: this.lastAnsweredBy.appId, modelId: this.lastAnsweredBy.modelId };
    if (this.providerId === ROUTER_PROVIDER) {
      const key = this.deps.router?.lastKey ?? null;
      if (key !== null) return { providerId: "cli:" + key.split("/")[0], modelId: key.split("/").slice(1).join("/") };
    }
    return { providerId: this.providerId, modelId: this.modelId };
  }

  /** The model with the context size the user chose for this project; a model never gets more than it is known to hold. */
  private async resolveProvider(providerId: string = this.providerId, wantedModel: string | null = this.modelId): Promise<ResolvedModel> {
    const found = await this.findModel(providerId, wantedModel);
    const chosen = this.projectContext();
    if (chosen === null || (providerId !== ROUTER_PROVIDER && found.model.contextWindow > 0 && found.model.contextWindow <= chosen)) return found;
    return { ...found, model: { ...found.model, contextWindow: chosen } };
  }

  private projectContext(): number | null {
    return projectContext(this.deps.userHome ?? os.homedir(), this.workspaceRoot);
  }

  private async findModel(providerId: string, wantedModel: string | null): Promise<ResolvedModel> {
    if (providerId === ROUTER_PROVIDER) {
      const router = this.deps.modelRouter;
      if (router === undefined) throw badRequest("The router isn't available in this server.");
      return { adapter: new RouterAdapter(router, this.workspaceRoot, (p, m) => this.resolveProvider(p, m) as never, (h) => { try { this.deps.store.saveHandoff({ ...h, sessionId: this.sessionId }); } catch { /* the record is a convenience */ } }, () => this.activeLive ?? undefined, appOfModelId(wantedModel)), model: RouterAdapter.model(appOfModelId(wantedModel) !== null ? wantedModel! : undefined), auth: this.deps.vault.authContext() };
    }
    const baseAuth = this.deps.vault.authContext();
    const custom = this.deps.customProviders?.[providerId];
    if (custom !== undefined) {
      const adapter = new OpenAICompatAdapter({ profile: custom });
      const model = await this.modelForCustom(custom, adapter, baseAuth, wantedModel);
      return {
        adapter,
        model,
        auth: { ...baseAuth, baseUrlOverride: custom.baseUrl, extraHeaders: custom.extraHeaders ?? {} },
      };
    }

    const adapter = this.deps.registry.get(providerId as never);
    if (adapter === undefined) {
      throw badRequest(`Unknown provider: ${providerId}`);
    }
    const catalog = this.deps.catalog ?? loadStaticCatalog();
    const wanted = wantedModel;
    const known = catalogForProvider(adapter.id, catalog);
    const fromCatalog = wanted !== null ? known.find((m) => m.id === wanted) : known[0];
    if (fromCatalog !== undefined) return { adapter, model: fromCatalog, auth: baseAuth };

    // The picker offers the provider's live list, which is far larger than the
    // bundled catalog. The chosen model must run as chosen: falling back to a
    // catalog entry would bill a different model than the user selected.
    let live: ModelInfo[] = [];
    try {
      live = await adapter.listModels(baseAuth);
    } catch {
      live = [];
    }
    const fromLive = wanted !== null ? live.find((m) => m.id === wanted) : live[0];
    if (fromLive !== undefined) return { adapter, model: fromLive, auth: baseAuth };
    if (wanted === null) throw badRequest(`No models configured for provider ${adapter.id}`);
    return {
      adapter,
      model: {
        provider: adapter.id,
        id: wanted,
        contextWindow: this.projectContext() ?? 128_000,
        maxOutputTokens: 0,
        supportsVision: false,
        supportsTools: true,
        supportsThinking: false,
        source: "config",
      },
      auth: baseAuth,
    };
  }

  /**
   * A subagent's own model request: `provider/model` (ids may contain slashes) or a bare model id.
   * Null means "no such model", so the child reports it instead of quietly billing another model.
   */
  private async resolveSubagentModelFor(spec: string): Promise<{ provider: ProviderAdapter; auth: ProviderAuthContext; model: ModelInfo } | null> {
    const wanted = spec.trim();
    if (wanted === "") return null;
    const head = wanted.includes("/") ? wanted.slice(0, wanted.indexOf("/")) : "";
    const body = head === "" ? wanted : wanted.slice(head.length + 1);
    const isProvider =
      head !== "" &&
      (head === ROUTER_PROVIDER || this.deps.registry.get(head as never) !== undefined || this.deps.customProviders?.[head] !== undefined);
    const shape = (r: ResolvedModel) => ({ provider: r.adapter, auth: r.auth, model: r.model });
    if (isProvider && body !== "") {
      try {
        return shape(await this.resolveProvider(head, body));
      } catch {
        return null;
      }
    }
    const catalog = this.deps.catalog ?? loadStaticCatalog();
    const listed = catalog.find((m) => m.id === wanted);
    if (listed !== undefined) {
      try {
        return shape(await this.resolveProvider(listed.provider, listed.id));
      } catch {
        return null;
      }
    }
    // A live model list id (the picker is larger than the bundled catalog): try the session's own provider.
    if (wanted !== this.modelId) {
      try {
        return shape(await this.resolveProvider(this.providerId, wanted));
      } catch {
        return null;
      }
    }
    return null;
  }

  private async modelForCustom(
    profile: CustomProviderProfile,
    adapter: ProviderAdapter,
    auth: { getSecret(keyId: string): Promise<string | null> },
    wanted: string | null = this.modelId,
  ): Promise<ModelInfo> {
    // `<profile>/*` is the picker's "no models imported yet" row, not a real id.
    const placeholder = wanted === null || wanted.endsWith("/*");
    let live: ModelInfo[] = [];
    try {
      live = await adapter.listModels(auth);
    } catch {
      live = [];
    }
    const real = live.filter((m) => !m.id.endsWith("/*"));
    const match = placeholder ? real[0] : real.find((m) => m.id === wanted);
    if (placeholder && match === undefined) {
      throw badRequest(
        `No models available from ${profile.displayName ?? profile.name}. Add its API key in Settings → Providers, then pick a model.`,
      );
    }
    const parsed = ModelInfoSchema.safeParse({
      provider: "openai-compat",
      id: match?.id ?? wanted,
      displayName: match?.displayName ?? profile.displayName ?? profile.name,
      contextWindow: match !== undefined && match.contextWindow > 0 ? match.contextWindow : profile.contextWindow ?? this.projectContext() ?? 128_000,
      maxOutputTokens: match !== undefined && match.maxOutputTokens > 0 ? match.maxOutputTokens : profile.maxOutputTokens ?? 0,
      supportsVision: match?.supportsVision ?? profile.supportsVision ?? false,
      supportsTools: match?.supportsTools ?? profile.supportsTools ?? true,
      supportsThinking: match?.supportsThinking ?? profile.supportsThinking ?? false,
      source: "config",
    });
    if (!parsed.success) throw badRequest(`Invalid custom profile: ${profile.name}`);
    return parsed.data;
  }

  private async switchModel(target?: string): Promise<string> {
    if (target === undefined || target.trim() === "") {
      return `Current model: ${this.providerId}/${this.modelId ?? "(default)"}`;
    }
    const [provider, modelId] = target.includes("/") ? target.split("/", 2) : [this.providerId, target];
    const resolvedProvider = (provider ?? this.providerId).trim();
    const resolvedModel = (modelId ?? "").trim();
    if (resolvedProvider.length === 0) return "Usage: /model <provider>/<model-id>";
    this.setProviderAndModel(resolvedProvider, resolvedModel.length > 0 ? resolvedModel : null);
    return `Model set to ${resolvedProvider}/${resolvedModel || "(default)"}`;
  }

  private recordUsage(usage: TurnUsage): void {
    if (usage.inputTokens === 0 && usage.outputTokens === 0) return;
    try {
      this.deps.store.recordUsage(this.sessionId, {
        provider_id: this.providerId,
        ...(this.modelId !== null ? { model_id: this.modelId } : {}),
        input_tokens: usage.inputTokens,
        output_tokens: usage.outputTokens,
      });
    } catch { /* usage accounting must not break a turn */ }
  }

  costOf(inputTokens: number, outputTokens: number): number | null {
    const catalog = this.deps.catalog ?? [];
    // On the router the price is the model that actually ran.
    const actual = this.actualModel();
    const model = catalog.find((m) => m.id === actual.modelId && m.provider === actual.providerId);
    if (model?.inputCostPerMTok === undefined || model.outputCostPerMTok === undefined) return null;
    return (inputTokens / 1_000_000) * model.inputCostPerMTok
      + (outputTokens / 1_000_000) * model.outputCostPerMTok;
  }

  private forward(event: HarnessRuntimeEvent): void {
    if (event.type === "usage.call") {
      // One row per model call, keyed by its id, naming who really answered.
      try {
        this.deps.store.recordUsageCall(this.sessionId, {
          call_id: event.callId,
          app_id: event.answeredBy.appId,
          model_id: event.answeredBy.modelId,
          transport: event.answeredBy.transport,
          input_tokens: event.inputTokens,
          output_tokens: event.outputTokens,
          source: event.source,
          ...(event.includesAgentOverhead || event.answeredBy.modelSource === "requested"
            ? { note: [event.includesAgentOverhead ? "includes this agent's own hidden prompt, not just your message" : "", event.answeredBy.modelSource === "requested" ? "model as requested; the agent doesn't report which model answered" : ""].filter((s) => s !== "").join("; ") }
            : {}),
        });
      } catch { /* usage accounting must not break a turn */ }
    }
    if (event.type === "model.answered") this.lastAnsweredBy = event.answeredBy;
    if (event.type === "context.budget") {
      this.lastContextTokens = event.estimatedTokens;
      this.lastContextWindow = event.contextWindow;
    }
    let frames;
    try {
      frames = this.translator.translate(event);
    } catch (e) {
      this.deps.log?.("error", `event translation failed: ${(e as Error).message}`);
      return;
    }
    for (const frame of frames) {
      this.publish(frame.event, frame.data);
    }
  }

  private publish(event: string, data: unknown): void {
    try {
      this.deps.hub.publish(this.sessionId, event, data);
    } catch (e) {
      this.deps.log?.("error", `failed to publish ${event}: ${(e as Error).message}`);
    }
  }

  async destroy(): Promise<void> {
    this.disposed = true;
    this.stopRepeat();
    try {
      await this.hooksRunner.fire("SessionEnd", {});
    } catch { /* a broken hook never blocks shutdown */ }
    if (this.loop !== null) {
      this.loop.abort();
      try {
        await this.loop.cancelProcesses();
      } catch { /* best-effort process cleanup */ }
      this.loop = null;
    }
    await this.lsp.shutdown();
    this.activeTurn = null;
  }
}

function parseBlocks(json: string): CanonicalMessage["blocks"] {
  try {
    const parsed: unknown = JSON.parse(json);
    return Array.isArray(parsed) ? (parsed as CanonicalMessage["blocks"]) : [];
  } catch {
    return [];
  }
}

function toAnswers(
  answers: Record<string, string | string[]> | undefined,
): { selections: string[]; freeText?: string } | null {
  if (answers === undefined) return null;
  const selections: string[] = [];
  let freeText: string | undefined;
  for (const value of Object.values(answers)) {
    if (Array.isArray(value)) selections.push(...value);
    else if (typeof value === "string") {
      if (selections.length === 0) selections.push(value);
      else freeText = freeText === undefined ? value : freeText + "\n" + value;
    }
  }
  return { selections, ...(freeText !== undefined ? { freeText } : {}) };
}

export class RuntimeManager {
  private readonly deps: RuntimeDeps;
  private readonly runtimes = new Map<string, SessionRuntime>();

  constructor(deps: RuntimeDeps) {
    this.deps = deps;
  }

  get store(): SessionStore {
    return this.deps.store;
  }

  get depsView(): RuntimeDeps {
    return this.deps;
  }

  create(input: CreateSessionInput): SessionRow {
    const workspace = path.resolve(input.workspacePath ?? this.deps.workspaceRoot);
    // A session created without a chosen model goes to the Universal Router: it
    // runs on whatever is actually set up, instead of a provider with no key.
    const defaultProvider = this.deps.modelRouter !== undefined ? ROUTER_PROVIDER : "anthropic";
    const row = this.deps.store.createSession({
      id: sessionId(),
      workspace,
      title: input.title ?? "New session",
      mode: input.mode ?? this.deps.defaultMode ?? "default",
      provider_id: input.providerId ?? defaultProvider,
      ...(input.modelId !== undefined && input.modelId !== null ? { model_id: input.modelId } : {}),
      agent_name: input.agentName ?? null,
    });
    this.runtimes.set(row.id, new SessionRuntime(this.deps, row));
    return row;
  }

  /** Loads a persisted session into a runtime on first use. */
  require(id: string): SessionRuntime {
    const existing = this.runtimes.get(id);
    if (existing !== undefined) return existing;
    const row = this.deps.store.getSession(id);
    if (row === undefined) throw notFound(`Unknown session: ${id}`);
    // A crash leaves tool calls marked running; reconcile before reuse.
    this.deps.store.reconcileRunning(id);
    const runtime = new SessionRuntime(this.deps, row);
    this.runtimes.set(id, runtime);
    return runtime;
  }

  peek(id: string): SessionRuntime | undefined {
    return this.runtimes.get(id);
  }

  /**
   * Fires a lifecycle hook on every loaded session (for example ConfigChange
   * after a settings write). Sessions opened later read the new config anyway.
   */
  async fireHook(
    event: HookEventName,
    payload: Omit<HookPayload, "event" | "sessionId" | "cwd" | "timestamp">,
  ): Promise<void> {
    await Promise.all(
      [...this.runtimes.values()].map((runtime) =>
        runtime.fireHook(event, payload).catch(() => undefined),
      ),
    );
  }

  /** Resolves whichever runtime owns a pending approval/question id. */
  findByApprovalId(requestId: string): SessionRuntime | null {
    for (const runtime of this.runtimes.values()) {
      const detail = runtime.full();
      const approvals = detail.pendingApprovals as Array<{ requestId: string }>;
      const questions = detail.pendingQuestions as Array<{ questionId: string }>;
      const plans = detail.pendingPlans as Array<{ requestId: string }>;
      if (approvals.some((r) => r.requestId === requestId)) return runtime;
      if (questions.some((q) => q.questionId === requestId)) return runtime;
      if (plans.some((p) => p.requestId === requestId)) return runtime;
    }
    return null;
  }

  list(workspace?: string): Array<Record<string, unknown>> {
    // A worktree session belongs with the project it branched from.
    const worktrees = workspace !== undefined ? path.join(path.resolve(workspace), ".worktrees") + path.sep : null;
    const rows = worktrees !== null
      ? this.deps.store.listSessions().filter((row) => path.resolve(row.workspace) === path.resolve(workspace as string) || row.workspace.startsWith(worktrees))
      : this.deps.store.listSessions();
    return rows.map((row) => {
      const usage = this.deps.store.sumUsage(row.id);
      const runtime = this.runtimes.get(row.id);
      return {
        id: row.id,
        title: row.title ?? null,
        mode: row.mode ?? "default",
        providerId: row.provider_id ?? null,
        modelId: row.model_id ?? null,
        updatedAt: row.updated_at,
        tokensIn: usage.input_tokens,
        tokensOut: usage.output_tokens,
        costUsd: this.costFor(row, usage.input_tokens, usage.output_tokens, runtime),
      };
    });
  }

  private costFor(
    row: SessionRow,
    inputTokens: number,
    outputTokens: number,
    _runtime: SessionRuntime | undefined,
  ): number | null {
    const catalog = this.deps.catalog ?? [];
    const model = catalog.find((m) => m.provider === row.provider_id && m.id === row.model_id);
    if (model?.inputCostPerMTok === undefined || model.outputCostPerMTok === undefined) return null;
    return (inputTokens / 1_000_000) * model.inputCostPerMTok
      + (outputTokens / 1_000_000) * model.outputCostPerMTok;
  }

  busySessions(): string[] {
    return [...this.runtimes.values()].filter((r) => r.isBusy).map((r) => r.sessionId);
  }

  /** Throws 409 when any live session is mid-turn (workspace switch guard). */
  assertIdle(): void {
    const busy = this.busySessions();
    if (busy.length > 0) {
      throw conflict(
        "workspace.busy",
        `Cannot switch workspace while ${busy.length} session(s) are running`,
        { sessions: busy },
      );
    }
  }

  /** New sessions and the workspace controller follow this root from now on. */
  setWorkspaceRoot(dir: string): void {
    this.deps.workspaceRoot = path.resolve(dir);
  }

  setDefaultMode(mode: PermissionMode): void {
    this.deps.defaultMode = mode;
  }

  applyWorkspaceTrust(): void {
    for (const runtime of this.runtimes.values()) runtime.applyWorkspaceTrust();
  }

  /** Custom OpenAI-compatible profiles (settings `customProviders`). */
  setCustomProviders(profiles: Record<string, CustomProviderProfile>): void {
    this.deps.customProviders = profiles;
    for (const runtime of this.runtimes.values()) runtime.invalidateLoop();
  }

  /** Forks a session at a message boundary (spec 11). */
  fork(id: string, fromMessageId: string): SessionRow {
    const source = this.deps.store.getSession(id);
    if (source === undefined) throw notFound(`Unknown session: ${id}`);
    const messages = this.deps.store.listMessages(id);
    const cut = messages.findIndex((m) => m.id === fromMessageId);
    if (cut < 0) throw notFound(`Unknown message: ${fromMessageId}`);

    const row = this.deps.store.createSession({
      id: sessionId(),
      workspace: source.workspace,
      title: (source.title ?? "Session") + " (fork)",
      mode: source.mode ?? "default",
      provider_id: source.provider_id,
      model_id: source.model_id,
      agent_name: source.agent_name ?? null,
    });
    for (const [index, message] of messages.slice(0, cut + 1).entries()) {
      // Message ids are globally unique in SQLite; forks get fresh ids.
      this.deps.store.appendMessage(
        row.id,
        `fork-${row.id}-${index}`,
        message.role as CanonicalMessage["role"],
        message.blocks_json,
      );
    }
    this.runtimes.set(row.id, new SessionRuntime(this.deps, row));
    return row;
  }

  async delete(id: string): Promise<boolean> {
    const runtime = this.runtimes.get(id);
    const workspace = runtime?.workspaceRoot ?? this.deps.store.getSession(id)?.workspace;
    if (runtime !== undefined) {
      await runtime.destroy();
      this.runtimes.delete(id);
    }
    this.deps.hub.closeSession(id);
    const removed = this.deps.store.deleteSession(id);
    if (workspace !== undefined) removeUploads(workspace, id);
    try {
      const blobs = path.join(this.deps.store.dbPath === ":memory:" ? os.tmpdir() : path.dirname(this.deps.store.dbPath), "checkpoints", id);
      if (fs.existsSync(blobs)) fs.rmSync(blobs, { recursive: true, force: true });
    } catch { /* blob cleanup is best-effort */ }
    return removed;
  }

  async shutdown(): Promise<void> {
    for (const runtime of [...this.runtimes.values()]) {
      await runtime.destroy();
    }
    this.runtimes.clear();
  }
}

/** Provider catalogue view for `GET /api/providers` (shared/default catalog). */
export function providerCatalog(deps: RuntimeDeps): ModelInfo[] {
  return deps.catalog ?? loadStaticCatalog();
}
