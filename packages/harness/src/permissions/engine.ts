/**
 * Permission engine (spec 3): evaluation-order pipeline
 *   deny rules > ask rules > allow rules > workspace path guard > mode default
 * Mutating calls whose outcome is "ask" SUSPEND on a promise ("permission
 * promise") until an external resolver answers allow_once/allow_session/
 * allow_project/deny; allow_session/allow_project add persistent rules so the
 * same call auto-approves afterwards. Deny carries user feedback back to the
 * model in the tool_result.
 */
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import {
  PATH_TOOLS,
  parseRule,
  ruleMatchesSpecifier,
  ruleMatchesTool,
  splitShellCommand,
  type Effect,
  type ParsedRule,
  type Rule,
  type RuleMatchInput,
} from "./rules.js";
import { categoryOf, isPlanSafeBash, modeDefaultEffect, isDestructiveCommand, type PermissionMode } from "./modes.js";
import { PathGuard } from "./path-guard.js";

export const Decision = z.enum(["allow_once", "allow_session", "allow_project", "deny"]);
export type Decision = z.infer<typeof Decision>;

export interface PermissionRequest {
  requestId: string;
  sessionId: string;
  toolCallId: string;
  toolName: string;
  input: unknown;
  diffPreview?: string;
  reason: string;
  suggestedRule: string;
}

export interface PermissionResolution {
  requestId: string;
  decision: Decision;
  /** replaces the call input before re-evaluation */
  updatedInput?: unknown;
  /** returned to the model alongside a deny */
  feedback?: string;
}

export type PermissionOutcome =
  | { type: "allow" }
  | { type: "deny"; reason: string }
  | { type: "ask"; request: PermissionRequest };

export interface PermissionCall {
  toolCallId: string;
  toolName: string;
  isReadOnly: boolean;
  input: unknown;
  /** optional diff text surfaced in the request (write/edit callers render it) */
  diffPreview?: string;
}

interface PendingAsk {
  request: PermissionRequest;
  resolve: (result: { allowed: boolean; feedback?: string; updatedInput?: unknown; requestId?: string }) => void;
}

/** Path-derived projection for one call's input (spec 3 grammar shapes). */
export function projectionOf(toolName: string, input: unknown): RuleMatchInput {
  const i = (input ?? {}) as Record<string, unknown>;
  if (toolName === "Bash") return { toolName, command: typeof i.command === "string" ? i.command : undefined };
  if (toolName.startsWith("WebFetch") || toolName.startsWith("WebSearch") || toolName.startsWith("WebCrawl")) {
    let host: string | undefined;
    try {
      host = typeof i.url === "string" ? new URL(i.url).hostname : undefined;
    } catch { host = undefined; }
    return { toolName, domain: host };
  }
  if (PATH_TOOLS.has(toolName) || toolName.startsWith("mcp__")) {
    const raw = i.file_path ?? i.path ?? i.notebook_path ?? i.pattern;
    return { toolName, targetPath: typeof raw === "string" ? raw : undefined };
  }
  return { toolName };
}

/** Programs that run arbitrary code or reach out: a prefix rule for them would approve far more than the one call. */
const LAUNCHER_COMMANDS = new Set([
  "python", "python3", "py", "node", "deno", "bun", "perl", "ruby", "php",
  "powershell", "pwsh", "cmd", "bash", "sh", "zsh", "wsl", "eval", "env", "xargs", "sudo",
  "npm", "npx", "pnpm", "yarn", "curl", "wget", "ssh", "scp", "docker",
]);

/** True when a command's first word starts something that can run anything (or `git config`). */
function isLauncherCommand(cmd: string): boolean {
  const words = cmd.trim().split(/\s+/);
  const first = (words[0] ?? "").split(/[\\/]/).pop()?.toLowerCase().replace(/\.(exe|cmd|bat|ps1)$/, "") ?? "";
  if (LAUNCHER_COMMANDS.has(first)) return true;
  return first === "git" && (words[1] ?? "").toLowerCase() === "config";
}

