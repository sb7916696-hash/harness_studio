/**
 * Contracts for the extension routes (skills, plugins, hooks, Claude Code
 * import) and the terminal and browser panels.
 */
import { z } from "zod";

export const PluginViewSchema = z.object({
  name: z.string(),
  version: z.string().nullable(),
  description: z.string(),
  enabled: z.boolean(),
  skills: z.number(),
  commands: z.number(),
  agents: z.number(),
  hooks: z.number(),
  mcpServers: z.array(z.string()),
  warnings: z.array(z.string()),
  options: z.array(z.object({
    key: z.string(),
    title: z.string(),
    description: z.string(),
    sensitive: z.boolean(),
    required: z.boolean(),
    set: z.boolean(),
  })),
});

export const PluginOptionsBodySchema = z.object({ values: z.record(z.string(), z.string()) });

export const HookViewSchema = z.object({
  /** position in the user settings list; null for rows that cannot be removed here */
  index: z.number().nullable(),
  scope: z.enum(["user", "project", "plugin"]),
  event: z.string(),
  matcher: z.string().nullable(),
  command: z.string(),
  timeout: z.number(),
});

export const ExtensionsResponseSchema = z.object({
  skills: z.array(z.object({
    id: z.string(),
    name: z.string(),
    description: z.string(),
    source: z.string(),
    removable: z.boolean(),
  })),
  plugins: z.array(PluginViewSchema),
  hooks: z.array(HookViewSchema),
  hookEvents: z.array(z.string()),
  commands: z.array(z.object({ name: z.string(), description: z.string() })),
  agents: z.array(z.object({ name: z.string(), description: z.string() })),
});

export const SkillCreateBodySchema = z.union([
  z.object({ fromPath: z.string().min(1) }),
  /** A git repository holding one skill, or several under `skills/`. */
  z.object({ fromUrl: z.string().url() }),
  z.object({
    name: z.string().regex(/^[a-z0-9][a-z0-9-]*$/, "Use lowercase letters, digits and hyphens"),
    description: z.string().min(1).max(1024),
    body: z.string().min(1),
  }),
]);

export const PluginInstallBodySchema = z.object({ source: z.string().min(1) });
export const PluginPatchBodySchema = z.object({ enabled: z.boolean() });

/** Where each extension family's settings live on disk, so the flyout can reveal the file itself. */
export const ExtensionFamilySchema = z.enum(["mcp", "plugins", "skills", "connectors", "hooks", "lsp"]);
export const ExtensionConfigFileBodySchema = z.object({ family: ExtensionFamilySchema });
export const ExtensionConfigFileResponseSchema = z.object({ path: z.string() });

export const MarketplacesResponseSchema = z.object({
  marketplaces: z.array(z.object({ name: z.string(), origin: z.enum(["thevel", "claude"]) })),
  plugins: z.array(z.object({
    id: z.string(),
    name: z.string(),
    marketplace: z.string(),
    description: z.string(),
    version: z.string().nullable(),
  })),
});

export const HookCreateBodySchema = z.object({
  event: z.string().min(1),
  matcher: z.string().optional(),
  /** What runs: a shell command, an address to POST to, or a question for the model. */
  type: z.enum(["command", "http", "prompt", "agent"]).optional(),
  command: z.string().min(1),
  timeout: z.number().positive().max(600).optional(),
});

export const OutputStylesResponseSchema = z.object({
  styles: z.array(z.object({ id: z.string(), name: z.string(), description: z.string() })),
  selected: z.string(),
});

export const MemoryResponseSchema = z.object({
  enabled: z.boolean(),
  notes: z.array(z.string()),
  file: z.string(),
});

export const StatusLineResponseSchema = z.object({ text: z.string().nullable() });

