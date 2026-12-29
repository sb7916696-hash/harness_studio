/**
 * Typed client for the local harness server (spec 14 / master §10.1).
 *
 * The UI only ever talks to the same origin: Vite proxies `/api` in dev and the
 * packaged server serves the built assets in production. Types are imported
 * from `@harness-studio/shared` (type-only) so runtime code stays dependency
 * free — the server remains the single source of schema truth in Phase 6.
 */
import type {
  BackgroundProcessesResponse,
  BrowserActionBody,
  ModelPoolView,
  CliRouterView,
  BrowserPromptResponse,
  WorkspaceBrowseResponse,
  WorkspacePickResponse,
  WorkspaceReadResponse,
  WorkspaceTreeResponse,
  GlobalHomeResponse,
  RouterPutBody,
  RouterView,
  WorkspaceRecentResponse,
  BrowserSelectionResponse,
  BrowserStatusResponse,
  BrowserSearchState,
  CatalogResponse,
  ClaudeImportBody,
  ClaudeImportPreviewView,
  ClaudeImportReportView,
  ConnectorAddBody,
  ConnectorsResponse,
  ExtensionsResponse,
  ExtensionConfigFileResponse,
  ExtensionFamily,
  MemoryResponse,
  OutputStylesResponse,
  ProviderAddBody,
  ProviderDirectoryResponse,
  ScheduleCreateBody,
  SchedulesResponse,
  ScheduleView,
  StatusLineResponse,
  HealthResponse,
  HookCreateBody,
  LspServersResponse,
  MarketplacesResponse,
  PluginView,
  SkillCreateBody,
  TerminalCreateResponse,
  WorkspaceTrustResponse,
  McpAddBody,
  McpListResponse,
  McpRestartResponse,
  OkResponse,
  PermissionResolutionBody,
  PermissionResolutionResponse,
  ProviderCustomBody,
  ProviderCustomResponse,
  ProviderListResponse,
  ProviderTestBody,
  ProviderTestResponse,
  QuestionResolutionBody,
  QuestionResolutionResponse,
  SessionAbortResponse,
  SessionBackgroundResponse,
  SessionSendNowResponse,
  TaskDetailResponse,
  TasksResponse,
  SessionCompactBody,
  SessionCompactResponse,
  SessionCreateBody,
  SessionCreateResponse,
  SessionDetailResponse,
  SessionForkResponse,
  SessionListResponse,
  SessionMessagesBody,
  SessionMessagesResponse,
  SessionPatchBody,
  SessionRevertBody,
  SessionRevertResponse,
  SessionUploadResponse,
  VaultKeyBody,
  VaultListResponse,
  VaultWriteResponse,
  WorkspaceFilesResponse,
  WorkspaceGetResponse,
} from "@harness-studio/shared";
import { askConfirm } from "./confirm";

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
  }
}

/** A setting only the owner can change (started with an env var / flag, never over the API): shown as an instruction, not a failure. */
export function isOwnerActionRequired(e: unknown): e is ApiError {
  return e instanceof ApiError && e.code === "auth.owner_action_required";
}

/** The page is open, but the program behind it is not there. */
const notAnswering = (cause: unknown): string => "Harness-Studio is not answering on this computer (" + (cause as Error).message + "). It was closed or is still starting: start it with \"harness-studio\", then reload this page.";

async function parseResponse<T>(response: Response): Promise<T> {
  const text = await response.text();
  let parsed: unknown = null;
  if (text.length > 0) {
    try {
      parsed = JSON.parse(text) as unknown;
    } catch {
      throw new ApiError(response.status, "response.not_json", "Harness-Studio gave an answer that can't be read (HTTP " + response.status + "): " + text.slice(0, 200));
    }
  }

  if (!response.ok) {
    const envelope = parsed as { error?: { code?: string; message?: string } } | null;
    throw new ApiError(
      response.status,
      envelope?.error?.code ?? "http." + response.status,
      envelope?.error?.message ?? "Harness-Studio refused this without a reason (HTTP " + response.status + (response.statusText !== "" ? " " + response.statusText : "") + "). Reload the page and try again.",
    );
  }
  return parsed as T;
}