/** Expected-mtime target path inference for the suggested rule builder. */
function suggestedRuleFor(call: PermissionCall, workspaceRoot: string): string {
  const p = projectionOf(call.toolName, call.input);
  if (call.toolName === "Bash") {
    const cmd = (p.command ?? "").trim();
    // Launchers, chains and substitutions: suggest only this exact command, never a prefix.
    const parsed = splitShellCommand(cmd);
    if (cmd.length > 0 && (isLauncherCommand(cmd) || parsed.unsafe || parsed.segments.length > 1)) {
      return "Bash(" + cmd + ")";
    }
    const words = cmd.split(/\s+/).slice(0, 2).join(" ");
    return "Bash(" + (words.length > 0 ? words : "*") + ":*)";
  }
  if ((p.domain ?? null) !== null && p.targetPath === undefined) {
    return call.toolName + "(domain:" + (p.domain ?? "*") + ")";
  }
  const target = p.targetPath;
  if (target) {
    const abs = path.resolve(workspaceRoot, target);
    const rel = path.relative(workspaceRoot, abs).split("\\").join("/");
    if (!rel.startsWith("../")) {
      const dir = path.posix.dirname(rel) === "." ? "" : path.posix.dirname(rel) + "/";
      const g = dir.length > 0 ? dir + "**" : "**/" + path.posix.basename(rel);
      return call.toolName + "(" + g + ")";
    }
    return call.toolName + "(" + abs.split("\\").join("/") + ")";
  }
  return call.toolName;
}

/** Default deny targets (spec 3): env files, key material, the vault blob. */
export function builtinDenyRules(): Rule[] {
  const rules: Rule[] = [
    { toolPattern: "SensitiveFile(**/.env)", effect: "deny", source: "builtin" },
    { toolPattern: "SensitiveFile(**/.env.*)", effect: "deny", source: "builtin" },
    { toolPattern: "SensitiveFile(**/.env.example)", effect: "allow", source: "builtin" },
    { toolPattern: "KeyMaterial(**/*.pem)", effect: "deny", source: "builtin" },
    { toolPattern: "KeyMaterial(**/*.key)", effect: "deny", source: "builtin" },
    { toolPattern: "KeyMaterial(**/id_rsa)", effect: "deny", source: "builtin" },
    { toolPattern: "KeyMaterial(**/id_ed25519)", effect: "deny", source: "builtin" },
  ];
  // The vault blob lives outside the workspace typically; match by filename
  // AND by exact absolute path (both go through the same matcher).
  rules.push({ toolPattern: "**/vault.enc", effect: "deny", source: "builtin" });
  return rules;
}

/** Template env files that document variables and hold no secrets. */
const ENV_TEMPLATES = new Set([".env.example", ".env.sample", ".env.template"]);

/** True when the target resolves into a builtin-sensitive file (name-level: `.env` handling). */
function isSensitiveTarget(toolName: string, target: string | undefined): Effect | null {
  if (target === undefined || !PATH_TOOLS.has(toolName) && !toolName.startsWith("mcp__")) return null;
  return sensitivePathEffect(target);
}

/** Folders whose whole content is credentials or the harness's own state. */
const PROTECTED_SEGMENTS = ["/.aws/", "/.ssh/", "/.kube/", "/.openclaw-harness-state/", "/.harness/data/"];

/** The same name-level secret-file rules for any path (used by non-tool file access, e.g. the ACP client). "deny" = refuse. */
export function sensitivePathEffect(target: string): Effect | null {
  const norm = target.split("\\").join("/").toLowerCase();
  const base = path.posix.basename(norm);
  // Templates are allow-listed by name BEFORE the `.env.*` deny rule so
  // `.env.example` stays readable (it is documentation, not a credential).
  if (ENV_TEMPLATES.has(base)) return "allow";
  if (base === ".env") return "deny";
  if (base.startsWith(".env.")) return "deny";
  if (base === "vault.enc") return "deny";
  if (/\.(pem|key|p12|pfx|keystore)$/i.test(base)) return "deny";
  if (
    base === "id_rsa" ||
    base === "id_ed25519" ||
    base === "id_ecdsa" ||
    base === ".netrc" ||
    base === ".npmrc" ||
    base === ".pgpass" ||
    base === ".git-credentials" ||
    base === ".pypirc" ||
    base === ".gateway-token" ||
    base === "kubeconfig" ||
    base === "trusted-workspaces.json"
  ) {
    return "deny";
  }
  if (/\.(token|secret)$/.test(base)) return "deny";
  const dirs = "/" + norm.replace(/\/+$/, "") + "/";
  if (PROTECTED_SEGMENTS.some((seg) => dirs.includes(seg))) return "deny";
  if (base === "config.json" && dirs.includes("/.docker/")) return "deny";
  return null;
}