export const ScheduleViewSchema = z.object({
  id: z.string(),
  name: z.string(),
  prompt: z.string(),
  schedule: z.string(),
  workspace: z.string(),
  providerId: z.string().nullable(),
  modelId: z.string().nullable(),
  mode: z.enum(["default", "acceptEdits", "plan"]),
  enabled: z.boolean(),
  nextRunAt: z.number(),
  lastRunAt: z.number().nullable(),
  lastSessionId: z.string().nullable(),
});
export const SchedulesResponseSchema = z.object({ tasks: z.array(ScheduleViewSchema) });
export const ScheduleCreateBodySchema = z.object({
  name: z.string().min(1).max(100),
  prompt: z.string().min(1),
  schedule: z.string().min(1),
  providerId: z.string().nullable().optional(),
  modelId: z.string().nullable().optional(),
  mode: z.enum(["default", "acceptEdits", "plan"]).optional(),
});
export const SchedulePatchBodySchema = z.object({ enabled: z.boolean() });

export const WorkspaceRecentResponseSchema = z.object({ recent: z.array(z.string()) });
export const RouterViewSchema = z.object({
  thinking: z.enum(["default", "low", "medium", "high"]),
  /** The provider whose key classifies prompts (the "brain"); null = not set up yet. */
  brainProvider: z.string().min(1).max(60).nullable().default(null),
  /** True until a brain key is saved: every Routing setting (and routing itself) stays locked. */
  brainLocked: z.boolean().default(false),
  /** Test scope: only desktop chat apps are offered, never CLI agents or direct provider models. */
  desktopOnly: z.boolean().default(false),
  /** Words of models that are never used, wherever they are offered. */
  blockedModels: z.array(z.string()).default([]),
  /** File changes go through Harness-Studio's own checkpointed tools (default on). */
  harnessOwnedWrites: z.boolean().default(true),
  /** Agents the user has let edit files themselves (snapshot before, diff after). */
  directAccess: z.record(z.string(), z.boolean()).default({}),
  consentHighRiskApproval: z.boolean().default(false),
  scan: z.object({
    running: z.boolean(),
    step: z.string(),
    done: z.number(),
    total: z.number(),
    finishedAt: z.number().nullable(),
    apps: z.array(z.object({
      id: z.string(),
      name: z.string(),
      kind: z.enum(["cli", "gui", "both", "runtime"]),
      path: z.string().nullable(),
      running: z.boolean(),
      sources: z.array(z.string()),
      bridge: z.boolean(),
      testing: z.boolean(),
      evidence: z.array(z.object({ source: z.string(), detail: z.string() })),
      transport: z.string().nullable(),
      status: z.enum(["connected", "ready", "ready (desktop)", "needs attention", "not connectable", "candidate"]),
      reasonCode: z.string(),
      humanReason: z.string(),
      fixHint: z.string(),
      ways: z.array(z.object({ way: z.string(), result: z.enum(["ok", "failed", "not tried", "not available"]), detail: z.string() })),
      cli: z.object({ id: z.string(), path: z.string(), offPath: z.boolean() }).optional(),
      handshake: z.object({ ok: z.boolean(), at: z.number(), ms: z.number(), pid: z.number().nullable(), model: z.string().nullable(), excerpt: z.string(), error: z.string().optional() }).optional(),
    })),
    registrySize: z.number(),
    agents: z.array(z.object({ id: z.string(), name: z.string(), path: z.string(), ready: z.boolean(), acp: z.boolean(), problem: z.string().optional(), offPath: z.boolean().optional(), inRouter: z.boolean() })),
    mcpApps: z.array(z.object({ id: z.string(), name: z.string(), file: z.string(), present: z.boolean(), connected: z.boolean() })),
    added: z.array(z.string()),
  }),
});
const PoolProbeSchema = z.object({ ok: z.boolean(), at: z.number(), ms: z.number(), inputTokens: z.number().nullable(), outputTokens: z.number().nullable(), error: z.string().optional(), agentVersion: z.string() });
export const ModelPoolViewSchema = z.object({
  budget: z.object({ probesPerAgentPerDay: z.number(), autoVerify: z.boolean() }),
  agents: z.array(z.object({
    agentId: z.string(),
    name: z.string(),
    version: z.string(),
    listedAt: z.number().nullable(),
    listError: z.string().nullable(),
    listing: z.enum(["listed", "configured only"]),
    paid: z.enum(["none listed", "listed, not tested", "working", "not working"]),
    allowPaid: z.boolean(),
    spent: z.object({ day: z.string(), probes: z.number(), tokens: z.number() }),
    window: z.object({ minutes: z.number(), startedAt: z.number().nullable(), day: z.string(), usedUp: z.boolean() }).optional(),
    minutesLeft: z.number().nullable(),
  })),
  models: z.array(z.object({
    key: z.string(),
    agentId: z.string(),
    modelId: z.string(),
    label: z.string(),
    access: z.enum(["free", "login", "paid", "unknown"]),
    tier: z.enum(["fast", "balanced", "strong"]),
    /** Five-level classification (server router/levels.ts); `tier` is the catalog's three-tier value. */
    level: z.enum(["low", "medium", "high", "max", "extra"]).optional(),
    levelBasis: z.enum(["override", "benchmark", "estimate"]).optional(),
    /** The public benchmark score (0 to 100) behind a "benchmark" level. */
    levelScore: z.number().optional(),
    quotaGroup: z.string(),
    contextWindow: z.number().nullable(),
    tools: z.boolean().nullable(),
    reasoning: z.boolean().nullable(),
    released: z.string().nullable(),
    firstSeen: z.number(),
    lastSeen: z.number(),
    gone: z.boolean(),
    state: z.enum(["new", "priors only", "processing", "tested", "failed", "excluded", "paid (not tested)"]),
    reason: z.string(),
    probe: PoolProbeSchema.optional(),
  })),
  changes: z.array(z.object({ at: z.number(), agentId: z.string(), text: z.string() })),
  running: z.array(z.string()),
});
export type ModelPoolView = z.infer<typeof ModelPoolViewSchema>;
/** Why a model stands where it does in the ranking (server router/ranking.ts). */
export const RouterExplainSchema = z.object({
  level: z.enum(["low", "medium", "high", "max", "extra"]),
  levelBasis: z.enum(["override", "benchmark", "estimate"]),
  levelScore: z.number().optional(),
  levelSources: z.array(z.string()).optional(),
  fit: z.number(),
  windowMin: z.number().nullable(),
  rest: z.object({ until: z.number(), reason: z.string(), state: z.string().optional() }).nullable(),
  reliability: z.number().nullable(),
  cost: z.enum(["local", "free", "login", "paid", "unknown"]),
  reasons: z.array(z.string()),
});
export type RouterExplain = z.infer<typeof RouterExplainSchema>;
export const CliRouterViewSchema = z.object({
  lastKey: z.string().nullable(),
  /** What startup is still doing before every agent is ready, or null. */
  preparing: z.string().nullable(),
  cooldowns: z.array(z.object({ key: z.string(), until: z.number(), reason: z.string(), state: z.enum(["BUSY", "RATE_LIMITED", "QUOTA_EXHAUSTED", "BILLING_REQUIRED", "AUTH", "CAPABILITY_MISMATCH"]).optional() })),
  decisions: z.array(z.object({
    at: z.number(),
    prompt: z.string(),
    rating: z.object({ level: z.enum(["easy", "medium", "hard"]), confidence: z.number(), why: z.array(z.string()) }),
    /** A short title for the request, when the router made one. */
    title: z.string().optional(),
    mode: z.string().optional(),
    model: z.string().nullable().optional(),
    effort: z.string().nullable().optional(),
    picked: z.string().nullable(),
    tried: z.array(z.object({ key: z.string(), transport: z.enum(["acp", "headless", "worker", "direct", "cli-text", "desktop-text", "agent"]).nullable(), result: z.enum(["answered", "limit", "busy", "failed"]), detail: z.string(), ms: z.number() })),
  })),
  /** What each level would pick right now, best first. */
  preview: z.record(z.enum(["easy", "medium", "hard"]), z.array(z.object({ key: z.string(), label: z.string(), score: z.number(), why: z.string(), tier: z.enum(["fast", "balanced", "strong"]).optional(), level: z.enum(["low", "medium", "high", "max", "extra"]).optional(), explain: RouterExplainSchema.optional() }))),
  /** How Harness-Studio reaches each CLI agent as a model, found by itself from the agent's help. */
  connections: z.array(z.object({
    agentId: z.string(),
    name: z.string(),
    agentVersion: z.string(),
    state: z.enum(["connected", "testing", "not tested", "quota exhausted", "rate limited", "busy", "not signed in", "needs sign-in", "uses an API key", "no way found", "interactive only"]),
    /** How it is reached: CLI-ACP, LOCAL-HTTP, CLI-HEADLESS, MCP-WORKER, API-KEY or INTERACTIVE-ONLY. */
    transport: z.string().nullable(),
    way: z.string().nullable(),
    /** The protocol works. */
    handshakeOk: z.boolean(),
    /** A real model answered a real task in this session. */
    hasUsableQuota: z.boolean(),
    /** The model that really answered, as the agent reported it. */
    answeredModel: z.string().nullable(),
    unavailable: z.object({ state: z.enum(["BUSY", "RATE_LIMITED", "QUOTA_EXHAUSTED", "BILLING_REQUIRED", "AUTH", "CAPABILITY_MISMATCH"]), until: z.number(), reason: z.string(), scope: z.enum(["model", "account", "unknown"]).optional(), basis: z.enum(["provider", "assumed"]).optional() }).optional(),
    note: z.string(),
    tried: z.array(z.object({ way: z.string(), transport: z.string(), command: z.string().optional(), ok: z.boolean(), ms: z.number(), error: z.string().optional(), answeredModel: z.string().nullable().optional() })),
    at: z.number(),
    finder: z.number().optional(),
  })),
});
export type CliRouterView = z.infer<typeof CliRouterViewSchema>;
export const RouterPutBodySchema = z.object({
  thinking: z.enum(["default", "low", "medium", "high"]).optional(),
  brainProvider: z.string().min(1).max(60).nullable().optional(),
  desktopOnly: z.boolean().optional(),
  blockedModels: z.array(z.string().max(60)).max(50).optional(),
  harnessOwnedWrites: z.boolean().optional(),
  directAccess: z.object({ agentId: z.string().min(1).max(80), allowed: z.boolean() }).optional(),
  consentHighRiskApproval: z.boolean().optional(),
});
export const GlobalHomeResponseSchema = z.object({
  home: z.string(),
  settings: z.string(),
  skills: z.string(),
  agents: z.string(),
  commands: z.string(),
  plugins: z.string(),
  outputStyles: z.string(),
  projects: z.string(),
  data: z.string(),
});
export const WorkspaceBrowseResponseSchema = z.object({
  path: z.string(),
  parent: z.string().nullable(),
  dirs: z.array(z.string()),
});
/** A folder chosen in the operating system's file manager; null when cancelled. */
export const WorkspacePickResponseSchema = z.object({ path: z.string().nullable() });
export const BackgroundProcessesResponseSchema = z.object({
  processes: z.array(z.object({
    id: z.string(),
    command: z.string(),
    pid: z.number(),
    running: z.boolean(),
    exitCode: z.number().nullable(),
    tail: z.string(),
  })),
});