/**
 * The server answers every /api call only with its credential. The browser gets it as an
 * HttpOnly cookie when it loads this page, so same-origin fetches and EventSource carry it
 * with no code here. In `vite dev` (another origin) set VITE_HARNESS_API_TOKEN, or start the
 * server with `--allow-origin` for the dev origin and a token file.
 */
const DEV_TOKEN = (import.meta as { env?: Record<string, string | undefined> }).env?.VITE_HARNESS_API_TOKEN;

/** Fired on a 401 so the shell can tell the user to reload (the server restarted: new token, new cookie). */
export const UNAUTHORIZED_EVENT = "harness:unauthorized";

async function send(method: string, path: string, body: unknown, confirm: string | undefined): Promise<Response> {
  return fetch(path, {
    method,
    credentials: "same-origin",
    headers: {
      accept: "application/json",
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...(DEV_TOKEN !== undefined && DEV_TOKEN !== "" ? { authorization: "Bearer " + DEV_TOKEN } : {}),
      ...(confirm !== undefined ? { "x-harness-confirm": confirm } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  let response: Response;
  try {
    response = await send(method, path, body, undefined);
    if (response.status === 403) {
      // A dangerous change (a key going to another host) needs the user's explicit yes, then one retry.
      const asked = await response.clone().json().catch(() => null) as { error?: { code?: string; message?: string; details?: { fingerprint?: string } } } | null;
      const fingerprint = asked?.error?.details?.fingerprint;
      if (
        asked?.error?.code === "auth.confirm_required" &&
        fingerprint !== undefined &&
        (await askConfirm({
          title: "Allow this change?",
          message: asked.error.message ?? "Confirm this change?",
          confirmLabel: "Allow",
          tone: "danger",
        }))
      ) {
        response = await send(method, path, body, fingerprint);
      }
    }
  } catch (cause) {
    throw new ApiError(0, "network.unreachable", notAnswering(cause));
  }
  if (response.status === 401 && typeof window !== "undefined") window.dispatchEvent(new Event(UNAUTHORIZED_EVENT));

  return parseResponse<T>(response);
}

function query(params: Record<string, string | number | undefined>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== "") search.set(key, String(value));
  }
  const text = search.toString();
  return text.length > 0 ? "?" + text : "";
}

import type {
  AutopilotView, BenchmarkRunBody, BenchmarkRunReport, BlockerView, BenchmarksResponse, DesktopView, InventoryCandidatesResponse,
  InventoryReportView, OpenClawPutBody, OpenClawView, OutcomesResponse, PerformanceResponse, RankingResponse, ReliabilityResponse,
} from "./routing-types";

/** What Harness-Studio may do on this computer (server setup.ts). */
/** One AI app on this computer and whether the harness may use it (server: router/app-use.ts). */
export interface AppUseRow {
  kind: "cli" | "window";
  id: string;
  name: string;
  on: boolean;
  decided: boolean;
  running: boolean;
  note: string;
}
export interface AppUseView {
  scanned: boolean;
  /** Some apps have not been answered for. */
  ask: boolean;
  apps: AppUseRow[];
}

export interface SetupChoices {
  findApps: boolean;
  connectApps: boolean;
  desktopApps: boolean;
  agentsEdit: boolean;
  screenControl: boolean;
}
export interface SetupView {
  pending: boolean;
  choices: SetupChoices;
}

export interface AutoConnectView {
  autoConnect: boolean;
  effective: boolean;
  envOff: boolean;
}

export const api = {
  health: () => call<HealthResponse>("GET", "/api/health"),

  workspace: () => call<WorkspaceGetResponse>("GET", "/api/workspace"),
  setWorkspace: (path: string, create = false) =>
    call<WorkspaceGetResponse>("PUT", "/api/workspace", { path, ...(create ? { create } : {}) }),
  setProjectContext: (contextWindow: number) => call<WorkspaceGetResponse>("PUT", "/api/workspace/context", { contextWindow }),
  workspaceRecent: () => call<WorkspaceRecentResponse>("GET", "/api/workspace/recent"),
  globalHome: () => call<GlobalHomeResponse>("GET", "/api/global-home"),
  router: () => call<RouterView>("GET", "/api/router"),
  appUse: () => call<AppUseView>("GET", "/api/router/apps"),
  saveAppUse: (body: { apps?: Array<{ kind: AppUseRow["kind"]; id: string; on: boolean }>; done?: boolean }) => call<AppUseView>("PUT", "/api/router/apps", body),
  saveRouter: (body: RouterPutBody) => call<RouterView>("PUT", "/api/router", body),
  /** Tries a key against the providers it could belong to before anything is saved. Changes nothing. */
  testBrainKey: (key: string, provider?: string) =>
    call<{ ok: boolean; provider?: string; latencyMs?: number; error?: string }>("POST", "/api/router/brain/test", { key, provider }),
  /** Every provider a brain key can belong to, for the list beside the key. */
  brainProviders: () => call<{ providers: { id: string; name: string }[] }>("GET", "/api/router/brain/providers"),
  /** Tests, stores and selects the router's brain key. All Routing settings unlock only if a provider answers. */
  saveBrainKey: (key: string, provider?: string, everything?: boolean) => call<RouterView>("POST", "/api/router/brain", { key, provider, everything }),
  everythingOn: () => call<{ on: boolean }>("GET", "/api/router/everything"),
  turnEverythingOn: () => call<{ on: boolean }>("POST", "/api/router/everything"),
  clearBrainKey: () => call<RouterView>("DELETE", "/api/router/brain"),
  bridgeConfig: () => call<{ text: string }>("GET", "/api/bridge/config"),
  connectAllMcpApps: () => call<{ text: string }>("POST", "/api/bridge/connect-all"),
  workspaceBrowse: (path?: string) =>
    call<WorkspaceBrowseResponse>("GET", "/api/workspace/browse" + query({ path })),
  /** Opens the OS folder picker; resolves null when the user cancels. */
  workspacePick: (path?: string) =>
    call<WorkspacePickResponse>("POST", "/api/workspace/pick", path !== undefined ? { path } : {}),
  /** One folder of the project, for the Files panel (`path` is relative to the workspace). */
  workspaceTree: (path?: string, limit?: number) =>
    call<WorkspaceTreeResponse>("GET", "/api/workspace/tree" + query({ path, limit })),
  workspaceRead: (path: string) => call<WorkspaceReadResponse>("GET", "/api/workspace/read" + query({ path })),
  /** Opens the OS file manager at a file (selected) or a folder. */
  workspaceReveal: (path: string) => call<OkResponse>("POST", "/api/workspace/reveal", { path }),
  processes: () => call<BackgroundProcessesResponse>("GET", "/api/processes"),
  stopProcess: (id: string) => call<OkResponse>("POST", "/api/processes/" + encodeURIComponent(id) + "/stop"),
  cancelQueued: (id: string, queuedId: string) =>
    call<OkResponse>("DELETE", "/api/sessions/" + encodeURIComponent(id) + "/queue/" + encodeURIComponent(queuedId)),
  files: (q: string, limit = 20) =>
    call<WorkspaceFilesResponse>("GET", "/api/workspace/files" + query({ q, limit })),

  workspaceTrust: () => call<WorkspaceTrustResponse>("GET", "/api/workspace/trust"),
  trustWorkspace: (fingerprint: string) =>
    call<WorkspaceTrustResponse>("POST", "/api/workspace/trust", { fingerprint }),
  revokeWorkspaceTrust: () => call<WorkspaceTrustResponse>("DELETE", "/api/workspace/trust"),

  catalog: () => call<CatalogResponse>("GET", "/api/catalog"),

  providers: () => call<ProviderListResponse>("GET", "/api/providers"),
  testProvider: (id: string, body: ProviderTestBody = {}) =>
    call<ProviderTestResponse>("POST", "/api/providers/" + encodeURIComponent(id) + "/test", body),
  customProvider: (body: ProviderCustomBody) =>
    call<ProviderCustomResponse>("POST", "/api/providers/custom", body),
  providerDirectory: () => call<ProviderDirectoryResponse>("GET", "/api/providers/directory"),
  addProvider: (body: ProviderAddBody) => call<ProviderCustomResponse>("POST", "/api/providers", body),
  removeProvider: (id: string) => call<OkResponse>("DELETE", "/api/providers/" + encodeURIComponent(id)),

  outputStyles: () => call<OutputStylesResponse>("GET", "/api/output-styles"),
  lspServers: () => call<LspServersResponse>("GET", "/api/lsp"),
  memory: () => call<MemoryResponse>("GET", "/api/memory"),
  clearMemory: () => call<OkResponse>("DELETE", "/api/memory"),
  statusLine: (id: string) => call<StatusLineResponse>("GET", "/api/sessions/" + encodeURIComponent(id) + "/status-line"),
  schedules: () => call<SchedulesResponse>("GET", "/api/schedules"),
  tasks: (limit = 100) => call<TasksResponse>("GET", "/api/tasks" + query({ limit })),
  task: (id: string) => call<TaskDetailResponse>("GET", "/api/tasks/" + encodeURIComponent(id)),
  /** approve | resume | cancel a task (routes/tasks.ts): the answer says what changed (`started`, `unchanged`) and the status afterwards. */
  taskAction: (id: string, action: "approve" | "resume" | "cancel") =>
    call<{ taskId: string; status: string; started: boolean; unchanged: boolean; turnId: string | null; remaining: string[]; message: string }>("POST", "/api/tasks/" + encodeURIComponent(id) + "/" + action, {}),
  addSchedule: (body: ScheduleCreateBody) => call<ScheduleView>("POST", "/api/schedules", body),
  setScheduleEnabled: (id: string, enabled: boolean) => call<ScheduleView>("PATCH", "/api/schedules/" + encodeURIComponent(id), { enabled }),
  deleteSchedule: (id: string) => call<OkResponse>("DELETE", "/api/schedules/" + encodeURIComponent(id)),
  runSchedule: (id: string) => call<ScheduleView>("POST", "/api/schedules/" + encodeURIComponent(id) + "/run"),
  setPluginOptions: (name: string, values: Record<string, string>) =>
    call<OkResponse>("PUT", "/api/extensions/plugins/" + encodeURIComponent(name) + "/options", { values }),

  connectors: () => call<ConnectorsResponse>("GET", "/api/connectors"),
  addConnector: (body: ConnectorAddBody) => call<McpListResponse["servers"][number]>("POST", "/api/connectors", body),
  signOutMcp: (name: string) => call<OkResponse>("POST", "/api/mcp/" + encodeURIComponent(name) + "/sign-out"),
  saveMcpSecret: (keyId: string, value: string) => call<OkResponse>("PUT", "/api/mcp/secrets/" + encodeURIComponent(keyId), { value }),

  sessions: (workspace?: string) =>
    call<SessionListResponse>("GET", "/api/sessions" + query({ workspace })),
  createSession: (body: SessionCreateBody) =>
    call<SessionCreateResponse>("POST", "/api/sessions", body),
  session: (id: string) =>
    call<SessionDetailResponse>("GET", "/api/sessions/" + encodeURIComponent(id)),
  patchSession: (id: string, body: SessionPatchBody) =>
    call<OkResponse>("PATCH", "/api/sessions/" + encodeURIComponent(id), body),
  deleteSession: (id: string) =>
    call<OkResponse>("DELETE", "/api/sessions/" + encodeURIComponent(id)),
  fork: (id: string, fromMessageId: string) =>
    call<SessionForkResponse>("POST", "/api/sessions/" + encodeURIComponent(id) + "/fork", {
      fromMessageId,
    }),
  sendMessage: (id: string, body: SessionMessagesBody) =>
    call<SessionMessagesResponse>("POST", "/api/sessions/" + encodeURIComponent(id) + "/messages", body),
  /** Copies one File from the system picker into the session's workspace. */
  uploadFile: async (id: string, file: File): Promise<SessionUploadResponse> => {
    const path =
      "/api/sessions/" +
      encodeURIComponent(id) +
      "/uploads" +
      query({ name: file.name, type: file.type.startsWith("image/") ? "image" : "file" });
    let response: Response;
    try {
      response = await fetch(path, {
        method: "POST",
        headers: { accept: "application/json", "content-type": "application/octet-stream" },
        body: file,
      });
    } catch (cause) {
      throw new ApiError(0, "network.unreachable", notAnswering(cause));
    }
    return parseResponse<SessionUploadResponse>(response);
  },
  deleteUpload: (id: string, name: string) =>
    call<OkResponse>(
      "DELETE",
      "/api/sessions/" + encodeURIComponent(id) + "/uploads/" + encodeURIComponent(name),
    ),
  abort: (id: string) =>
    call<SessionAbortResponse>("POST", "/api/sessions/" + encodeURIComponent(id) + "/abort"),
  moveToBackground: (id: string) =>
    call<SessionBackgroundResponse>("POST", "/api/sessions/" + encodeURIComponent(id) + "/background"),
  sendNow: (id: string) =>
    call<SessionSendNowResponse>("POST", "/api/sessions/" + encodeURIComponent(id) + "/send-now"),
  compact: (id: string, body: SessionCompactBody = {}) =>
    call<SessionCompactResponse>("POST", "/api/sessions/" + encodeURIComponent(id) + "/compact", body),
  revert: (id: string, body: SessionRevertBody) =>
    call<SessionRevertResponse>("POST", "/api/sessions/" + encodeURIComponent(id) + "/revert", body),

  resolvePermission: (requestId: string, body: PermissionResolutionBody) =>
    call<PermissionResolutionResponse>(
      "POST",
      "/api/permissions/" + encodeURIComponent(requestId),
      body,
    ),
  resolveQuestion: (questionId: string, body: QuestionResolutionBody) =>
    call<QuestionResolutionResponse>(
      "POST",
      "/api/questions/" + encodeURIComponent(questionId),
      body,
    ),

  mcp: () => call<McpListResponse>("GET", "/api/mcp"),
  addMcp: (body: McpAddBody) => call<McpListResponse>("POST", "/api/mcp", body),
  restartMcp: (name: string) =>
    call<McpRestartResponse>("POST", "/api/mcp/" + encodeURIComponent(name) + "/restart"),
  deleteMcp: (name: string) => call<OkResponse>("DELETE", "/api/mcp/" + encodeURIComponent(name)),
  setMcpEnabled: (name: string, enabled: boolean) =>
    call<McpListResponse["servers"][number]>("PATCH", "/api/mcp/" + encodeURIComponent(name), { enabled }),

  vaultKeys: () => call<VaultListResponse>("GET", "/api/vault/keys"),
  writeVaultKey: (body: VaultKeyBody) => call<VaultWriteResponse>("POST", "/api/vault/keys", body),
  deleteVaultKey: (keyId: string) =>
    call<OkResponse>("DELETE", "/api/vault/keys/" + encodeURIComponent(keyId)),

  userSettings: () => call<{ settings: Record<string, unknown> }>("GET", "/api/settings?scope=user"),
  saveUserSettings: (settings: Record<string, unknown>) =>
    call<{ settings: Record<string, unknown> }>("PUT", "/api/settings?scope=user", { settings }),

  marketplaces: () => call<MarketplacesResponse>("GET", "/api/extensions/marketplaces"),
  addMarketplace: (source: string) => call<OkResponse>("POST", "/api/extensions/marketplaces", { source }),
  installFromMarketplace: (source: string) => call<PluginView>("POST", "/api/extensions/marketplaces/install", { source }),

  extensions: () => call<ExtensionsResponse>("GET", "/api/extensions"),
  extensionConfigFile: (family: ExtensionFamily) =>
    call<ExtensionConfigFileResponse>("POST", "/api/extensions/config-file", { family }),
  addSkill: (body: SkillCreateBody) => call<OkResponse>("POST", "/api/extensions/skills", body),
  deleteSkill: (id: string) =>
    call<OkResponse>("DELETE", "/api/extensions/skills/" + encodeURIComponent(id)),
  installPlugin: (source: string) => call<PluginView>("POST", "/api/extensions/plugins", { source }),
  setPluginEnabled: (name: string, enabled: boolean) =>
    call<OkResponse>("PATCH", "/api/extensions/plugins/" + encodeURIComponent(name), { enabled }),
  removePlugin: (name: string) =>
    call<OkResponse>("DELETE", "/api/extensions/plugins/" + encodeURIComponent(name)),
  addHook: (body: HookCreateBody) => call<OkResponse>("POST", "/api/extensions/hooks", body),
  deleteHook: (index: number) => call<OkResponse>("DELETE", "/api/extensions/hooks/" + index),
  claudeImportPreview: () => call<ClaudeImportPreviewView>("GET", "/api/extensions/import/claude"),
  claudeImport: (body: ClaudeImportBody) =>
    call<ClaudeImportReportView>("POST", "/api/extensions/import/claude", body),

  createTerminal: (cols: number, rows: number) =>
    call<TerminalCreateResponse>("POST", "/api/terminals", { cols, rows }),
  terminalInput: (id: string, data: string) =>
    call<OkResponse>("POST", "/api/terminals/" + encodeURIComponent(id) + "/input", { data }),
  terminalResize: (id: string, cols: number, rows: number) =>
    call<OkResponse>("POST", "/api/terminals/" + encodeURIComponent(id) + "/resize", { cols, rows }),
  closeTerminal: (id: string) =>
    call<OkResponse>("DELETE", "/api/terminals/" + encodeURIComponent(id)),

  // ---- Routing ----
  cliRouter: () => call<CliRouterView>("GET", "/api/router/cli"),
  retryConnections: () => call<OkResponse>("POST", "/api/router/connections/retry"),
  /** Without `confirm` only says what the test will spend; with it, allows the agent and tests it with small real prompts. */
  testConnection: (agentId: string, confirm: boolean) => call<{ needsConfirmation: boolean; text: string }>("POST", "/api/router/connections/test", { agentId, confirm }),
  clearCooldown: (key: string) => call<CliRouterView>("POST", "/api/router/cli/cooldown/clear", { key }),
  resetProfiles: () => call<RouterView>("DELETE", "/api/router/profiles"),
  importBenchmarks: (doc: unknown) => call<{ text: string }>("POST", "/api/router/benchmarks", doc),
  scanDesktopApps: () => call<OkResponse>("POST", "/api/router/scan"),
  testScannedApp: (id: string) => call<OkResponse>("POST", "/api/router/scan/test/" + encodeURIComponent(id)),
  addScanPath: (path: string) => call<OkResponse>("POST", "/api/router/scan/add", { path }),
  modelPool: () => call<ModelPoolView>("GET", "/api/router/pool"),
  refreshModelPool: () => call<ModelPoolView>("POST", "/api/router/pool/refresh"),
  testPoolModel: (key: string) => call<ModelPoolView>("POST", "/api/router/pool/test", { key }),
  allowPaidModels: (agentId: string, allow: boolean) => call<ModelPoolView>("POST", "/api/router/pool/paid", { agentId, allow }),
  setPoolBudget: (body: { probesPerAgentPerDay?: number; autoVerify?: boolean }) => call<ModelPoolView>("PUT", "/api/router/pool/settings", body),
  setAgentWindow: (agentId: string, minutes: number) => call<ModelPoolView>("PUT", "/api/router/pool/window", { agentId, minutes }),
  setLevelOverride: (key: string, level: string | null) => call<{ overrides: Record<string, string> }>("PUT", "/api/router/levels", { key, level }),
  ranking: (level: "easy" | "medium" | "hard") => call<RankingResponse>("GET", "/api/router/ranking" + query({ level })),
  desktop: () => call<DesktopView>("GET", "/api/router/desktop"),
  blockers: () => call<{ blockers: BlockerView[]; report: string }>("GET", "/api/router/blockers"),
  setDesktopConsent: (consent: boolean) => call<DesktopView>("PUT", "/api/router/desktop-consent", { consent }),
  setDesktopAllowed: (id: string, allowed: boolean) => call<DesktopView>("PUT", "/api/router/desktop/" + encodeURIComponent(id), { allowed }),
  connectDesktop: (id: string) => call<DesktopView>("POST", "/api/router/desktop/" + encodeURIComponent(id) + "/connect"),
  stopDesktop: (id: string) => call<DesktopView>("POST", "/api/router/desktop/" + encodeURIComponent(id) + "/stop"),
  desktopModels: (id: string) => call<DesktopView>("POST", "/api/router/desktop/" + encodeURIComponent(id) + "/models"),
  autopilot: () => call<AutopilotView>("GET", "/api/autopilot"),
  runAutopilot: () => call<AutopilotView>("POST", "/api/autopilot/run"),
  setAutopilotConsent: (desktop: boolean) => call<AutopilotView>("PUT", "/api/autopilot/consent", { desktop }),
  setAutopilotRestart: (restart: boolean) => call<AutopilotView>("PUT", "/api/autopilot/consent", { restart }),
  /** The switch for automatic connections; `effective` is false when HARNESS_AUTO_CONNECT=0 forces it off. */
  setup: () => call<SetupView>("GET", "/api/setup"),
  answerSetup: (choices: SetupChoices) => call<SetupView>("PUT", "/api/setup", choices),
  autoConnect: () => call<AutoConnectView>("GET", "/api/router/auto-connect"),
  setAutoConnect: (autoConnect: boolean) => call<AutoConnectView>("PUT", "/api/router/auto-connect", { autoConnect }),
  benchmarks: () => call<BenchmarksResponse>("GET", "/api/benchmarks"),
  refreshBenchmarks: (force = false) => call<unknown>("POST", "/api/benchmarks/refresh", force ? { force } : {}),
  runBenchmarks: (body: BenchmarkRunBody) => call<BenchmarkRunReport>("POST", "/api/benchmarks/run", body),
  openclaw: () => call<OpenClawView>("GET", "/api/openclaw"),
  saveOpenclaw: (body: OpenClawPutBody) => call<OpenClawView>("PUT", "/api/openclaw", body),
  checkOpenclaw: () => call<OpenClawView>("POST", "/api/openclaw/check"),
  inventory: () => call<InventoryReportView>("GET", "/api/inventory"),
  refreshInventory: () => call<InventoryReportView>("POST", "/api/inventory/refresh"),
  inventoryCandidates: () => call<InventoryCandidatesResponse>("GET", "/api/inventory/candidates"),
  outcomes: (limit = 200) => call<OutcomesResponse>("GET", "/api/outcomes" + query({ limit })),
  reliability: () => call<ReliabilityResponse>("GET", "/api/reliability"),
  performance: () => call<PerformanceResponse>("GET", "/api/performance"),

  browserStatus: () => call<BrowserStatusResponse>("GET", "/api/browser"),
  browserPrewarm: () => call<OkResponse>("POST", "/api/browser/prewarm"),
  browserResize: (width: number, height: number) =>
    call<OkResponse>("POST", "/api/browser/viewport", { width, height }),
  browserNavigate: (url: string) =>
    call<BrowserStatusResponse>("POST", "/api/browser/navigate", { url }),
  browserAction: (body: BrowserActionBody) =>
    call<BrowserStatusResponse>("POST", "/api/browser/action", body),
  browserSelect: (x: number, y: number) =>
    call<BrowserSelectionResponse>("POST", "/api/browser/select", { x, y }),
  browserNewTab: (url?: string) => call<BrowserStatusResponse>("POST", "/api/browser/tabs", url !== undefined ? { url } : {}),
  browserActivateTab: (id: string) => call<BrowserStatusResponse>("POST", "/api/browser/tabs/" + encodeURIComponent(id) + "/activate"),
  browserCloseTab: (id: string) => call<BrowserStatusResponse>("DELETE", "/api/browser/tabs/" + encodeURIComponent(id)),
  browserSearchState: () => call<BrowserSearchState>("GET", "/api/browser/search"),
  browserSetSearch: (body: { preferred?: string | null; disabled?: string[] }) => call<BrowserSearchState>("PUT", "/api/browser/search", body),
  browserResetSearchHealth: () => call<OkResponse>("DELETE", "/api/browser/search/health"),
  browserClearSelection: () => call<OkResponse>("DELETE", "/api/browser/selection"),
  browserPrompt: (instruction: string, includeImage?: boolean) =>
    call<BrowserPromptResponse>("POST", "/api/browser/selection/prompt", { instruction, ...(includeImage !== undefined ? { includeImage } : {}) }),
};