/**
 * Filenames that a shell command may reference but that must never be read or
 * exfiltrated silently (spec 15 §S6). Bash is text, so this is a token scan
 * rather than a real parse: it errs on the side of asking.
 */
const SHELL_SENSITIVE = [
  /(?:^|[^\w.-])\.env(?:\.[A-Za-z0-9_-]+)?(?=$|[^\w.-])/g,
  /[^\s"'|;&<>()]*\.(?:pem|key|p12|pfx|keystore)(?=$|[\s"'|;&<>()])/gi,
  /[^\s"'|;&<>()]*vault\.enc(?=$|[\s"'|;&<>()])/g,
  /(?:^|[^\w.-])id_(?:rsa|ed25519|ecdsa)(?=$|[^\w.-])/g,
  /[^\s"'|;&<>()]*\.(?:token|secret)(?=$|[\s"'|;&<>()])/gi,
  /[^\s"'|;&<>()]*(?:\.gateway-token|\.pypirc|\.netrc|\.npmrc|\.pgpass|\.git-credentials|kubeconfig|trusted-workspaces\.json)(?=$|[\s"'|;&<>()])/gi,
  /(?:^|[\s"'=:\\/])\.(?:aws|ssh|kube|openclaw-harness-state)(?=$|[\\/\s"'|;&<>()])/gi,
  /(?:^|[\s"'=:\\/])\.harness[\\/]+data(?=$|[\\/\s"'|;&<>()])/gi,
  /(?:^|[\s"'=:\\/])\.docker[\\/]+config\.json(?=$|[\s"'|;&<>()])/gi,
];

/** First protected file mentioned by a shell command, ignoring `.env.example`. */
export function sensitiveFileInCommand(command: string): string | null {
  const hits = new Set<string>();
  for (const re of SHELL_SENSITIVE) {
    re.lastIndex = 0;
    for (const match of command.matchAll(re)) hits.add(match[0].trim());
  }
  for (const hit of hits) {
    const base = hit.split(/[\\/]/).pop() ?? hit;
    if (base === ".env.example") continue;
    return hit;
  }
  return null;
}

export interface PermissionEngineOptions {
  workspaceRoot: string;
  mode: PermissionMode;
  sessionId: string;
  /** appends external "allow tools" (server overrides, e.g. --add-dir) */
  extraRoots?: string[];
  /** where allow_project rules persist (<workspace>/.harness/settings.local.json) */
  settingsLocalPath?: string;
  /** apply rules already in that file; off until the folder is trusted (default on) */
  loadPersistedRules?: boolean;
  /** wraps the "always allow" write, so the user's own edit keeps the folder trusted */
  wrapPersist?: (write: () => void) => void;
  rules?: Rule[];
  /** headless policy: ask → inline deny with rule guidance (CLI default) */
  headlessAutoDeny?: boolean;
}

export class PermissionEngine {
  mode: PermissionMode;
  readonly sessionId: string;
  private readonly guard: PathGuard;
  private readonly settingsLocalPath?: string;
  private readonly rules: ParsedRule[] = [];
  private readonly pending = new Map<string, PendingAsk>();
  /** allow_session approvals: toolPattern string set (already-anchored) */
  private readonly sessionAllows = new Set<string>();
  /** allow_once approvals: tool call ids, each good for exactly one evaluation */
  private readonly onceAllows = new Set<string>();
  private _ruleWarns: string[] = [];
  private persistedLoaded = false;
  private loadPersistedRules: boolean;
  private readonly wrapPersist?: (write: () => void) => void;
  /** request emitter (loop wires this; never throws upstream) */
  onRequest?: (request: PermissionRequest) => void;
  /** PermissionRequest hooks: may answer before the user is asked; null leaves it to the user */
  beforeAsk?: (request: PermissionRequest) => Promise<"allow" | "deny" | null>;
  /** fired for every resolution (logging/events; failures swallowed) */
  onResolve?: (res: PermissionResolution) => void;
  /** non-interactive policy: answer `ask` with an inline deny (CLI default) */
  headlessAutoDeny?: boolean;

  constructor(opts: PermissionEngineOptions) {
    this.mode = opts.mode;
    this.sessionId = opts.sessionId;
    this.guard = new PathGuard(opts.workspaceRoot, opts.extraRoots ?? []);
    this.settingsLocalPath = opts.settingsLocalPath;
    this.loadPersistedRules = opts.loadPersistedRules ?? true;
    this.wrapPersist = opts.wrapPersist;
    this.headlessAutoDeny = opts.headlessAutoDeny ?? false;
    for (const r of builtinDenyRules()) this.pushRule(r);
    for (const r of opts.rules ?? []) this.pushRule(r);
  }

  /** `/add-dir`: the file tools may use this folder too, for the rest of the session. */
  addRoot(dir: string): void {
    this.guard.addRoot(dir);
  }

  /** The folders the file tools use without asking: the workspace first, then added ones. */
  get roots(): readonly string[] {
    return this.guard.roots;
  }

  private pushRule(r: Rule): void {
    const parsed = parseRule(r);
    if (!parsed) {
      this._ruleWarns.push("ignored malformed permission rule: " + r.toolPattern);
      return;
    }
    // builtin SensitiveFile/KeyMaterial pseudo-tools map onto the named tool's
    // own projection; store an alias rule per real path tool instead.
    if (parsed.tool === "SensitiveFile" || parsed.tool === "KeyMaterial") {
      for (const real of PATH_TOOLS) {
        this.rules.push({ ...parsed, tool: real });
      }
      return;
    }
    this.rules.push(parsed);
  }

  /** Applies or drops the folder's own rules after its trust state changes. */
  setWorkspaceRules(trusted: boolean, rules: Rule[]): void {
    for (let i = this.rules.length - 1; i >= 0; i--) {
      const source = this.rules[i]?.rule.source;
      if (source === "project" || source === "local") this.rules.splice(i, 1);
    }
    this.loadPersistedRules = trusted;
    this.persistedLoaded = false;
    if (trusted) for (const rule of rules) this.pushRule(rule);
  }

  get warns(): string[] {
    return this._ruleWarns.slice();
  }

  addRules(rules: Rule[]): void {
    for (const r of rules) this.pushRule(r);
  }

  /** Switches the active mode (server PATCH /mode; applies to the next check). */
  setMode(mode: PermissionMode): void {
    this.mode = mode;
  }

  /** Rules added this session by allow_session (allow_once never adds one). */
  sessionRulePatterns(): string[] {
    return [...this.sessionAllows];
  }

  pendingRequests(): PermissionRequest[] {
    return [...this.pending.values()].map((p) => p.request);
  }

  private effectiveEffectFor(
    rl: ParsedRule,
    proj: RuleMatchInput,
    workspaceRoot: string,
  ): boolean {
    if (!ruleMatchesTool(rl, proj.toolName)) return false;
    // allow rules need every shell stage to match; deny and ask rules fire on any stage
    return ruleMatchesSpecifier(rl, proj, workspaceRoot, rl.rule.effect === "allow" ? "allow" : "deny");
  }

  private firstRuleMatch(call: PermissionCall, effects: Effect[]): ParsedRule | null {
    const workspaceRoot = this.guard.roots[0] ?? process.cwd();
    const proj = projectionOf(call.toolName, call.input);
    for (const effect of effects) {
      for (const rule of this.rules) {
        if (rule.rule.effect !== effect) continue;
        if (this.effectiveEffectFor(rule, proj, workspaceRoot)) return rule;
      }
    }
    return null;
  }

  /**
   * Sync classification. `ask` is reported with a full request; callers then
   * call `check()` (the suspending variant) or treat ask per their policy
   * (headless CLI: deny).
   */
  evaluate(call: PermissionCall): PermissionOutcome {
    const workspaceRoot = this.guard.roots[0] ?? process.cwd();

    // 0. lazily load persisted allow/deny rules exactly once
    if (!this.persistedLoaded) {
      this.persistedLoaded = true;
      if (this.settingsLocalPath !== undefined && this.loadPersistedRules) {
        for (const r of this.loadPersisted()) this.pushRule(r);
      }
    }

    // 1. session approvals (allow_session only). They are applied further down, after the
    // protected-file checks and deny rules, so an earlier approval never skips those.
    const proj0 = projectionOf(call.toolName, call.input);
    let sessionAllowed = false;
    for (const pattern of this.sessionAllows) {
      const pr = parseRule({ toolPattern: pattern, effect: "allow", source: "session" });
      if (pr && this.effectiveEffectFor(pr, proj0, workspaceRoot)) { sessionAllowed = true; break; }
    }

    // 1. builtin sensitive targets — decidedly first
    const sensitive = isSensitiveTarget(call.toolName, proj0.targetPath);
    if (sensitive === "deny") {
      return { type: "deny", reason: "Blocked built-in sensitive file rule (" + (proj0.targetPath ?? "") + ")" };
    }
    if (sensitive === "allow") {
      // Templates (`.env.example`, …) carry no credentials, but a user-supplied
      // deny rule is still authoritative; only the builtin `.env.*` deny is
      // overridden here (it exists for the real env files).
      const userDeny = this.firstRuleMatch(call, ["deny"]);
      if (userDeny !== null && userDeny.rule.source !== "builtin") {
        return { type: "deny", reason: "Denied by rule " + userDeny.rule.toolPattern };
      }
      return { type: "allow" };
    }

    // 2. plan-mode strictness: mutating tools deny; non-allowlisted Bash deny
    const category = categoryOf(call.toolName, call.isReadOnly);
    if (this.mode === "plan") {
      if (call.toolName === "Bash") {
        const cmd = (proj0.command ?? "");
        // A read-only allowlisted command may still read a protected file.
        const protectedHit = sensitiveFileInCommand(cmd);
        if (protectedHit !== null) {
          return {
            type: "deny",
            reason: "plan mode: command references a protected file (" + protectedHit + ").",
          };
        }
        if (isPlanSafeBash(cmd)) return { type: "allow" };
        return { type: "deny", reason: "plan mode: only read-only allowlisted commands run." };
      }
      if (!call.isReadOnly) {
        return { type: "deny", reason: "plan mode: mutating tool \"" + call.toolName + "\" is blocked." };
      }
    }

    // 3. explicit rules in the eval order deny > ask > allow
    const matched = this.firstRuleMatch(call, ["deny", "ask", "allow"]);
    if (matched?.rule.effect === "deny") {
      return { type: "deny", reason: "Denied by rule " + matched.rule.toolPattern };
    }

    // 3a. "allow once": a single-use token for exactly this tool call (never a rule)
    if (this.onceAllows.delete(call.toolCallId)) return { type: "allow" };

    // 3b. shell commands that mention protected files always ask (spec 15 §S6).
    // A shell can read anything a path tool can, so `cat .env` and
    // `curl -d @~/.ssh/id_rsa` must not slip past on a Bash allow rule. Bypass
    // mode is the explicit user opt-out, so it keeps its semantics.
    if (call.toolName === "Bash" && this.mode !== "bypass") {
      const hit = sensitiveFileInCommand(proj0.command ?? "");
      if (hit !== null) {
        return this.buildAsk(
          call,
          "Command references a protected file (" + hit + ") — approve to let the shell read it.",
        );
      }
    }

    // 3b'. session approvals, now that protected files and deny rules have had their say
    if (sessionAllowed) return { type: "allow" };

    // 3c. remaining rule effects
    if (matched?.rule.effect === "ask") {
      return this.buildAsk(call, "Matches ask rule " + matched.rule.toolPattern);
    }
    if (matched?.rule.effect === "allow") return { type: "allow" };

    // 4. workspace path guard: path tools targeting outside roots need approval
    if (proj0.targetPath !== undefined) {
      const guard = this.guard.check(proj0.targetPath);
      if (!guard.inside) {
        // Bypass never asks, so nobody would be there to say no: a change that reaches outside the workspace
        // (absolute path, ../) is refused outright. An explicit allow rule above still lets a chosen path through.
        if (this.mode === "bypass" && !call.isReadOnly) {
          return {
            type: "deny",
            reason: "Path escapes the workspace (" + (guard.resolved ?? proj0.targetPath) + "): bypass mode does not write outside the workspace.",
          };
        }
        return this.buildAsk(
          call,
          "Target path is outside the workspace (" + (guard.resolved ?? proj0.targetPath) + ")",
        );
      }
    }

    // 4b. auto mode: an ordinary command runs, a destructive one asks
    if (this.mode === "auto" && call.toolName === "Bash" && isDestructiveCommand(proj0.command ?? "")) {
      return this.buildAsk(call, "Auto mode asks before a command that could destroy work: " + (proj0.command ?? "").slice(0, 200));
    }

    // 5. mode default
    const def = modeDefaultEffect(this.mode, category);
    if (def === "allow") return { type: "allow" };
    if (def === "deny") {
      return {
        type: "deny",
        reason:
          this.mode === "dontAsk"
            ? "dontAsk mode: nothing is asked, so " + category + " tools are denied unless an allow rule permits them. Add an allow rule such as \"" + suggestedRuleFor(call, this.guard.roots[0] ?? process.cwd()) + "\" to permit it."
            : "Mode " + this.mode + " blocks " + category + " tools.",
      };
    }
    return this.buildAsk(call, "Mode " + this.mode + " requires approval for " + category + " tools.");
  }

  private buildAsk(call: PermissionCall, reason: string): PermissionOutcome {
    if (this.mode === "dontAsk") {
      // dontAsk never prompts: every call that would have asked is denied, and the reason names the rule that would allow it.
      const suggested = suggestedRuleFor(call, this.guard.roots[0] ?? process.cwd());
      return {
        type: "deny",
        reason: "dontAsk mode: nothing is asked, so this call was denied (" + reason + "). Add an allow rule such as \"" + suggested + "\" to permit it.",
      };
    }
    const suggestedRule = suggestedRuleFor(call, this.guard.roots[0] ?? process.cwd());
    const request: PermissionRequest = {
      requestId: "perm-" + Date.now() + "-" + Math.random().toString(36).slice(2, 8),
      sessionId: this.sessionId,
      toolCallId: call.toolCallId,
      toolName: call.toolName,
      input: call.input,
      ...(call.diffPreview !== undefined ? { diffPreview: call.diffPreview } : {}),
      reason,
      suggestedRule,
    };
    return { type: "ask", request };
  }

  /**
   * Suspending evaluation: resolve()s only after an explicit external
   * resolution. The returned promise never rejects; deny carries feedback.
   * Headless auto-deny mode (non-interactive CLI) answers the ask inline with
   * guidance pointing at the suggested rule instead of registering a pending.
   */
  check(call: PermissionCall, opts: { hookDecision?: "allow" | "ask" } = {}): Promise<{ allowed: boolean; feedback?: string; updatedInput?: unknown; requestId?: string }> {
    const first = this.evaluate(call);
    if (first.type === "allow") return Promise.resolve({ allowed: true });
    if (first.type === "deny") return Promise.resolve({ allowed: false, feedback: first.reason });
    const request = first.request;
    // Desktop control always stays the user's call, so no hook can answer for it.
    const desktop = categoryOf(request.toolName, false) === "desktop";
    // A PreToolUse hook that says "allow" answers the question itself: the call continues without
    // a prompt. "ask" is the opposite: this call goes to the user even where the mode or a rule
    // would have decided alone, so it is honoured before any automatic answer.
    if (opts.hookDecision === "allow" && !desktop) {
      return Promise.resolve({ allowed: true, requestId: request.requestId });
    }
    if (this.beforeAsk !== undefined && !desktop && opts.hookDecision !== "ask") {
      return this.beforeAsk(request)
        .catch(() => null)
        .then((answer) => {
          if (answer === "allow") return { allowed: true };
          if (answer === "deny") return { allowed: false, feedback: "Denied by a PermissionRequest hook.", requestId: request.requestId };
          return this.askUser(request);
        });
    }
    return this.askUser(request);
  }

  private askUser(request: PermissionRequest): Promise<{ allowed: boolean; feedback?: string; updatedInput?: unknown; requestId?: string }> {
    try { this.onRequest?.(request); } catch { /* emitters never block the tool */ }
    if (this.headlessAutoDeny) {
      const feedback =
        "Headless non-interactive run: permission prompt is unavailable, so this call was denied. "
        + "Re-run with an allow rule, e.g. --allow \"" + request.suggestedRule + "\"";
      return Promise.resolve({ allowed: false, feedback, requestId: request.requestId });
    }
    return new Promise((resolve) => {
      this.pending.set(request.requestId, { request, resolve });
    });
  }

  /** Resolves one pending ask; persists allow_session/allow_project rules. */
  resolve(res: PermissionResolution): boolean {
    const pending = this.pending.get(res.requestId);
    if (!pending) return false;
    this.pending.delete(res.requestId);
    if (this.onResolve !== undefined) {
      try { this.onResolve(res); } catch { /* resolve hooks never crash the loop */ }
    }

    if (res.decision === "deny") {
      pending.resolve({ allowed: false, ...(res.feedback ? { feedback: res.feedback } : {}), requestId: res.requestId });
      return true;
    }

    // persist anchored rule per decision level
    const pattern = pending.request.suggestedRule;
    if (res.decision === "allow_once") {
      this.onceAllows.add(pending.request.toolCallId);
    } else if (res.decision === "allow_session") {
      this.sessionAllows.add(pattern);
    }
    if (res.decision === "allow_project" && this.settingsLocalPath !== undefined) {
      if (this.wrapPersist !== undefined) this.wrapPersist(() => this.persistProject(pattern));
      else this.persistProject(pattern);
      this.addRules([{ toolPattern: pattern, effect: "allow", source: "local" }]);
    }
    pending.resolve({ allowed: true, ...(res.updatedInput !== undefined ? { updatedInput: res.updatedInput } : {}) });
    return true;
  }

  private persistProject(pattern: string): void {
    if (this.settingsLocalPath === undefined) return;
    try {
      let doc: { permissions?: { allow?: string[] } } = {};
      if (fs.existsSync(this.settingsLocalPath)) {
        doc = JSON.parse(fs.readFileSync(this.settingsLocalPath, "utf-8")) as typeof doc;
      }
      doc.permissions = doc.permissions ?? {};
      doc.permissions.allow = doc.permissions.allow ?? [];
      if (!doc.permissions.allow.includes(pattern)) doc.permissions.allow.push(pattern);
      fs.mkdirSync(path.dirname(this.settingsLocalPath), { recursive: true });
      fs.writeFileSync(this.settingsLocalPath, JSON.stringify(doc, null, 2) + "\n", "utf-8");
    } catch {
      // permission persistence must never crash the turn
    }
  }
  private loadPersisted(): Rule[] {
    if (this.settingsLocalPath === undefined) return [];
    try {
      if (!fs.existsSync(this.settingsLocalPath)) return [];
      const doc = JSON.parse(fs.readFileSync(this.settingsLocalPath, "utf-8")) as {
        permissions?: { allow?: string[]; deny?: string[] };
      };
      const rules: Rule[] = [];
      for (const p of doc.permissions?.allow ?? []) rules.push({ toolPattern: p, effect: "allow", source: "local" });
      for (const p of doc.permissions?.deny ?? []) rules.push({ toolPattern: p, effect: "deny", source: "local" });
      return rules;
    } catch {
      return [];
    }
  }
}