export const ProviderDirectoryResponseSchema = z.object({
  providers: z.array(z.object({
    id: z.string(),
    name: z.string(),
    baseUrl: z.string(),
    category: z.string(),
    keyUrl: z.string().optional(),
    local: z.boolean().optional(),
    /** Parts of the address the user fills in, such as RESOURCE. */
    placeholders: z.array(z.string()),
    added: z.boolean(),
  })),
});

export const ProviderAddBodySchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,62}$/, "Use lowercase letters, digits, dots, hyphens and underscores"),
  displayName: z.string().min(1).max(100),
  baseUrl: z.string().url(),
  /** For a service with no model list: the model ids to offer. */
  modelIds: z.array(z.string().min(1)).max(100).optional(),
});

export const ConnectorsResponseSchema = z.object({
  connectors: z.array(z.object({
    id: z.string(),
    name: z.string(),
    url: z.string(),
    transport: z.string(),
    category: z.string(),
    description: z.string(),
    access: z.enum(["open", "token"]).optional(),
    tokenUrl: z.string().optional(),
    tokenHelp: z.string().optional(),
    added: z.boolean(),
    /** Live state once it is added, so the row can say "sign in" instead of "added". */
    status: z.enum(["connected", "connecting", "needs_auth", "error"]).optional(),
    authUrl: z.string().optional(),
    error: z.string().optional(),
  })),
});

export const ConnectorAddBodySchema = z.object({
  /** Name it is listed under; lowercase, as tool names are built from it. */
  name: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/, "Use lowercase letters, digits and hyphens"),
  url: z.string().url(),
  transport: z.enum(["streamable-http", "sse"]).optional(),
  /** Used instead of signing in. Goes to the vault, never into a settings file. */
  token: z.string().min(1).optional(),
});

export const ClaudeImportPreviewSchema = z.object({
  found: z.boolean(),
  live: z.object({ skills: z.boolean(), commands: z.boolean(), agents: z.boolean() }),
  mcpServers: z.array(z.object({
    name: z.string(),
    scope: z.enum(["user", "project"]),
    type: z.string().nullable(),
    secretFields: z.array(z.string()),
    problem: z.string().optional(),
  })),
  hooks: z.array(z.object({ event: z.string(), matcher: z.string().nullable(), command: z.string() })),
  skippedHooks: z.array(z.string()),
  permissions: z.object({ allow: z.number(), deny: z.number(), ask: z.number() }),
  memory: z.boolean(),
  plugins: z.array(z.object({ id: z.string(), available: z.boolean() })),
});

export const ClaudeImportBodySchema = z.object({
  mcpServers: z.array(z.string()).optional(),
  hooks: z.boolean().optional(),
  permissions: z.boolean().optional(),
  memory: z.boolean().optional(),
  plugins: z.array(z.string()).optional(),
});

export const ClaudeImportReportSchema = z.object({
  mcpServers: z.array(z.string()),
  hooks: z.number(),
  permissions: z.number(),
  memory: z.boolean(),
  plugins: z.array(z.string()),
  secretsMoved: z.number(),
  notes: z.array(z.string()),
});

export const WorkspaceTrustResponseSchema = z.object({
  path: z.string(),
  state: z.enum(["not_needed", "trusted", "untrusted", "changed"]),
  fingerprint: z.string().nullable(),
  hooks: z.array(z.object({ event: z.string(), matcher: z.string().nullable(), command: z.string() })),
  mcpServers: z.array(z.object({
    name: z.string(),
    type: z.string(),
    target: z.string(),
    envNames: z.array(z.string()),
  })),
  customProviders: z.array(z.object({ id: z.string(), displayName: z.string(), baseUrl: z.string() })),
  lspServers: z.array(z.object({ name: z.string(), command: z.string(), extensions: z.array(z.string()) })),
  permissionMode: z.string().nullable(),
  allowRules: z.array(z.string()),
  denyRules: z.array(z.string()),
});
export const WorkspaceTrustBodySchema = z.object({ fingerprint: z.string().min(1) });

export const LspServerViewSchema = z.object({
  id: z.string(),
  command: z.string(),
  source: z.enum(["built-in", "plugin", "user", "project"]),
  extensions: z.array(z.string()),
  available: z.boolean(),
  running: z.boolean(),
  install: z.string().optional(),
});
export const LspServersResponseSchema = z.object({
  servers: z.array(LspServerViewSchema),
  warnings: z.array(z.string()),
});
export type LspServersResponse = z.infer<typeof LspServersResponseSchema>;

export const TerminalCreateBodySchema = z.object({
  cols: z.number().int().min(10).max(500).optional(),
  rows: z.number().int().min(4).max(200).optional(),
});
export const TerminalCreateResponseSchema = z.object({
  id: z.string(),
  shell: z.string(),
  /** false = plain pipes: the client echoes and sends whole lines */
  pty: z.boolean(),
});
export const TerminalInputBodySchema = z.object({ data: z.string().max(1_000_000) });
export const TerminalResizeBodySchema = z.object({
  cols: z.number().int().min(10).max(500),
  rows: z.number().int().min(4).max(200),
});

export const BrowserStatusResponseSchema = z.object({
  open: z.boolean(),
  url: z.string().nullable(),
  title: z.string().nullable(),
  width: z.number(),
  height: z.number(),
  error: z.string().optional(),
  /** A navigation is still in progress (the page has not finished loading). */
  loading: z.boolean().default(false),
  /** Bumped whenever the visible page changed (navigation, click, typing, scroll). The panel only re-fetches a screenshot when it changes. */
  revision: z.number().int().nonnegative().default(0),
  /** Where the agent is acting on the page and what it does there (for its cursor); absent when it has done nothing for a while. */
  agent: z.object({ x: z.number(), y: z.number(), action: z.string(), at: z.number() }).optional(),
  /** The server's clock, to tell how old the agent's last action is. */
  serverNow: z.number().default(() => Date.now()),
  /** What the page itself is asking (alert, confirm, prompt); it stands still until this is answered. */
  question: z.object({ type: z.string(), message: z.string(), value: z.string() }).optional(),
  /** Open tabs, in order; `active` marks the one the panel and the agent are driving. */
  tabs: z.array(z.object({ id: z.string(), url: z.string().nullable(), title: z.string().nullable(), active: z.boolean() })).default([]),
  /** What the last address-bar entry did: opened a page, or searched (with which engine, and why others were skipped). Absent for toolbar actions. */
  navigation: z
    .object({
      kind: z.enum(["url", "domain", "search"]),
      query: z.string().optional(),
      /** The typed domain did not resolve, so the search for it was opened instead. */
      fellBack: z.boolean(),
      notice: z.string().optional(),
      /** The search engine that answered (search and fallback only). */
      engine: z.string().optional(),
      /** Engines tried or skipped before it, with the reason (bot check, cooldown, unreachable). */
      skipped: z.array(z.object({ engine: z.string(), reason: z.string() })).optional(),
      /** Every engine showed a bot check: the page on screen is a challenge page, not results. Nothing was bypassed. */
      challenge: z.boolean().optional(),
    })
    .optional(),
});
export const BrowserNavigateBodySchema = z.object({ url: z.string().min(1) });
export const BrowserTabBodySchema = z.object({ url: z.string().optional() });
/** The panel's pixel size; the page is re-sized to it so the screenshot fills the panel. */
export const BrowserViewportBodySchema = z.object({
  width: z.number().positive().max(4000),
  height: z.number().positive().max(4000),
});
/** The omnibox search engine chain: the preferred engine first, the rest in `order`, minus `disabled`. */
export const BrowserSearchConfigSchema = z.object({
  preferred: z.string().nullable(),
  disabled: z.array(z.string()),
});
export const BrowserSearchStateSchema = z.object({
  config: BrowserSearchConfigSchema,
  /** Every engine the chain knows, in default order. */
  engines: z.array(z.object({ id: z.string(), label: z.string(), url: z.string() })),
  /** The order the chain will try right now. */
  order: z.array(z.string()),
  /** Engines under a cooldown after a bot check or failure. */
  health: z.record(z.string(), z.object({ state: z.string(), reason: z.string(), until: z.number() })),
});
export const BrowserActionBodySchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("click"), x: z.number(), y: z.number() }),
  z.object({ action: z.literal("type"), text: z.string() }),
  z.object({ action: z.literal("press"), key: z.string().min(1) }),
  z.object({ action: z.literal("scroll"), deltaY: z.number() }),
  z.object({ action: z.literal("back") }),
  z.object({ action: z.literal("forward") }),
  z.object({ action: z.literal("reload") }),
  z.object({ action: z.literal("answer"), accept: z.boolean(), text: z.string().max(5000).optional() }),
]);

/** A point in the shared page's viewport (1280×800), not the panel's pixels. */
export const BrowserSelectBodySchema = z.object({
  x: z.number().min(0).max(10_000),
  y: z.number().min(0).max(10_000),
});

/**
 * What the user picked in the Browser panel. It is deliberately small: the
 * selector is enough for the agent to act, and the rest helps it describe the
 * change without another round-trip.
 */
const BrowserSiblingSchema = z.object({ tag: z.string(), id: z.string().nullable(), classes: z.array(z.string()), text: z.string() });
export const BrowserSelectionSchema = z.object({
  url: z.string(),
  title: z.string(),
  selector: z.string(),
  tag: z.string(),
  id: z.string().nullable(),
  classes: z.array(z.string()),
  role: z.string().nullable(),
  name: z.string().nullable(),
  text: z.string(),
  html: z.string(),
  rect: z.object({
    x: z.number(),
    y: z.number(),
    width: z.number(),
    height: z.number(),
  }),
  styles: z.record(z.string(), z.string()),
  shadow: z.object({ inShadow: z.boolean(), hosts: z.array(z.string()) }).optional(),
  frame: z
    .object({ depth: z.number(), chain: z.array(z.string()), crossOrigin: z.boolean(), origin: z.string().nullable(), note: z.string().nullable() })
    .optional(),
  ancestors: z
    .array(z.object({ tag: z.string(), id: z.string().nullable(), classes: z.array(z.string()), role: z.string().nullable(), styles: z.record(z.string(), z.string()) }))
    .optional(),
  siblings: z
    .object({ count: z.number(), index: z.number(), previous: z.array(BrowserSiblingSchema), next: z.array(BrowserSiblingSchema) })
    .optional(),
  matchedRules: z
    .object({
      rules: z.array(z.object({ selector: z.string(), css: z.string(), source: z.string(), media: z.string().nullable() })),
      unreadableSheets: z.number(),
      truncated: z.boolean(),
    })
    .optional(),
  a11y: z.object({ role: z.string().nullable(), name: z.string().nullable() }).optional(),
  crop: z.object({ available: z.boolean(), width: z.number(), height: z.number(), reason: z.string().nullable() }).optional(),
});
export const BrowserSelectionResponseSchema = z.object({ selection: BrowserSelectionSchema });
/** Asks the server to build the exact redacted prompt block for the current selection. */
export const BrowserPromptBodySchema = z.object({ instruction: z.string().max(4000), includeImage: z.boolean().optional() });
export const BrowserPromptResponseSchema = z.object({
  prompt: z.string(),
  redactions: z.number(),
  image: z.object({ available: z.boolean(), width: z.number(), height: z.number(), bytes: z.number(), reason: z.string().nullable() }),
  payload: z.object({ source: z.literal("browser_selection") }).passthrough(),
});

export type OutputStylesResponse = z.infer<typeof OutputStylesResponseSchema>;
export type MemoryResponse = z.infer<typeof MemoryResponseSchema>;
export type StatusLineResponse = z.infer<typeof StatusLineResponseSchema>;
export type ScheduleView = z.infer<typeof ScheduleViewSchema>;
export type SchedulesResponse = z.infer<typeof SchedulesResponseSchema>;
export type ScheduleCreateBody = z.infer<typeof ScheduleCreateBodySchema>;
export type WorkspaceRecentResponse = z.infer<typeof WorkspaceRecentResponseSchema>;
export type GlobalHomeResponse = z.infer<typeof GlobalHomeResponseSchema>;
export type RouterView = z.infer<typeof RouterViewSchema>;
export type RouterPutBody = z.infer<typeof RouterPutBodySchema>;
export type WorkspaceBrowseResponse = z.infer<typeof WorkspaceBrowseResponseSchema>;
export type WorkspacePickResponse = z.infer<typeof WorkspacePickResponseSchema>;
export type BackgroundProcessesResponse = z.infer<typeof BackgroundProcessesResponseSchema>;
export type ProviderDirectoryResponse = z.infer<typeof ProviderDirectoryResponseSchema>;
export type ProviderAddBody = z.infer<typeof ProviderAddBodySchema>;
export type ConnectorsResponse = z.infer<typeof ConnectorsResponseSchema>;
export type ConnectorAddBody = z.infer<typeof ConnectorAddBodySchema>;
export type PluginView = z.infer<typeof PluginViewSchema>;
export type HookView = z.infer<typeof HookViewSchema>;
export type ExtensionsResponse = z.infer<typeof ExtensionsResponseSchema>;
export type ExtensionFamily = z.infer<typeof ExtensionFamilySchema>;
export type ExtensionConfigFileResponse = z.infer<typeof ExtensionConfigFileResponseSchema>;
export type SkillCreateBody = z.infer<typeof SkillCreateBodySchema>;
export type HookCreateBody = z.infer<typeof HookCreateBodySchema>;
export type ClaudeImportPreviewView = z.infer<typeof ClaudeImportPreviewSchema>;
export type ClaudeImportBody = z.infer<typeof ClaudeImportBodySchema>;
export type ClaudeImportReportView = z.infer<typeof ClaudeImportReportSchema>;
export type MarketplacesResponse = z.infer<typeof MarketplacesResponseSchema>;
export type WorkspaceTrustResponse = z.infer<typeof WorkspaceTrustResponseSchema>;
export type TerminalCreateResponse = z.infer<typeof TerminalCreateResponseSchema>;
export type BrowserStatusResponse = z.infer<typeof BrowserStatusResponseSchema>;
export type BrowserSearchConfig = z.infer<typeof BrowserSearchConfigSchema>;
export type BrowserSearchState = z.infer<typeof BrowserSearchStateSchema>;
export type BrowserActionBody = z.infer<typeof BrowserActionBodySchema>;
export type BrowserSelectBody = z.infer<typeof BrowserSelectBodySchema>;
export type BrowserSelection = z.infer<typeof BrowserSelectionSchema>;
export type BrowserPromptBody = z.infer<typeof BrowserPromptBodySchema>;
export type BrowserPromptResponse = z.infer<typeof BrowserPromptResponseSchema>;
export type BrowserSelectionResponse = z.infer<typeof BrowserSelectionResponseSchema>;

// ---- persistent tasks (GET /api/tasks, GET /api/tasks/:id) ----
export const TaskStatusSchema = z.enum(["PLANNED", "RUNNING", "CHECKPOINTED", "SUSPENDED", "AWAITING_APPROVAL", "INTERRUPTED", "VERIFYING", "NEEDS_REVIEW", "COMPLETED", "FAILED", "CANCELLED"]);
export const TaskVerificationStatusSchema = z.enum(["pass", "fail", "unverified", "not-applicable"]);
export const TaskViewSchema = z.object({
  taskId: z.string(),
  workspace: z.string(),
  request: z.string(),
  complexity: z.string(),
  status: TaskStatusSchema,
  createdAt: z.number(),
  updatedAt: z.number(),
  attempts: z.number(),
  fallbacks: z.number(),
  verification: TaskVerificationStatusSchema.nullable(),
  note: z.string().nullable(),
});
export const TasksResponseSchema = z.object({ tasks: z.array(TaskViewSchema) });
export const TaskAttemptViewSchema = z.object({
  attemptId: z.string(),
  app: z.string(),
  provider: z.string(),
  model: z.string().nullable(),
  effort: z.string().nullable(),
  connectionMethod: z.string(),
  state: z.enum(["STARTING", "RUNNING", "COMPLETED", "EXHAUSTED", "FAILED", "INTERRUPTED", "STOPPED"]),
  startedAt: z.number(),
  endedAt: z.number().nullable(),
  failure: z.object({ scope: z.string(), reason: z.string(), state: z.string().optional() }).nullable(),
}).passthrough();
export const TaskDetailSchema = z.object({
  taskId: z.string(),
  workspace: z.string(),
  request: z.string(),
  objective: z.string(),
  complexity: z.string(),
  status: TaskStatusSchema,
  createdAt: z.number(),
  updatedAt: z.number(),
  attempts: z.array(TaskAttemptViewSchema),
  events: z.array(z.object({ id: z.string(), at: z.number(), type: z.string(), attemptId: z.string().nullable(), detail: z.record(z.string(), z.unknown()) })),
  completed: z.array(z.string()),
  remaining: z.array(z.string()),
  fileChanges: z.array(z.object({ path: z.string(), status: z.enum(["created", "modified", "deleted"]), contentHash: z.string().optional() })),
  tests: z.array(z.object({ command: z.string(), result: z.enum(["passed", "failed"]), at: z.number() })),
  fallbacks: z.array(z.object({ at: z.number(), fromAttempt: z.string(), tier: z.string(), from: z.string(), to: z.string().nullable(), reason: z.string(), continuityHash: z.string().nullable() })),
  finalVerification: z.object({ status: TaskVerificationStatusSchema, command: z.string().nullable(), detail: z.string(), at: z.number() }).nullable(),
  note: z.string().nullable(),
}).passthrough();
export const TaskDetailResponseSchema = z.object({ task: TaskDetailSchema });
export type TaskView = z.infer<typeof TaskViewSchema>;
export type TasksResponse = z.infer<typeof TasksResponseSchema>;
export type TaskDetailResponse = z.infer<typeof TaskDetailResponseSchema>;
