/**
 * Application-level state: providers, catalog, workspace, session list, shell
 * chrome and transient toasts. Session contents live in `store/session.ts`.
 */
import { create } from "zustand";
import type {
  CatalogResponse,
  HealthResponse,
  McpListResponse,
  ProviderListResponse,
  SessionListResponse,
  WorkspaceGetResponse,
} from "@harness-studio/shared";
import type { WorkspaceTrustResponse } from "@harness-studio/shared";
import { api, ApiError } from "../lib/api";
import type { ConnectTarget } from "../lib/connect-target";
import { setConfirmHandler, type ConfirmOptions } from "../lib/confirm";

/** True when at least one provider row is connected and usable as a router brain (excludes router/local/ollama/lmstudio/llama.cpp). */
export function hasUsableRouterKey(providers: ProviderView[]): boolean {
  return providers.some((p) => p.status === "connected" && p.id !== "router" && p.id !== "local" && p.id !== "ollama" && p.id !== "lmstudio" && p.id !== "llama.cpp");
}

export type ProviderView = ProviderListResponse["providers"][number];
export type SessionSummary = SessionListResponse["sessions"][number];
export type WorkspaceView = WorkspaceGetResponse;
export type CatalogView = CatalogResponse;
export type McpServerView = McpListResponse["servers"][number];
export type HealthView = HealthResponse;
export type Theme = "dark" | "light" | "dim" | "sand";
export type Density = "compact" | "comfortable";

/** Every look the Appearance page offers. */
export const THEMES: Array<{ id: Theme; label: string; hint: string }> = [
  { id: "dark", label: "Midnight", hint: "Near-black, cool blue accent" },
  { id: "dim", label: "Graphite", hint: "Soft slate, sky accent" },
  { id: "light", label: "Paper", hint: "Bright white, deep blue accent" },
  { id: "sand", label: "Sand", hint: "Warm paper, amber accent" },
];
export type ToastTone = "info" | "warn" | "error";

export interface Toast {
  id: number;
  text: string;
  tone: ToastTone;
}

/** An in-app confirmation, used everywhere the app used to call window.confirm. */
export interface ConfirmRequest {
  id: number;
  title: string;
  message: string;
  confirmLabel: string;
  cancelLabel: string;
  tone: "default" | "danger";
  resolve: (ok: boolean) => void;
}


/** Text another panel (for example the Browser) wants appended to the composer. */
export interface ComposerInsert {
  id: number;
  text: string;
  /** Images to attach with it, such as a marked-up browser screenshot. */
  files?: File[];
}

export type WorkPanelTab = "terminal" | "browser" | "files";

const TRUST_DISMISSED_KEY = "vel.trust-dismissed";

function trustDismissed(fingerprint: string | null): boolean {
  if (fingerprint === null) return false;
  try {
    return localStorage.getItem(TRUST_DISMISSED_KEY + "." + fingerprint) !== null;
  } catch {
    return false;
  }
}

function rememberTrustDismissed(fingerprint: string | null): void {
  if (fingerprint === null) return;
  try {
    localStorage.setItem(TRUST_DISMISSED_KEY + "." + fingerprint, "1");
  } catch {
    /* the prompt simply returns next time */
  }
}

const THEME_KEY = "hs.theme";
const DENSITY_KEY = "hs.density";

let toastSeq = 0;
let confirmSeq = 0;
let composerSeq = 0;
/** The provider list being read now. */
let providersPending: Promise<void> = Promise.resolve();
let toastTimer: ReturnType<typeof setTimeout> | null = null;

export function errorText(error: unknown): string {
  if (error instanceof ApiError) return error.message;
  return error instanceof Error ? error.message : String(error);
}

/** One the user has set up wins, then one running locally, then Anthropic, whose models are always listed. */
export function pickDefaultProvider(providers: ProviderView[]): ProviderView | null {
  // The Universal Router is a choice the user makes in the picker, never the automatic default.
  const withModels = providers.filter((p) => p.id !== "router" && p.models.some((m) => !m.id.endsWith("/*")));
  return (
    withModels.find((p) => p.keyHint !== null && p.status === "connected") ??
    withModels.find((p) => p.status === "connected") ??
    withModels.find((p) => p.id === "anthropic") ??
    withModels[0] ??
    null
  );
}

/** Models listed beside chat models that cannot do an agent's work: speech, pictures, safety filters, embeddings. */
const NOT_FOR_CHAT = /whisper|orpheus|(?:^|[-/_])(?:tts|stt|asr|audio|speech|embed\w*|rerank\w*|moderation|guard|safeguard|image|imagen|video|ocr|translate)(?:[-/_.:]|$)/i;
/** The agent's instructions and tools alone take more than a smaller context holds. */
const MIN_CONTEXT = 32_000;

const doesWork = (m: { id: string; contextWindow: number }): boolean => !NOT_FOR_CHAT.test(m.id) && (m.contextWindow <= 0 || m.contextWindow >= MIN_CONTEXT);

/** The provider's first free model when it lists any, so a new key works without credits; only models that can do an agent's work. */
export function pickDefaultModel(provider: ProviderView): string | null {
  const listed = provider.models.filter((m) => !m.id.endsWith("/*") && m.supportsTools !== false);
  const able = listed.filter(doesWork);
  const usable = able.length > 0 ? able : listed;
  const free = usable.find((m) => /\(free\)\s*$/i.test(m.displayName ?? ""));
  return free?.id ?? usable[0]?.id ?? provider.models[0]?.id ?? null;
}

const LAST_MODEL_KEY = "hs.lastModel";

/** Keeps the model the user picked, so the next new session starts on it. */
export function rememberModel(providerId: string, modelId: string): void {
  try {
    localStorage.setItem(LAST_MODEL_KEY, JSON.stringify({ providerId, modelId }));
  } catch { /* private window: the default is used */ }
}

/** What a new session starts on: the user's own last pick while it is still offered, else what their latest chat runs on, else the default above. */
export function newSessionModel(providers: ProviderView[], sessions: ReadonlyArray<{ providerId: string | null; modelId: string | null; updatedAt: number }> = []): { providerId?: string; modelId?: string } {
  try {
    const last = JSON.parse(localStorage.getItem(LAST_MODEL_KEY) ?? "null") as { providerId?: unknown; modelId?: unknown } | null;
    const provider = providers.find((p) => p.id === last?.providerId);
    if (provider !== undefined && typeof last?.modelId === "string" && provider.models.some((m) => m.id === last.modelId)) return { providerId: provider.id, modelId: last.modelId };
  } catch { /* nothing kept */ }
  const latest = [...sessions].sort((a, b) => b.updatedAt - a.updatedAt)[0];
  if (latest?.providerId != null && latest.modelId != null && providers.some((p) => p.id === latest.providerId && p.status !== "unconfigured" && p.models.some((m) => m.id === latest.modelId && doesWork(m)))) return { providerId: latest.providerId, modelId: latest.modelId };
  const provider = pickDefaultProvider(providers);
  const modelId = provider !== null ? pickDefaultModel(provider) : null;
  return { ...(provider !== null ? { providerId: provider.id } : {}), ...(modelId !== null ? { modelId } : {}) };
}

export function hashSessionId(): string | null {
  const match = /^#\/s\/([^/?#]+)/.exec(window.location.hash);
  return match?.[1] === undefined ? null : decodeURIComponent(match[1]);
}

function writeHash(id: string | null): void {
  const next = id === null ? "#/" : "#/s/" + encodeURIComponent(id);
  if (window.location.hash === next) return;
  try {
    window.history.replaceState(null, "", next);
  } catch {
    window.location.hash = next;
  }
}

function applyTheme(theme: Theme): void {
  document.documentElement.dataset.theme = theme;
}

function applyDensity(density: Density): void {
  document.documentElement.dataset.density = density;
}

interface AppState {
  booted: boolean;
  bootError: string | null;
  health: HealthView | null;
  providers: ProviderView[];
  /** False until the first provider list (and MCP list, session list) arrived: panels show a loading state, not "none". */
  providersLoaded: boolean;
  providersLoading: boolean;
  mcpLoaded: boolean;
  sessionsLoaded: boolean;
  catalog: CatalogView | null;
  workspace: WorkspaceView | null;
  mcpServers: McpServerView[];
  sessions: SessionSummary[];
  activeSessionId: string | null;
  /** A session is being created on the server; the shell shows a preparing state. */
  sessionCreating: boolean;
  theme: Theme;
  density: Density;
  railOpen: boolean;
  inspectorOpen: boolean;
  settingsOpen: boolean;
  /** Which Settings page to open; set when a Context-panel extension button is used. */
  settingsSection: string | null;
  workspaceDialogOpen: boolean;
  modelPickerOpen: boolean;
  workPanel: WorkPanelTab | null;
  toast: Toast | null;
  confirm: ConfirmRequest | null;
  composerInsert: ComposerInsert | null;
  trust: WorkspaceTrustResponse | null;
  trustDialogOpen: boolean;

  setWorkPanel: (tab: WorkPanelTab | null) => void;
  insertIntoComposer: (text: string, files?: File[]) => void;
  clearComposerInsert: () => void;
  refreshTrust: () => Promise<void>;
  setTrustDialogOpen: (open: boolean) => void;
  grantTrust: () => Promise<void>;
  revokeTrust: () => Promise<void>;
  /** "Keep restricted": remembered for these exact settings, on this browser. */
  dismissTrust: () => void;
  init: () => Promise<void>;
  refreshSessions: () => Promise<void>;
  refreshWorkspace: () => Promise<void>;
  refreshProviders: () => Promise<void>;
  /** Reads whether the router has a brain key yet; a missing key locks Routing and asks for it. */
  refreshRouterLock: () => Promise<void>;
  refreshMcp: () => Promise<void>;
  selectSession: (id: string | null) => void;
  /** With a name, the session runs in a new git worktree on its own branch. */
  newSession: (worktree?: string) => Promise<void>;
  deleteSession: (id: string) => Promise<void>;
  /** "missing" means the folder doesn't exist and `create` wasn't set. */
  switchWorkspace: (path: string, create?: boolean) => Promise<"ok" | "missing" | "failed">;
  /** The context size of the open project. */
  setProjectContext: (contextWindow: number) => Promise<void>;
  setTheme: (theme: Theme) => void;
  toggleTheme: () => void;
  setDensity: (density: Density) => void;
  toggleRail: () => void;
  toggleInspector: () => void;
  setSettingsOpen: (open: boolean) => void;
  /** Opens Settings straight to one page (used by the Context panel). */
  openSettings: (section?: string) => void;
  setInspectorOpen: (open: boolean) => void;
  setWorkspaceDialogOpen: (open: boolean) => void;
  setModelPickerOpen: (open: boolean) => void;
  /** The header Extensions menu (MCP, plugins, skills, …) and its flyouts. */
  extensionsMenuOpen: boolean;
  setExtensionsMenuOpen: (open: boolean) => void;
  /** First-run: one API key for the Universal Router (replaces Qwen Code routing). */
  routerKeyDialogOpen: boolean;
  /** The first-start page: "first" when it still has to be answered, "review" when opened from Settings. */
  setupOpen: "first" | "review" | null;
  /** The list of apps the harness may use, opened by the user. */
  appUseOpen: boolean;
  setAppUseOpen: (open: boolean) => void;
  setSetupOpen: (open: "first" | "review" | null) => void;
  setRouterKeyDialogOpen: (open: boolean) => void;
  /** The service whose authorization step is open. */
  connecting: ConnectTarget | null;
  setConnecting: (target: ConnectTarget | null) => void;
  /** True when no usable model key exists: the Universal Router is locked and the dialog cannot be dismissed. */
  routerLocked: boolean;
  setRouterLocked: (locked: boolean) => void;
  toastNow: (text: string, tone?: ToastTone) => void;
  dismissToast: () => void;
  /** Resolves true when the person presses the confirm button. */
  askConfirm: (options: ConfirmOptions) => Promise<boolean>;
  resolveConfirm: (ok: boolean) => void;}

/** Too narrow for side columns beside the chat (the same width the layout's styles use). */
const narrowScreen = (): boolean => typeof window !== "undefined" && window.matchMedia?.("(max-width: 720px)").matches === true;

export const useApp = create<AppState>()((set, get) => ({
  booted: false,
  bootError: null,
  health: null,
  providers: [],
  providersLoaded: false,
  providersLoading: false,
  mcpLoaded: false,
  sessionsLoaded: false,
  catalog: null,
  workspace: null,
  mcpServers: [],
  sessions: [],
  activeSessionId: null,
  sessionCreating: false,
  theme: "dark",
  density: "compact",
  // Both side columns start closed on a phone-width screen. The Context panel also starts
  // closed on a wide screen: it opens over the chat when the user clicks its button.
  railOpen: !narrowScreen(),
  inspectorOpen: false,
  settingsOpen: false,
  settingsSection: null,
  workspaceDialogOpen: false,
  modelPickerOpen: false,
  extensionsMenuOpen: false,
  routerKeyDialogOpen: false,
  connecting: null,
  setupOpen: null,
  appUseOpen: false,
  routerLocked: false,
  workPanel: null,
  toast: null,
  confirm: null,
  composerInsert: null,
  trust: null,
  trustDialogOpen: false,

  setWorkPanel(tab) {
    set({ workPanel: tab });
  },

  insertIntoComposer(text, files) {
    const value = text.trim();
    if (value === "" && (files === undefined || files.length === 0)) return;
    set({ composerInsert: { id: ++composerSeq, text: value, ...(files !== undefined && files.length > 0 ? { files } : {}) } });
  },

  clearComposerInsert() {
    set({ composerInsert: null });
  },

  async refreshTrust() {
    try {
      const trust = await api.workspaceTrust();
      const needsDecision = trust.state === "untrusted" || trust.state === "changed";
      set({ trust, trustDialogOpen: needsDecision && !trustDismissed(trust.fingerprint) });
    } catch (error) {
      get().toastNow(errorText(error), "error");
    }
  },

  setTrustDialogOpen(open) {
    set({ trustDialogOpen: open });
  },

  async grantTrust() {
    const fingerprint = get().trust?.fingerprint;
    if (fingerprint == null) return;
    try {
      const trust = await api.trustWorkspace(fingerprint);
      set({ trust, trustDialogOpen: false });
      get().toastNow("Folder trusted", "info");
      await Promise.all([get().refreshProviders(), get().refreshMcp()]);
    } catch (error) {
      // The files changed after they were shown: show the new contents instead.
      get().toastNow(errorText(error), "error");
      await get().refreshTrust();
    }
  },

  async revokeTrust() {
    try {
      const trust = await api.revokeWorkspaceTrust();
      rememberTrustDismissed(trust.fingerprint);
      set({ trust, trustDialogOpen: false });
      get().toastNow("Folder no longer trusted", "info");
      await Promise.all([get().refreshProviders(), get().refreshMcp()]);
    } catch (error) {
      get().toastNow(errorText(error), "error");
    }
  },

  dismissTrust() {
    rememberTrustDismissed(get().trust?.fingerprint ?? null);
    set({ trustDialogOpen: false });
  },

  async init() {
    const storedTheme = localStorage.getItem(THEME_KEY);
    const theme: Theme = storedTheme === "light" || storedTheme === "dim" || storedTheme === "sand" ? storedTheme : "dark";
    const storedDensity = localStorage.getItem(DENSITY_KEY);
    const density: Density = storedDensity === "comfortable" ? "comfortable" : "compact";
    applyTheme(theme);
    applyDensity(density);
    set({ theme, density });

    // The shell needs only these: it is shown as soon as they are here. Provider lists (read live from each
    // provider) and MCP servers can take a while, so they arrive behind it.
    try {
      const [health, workspace, setup] = await Promise.all([api.health(), api.workspace(), api.setup().catch(() => null)]);
      set({ health, workspace, booted: true, bootError: null, ...(setup?.pending === true ? { setupOpen: "first" as const } : {}) });
    } catch (error) {
      set({ bootError: errorText(error), booted: false });
      return;
    }
    // The command catalog is large and only the message box reads it: it arrives behind the shell.
    void api.catalog().then((catalog) => set({ catalog })).catch((error: unknown) => get().toastNow(errorText(error), "error"));
    const providersRead = get().refreshProviders();
    void get().refreshMcp();
    await get().refreshTrust();
    await get().refreshSessions();
    await get().refreshRouterLock();
    void providersRead;

    const fromHash = hashSessionId();
    const sessions = get().sessions;
    const active = fromHash !== null && sessions.some((s) => s.id === fromHash)
      ? fromHash
      : sessions[0]?.id ?? null;

    if (active !== null) {
      get().selectSession(active);
    } else {
      await get().newSession();
    }
  },

  async refreshSessions() {
    try {
      const response = await api.sessions();
      const sessions = [...response.sessions].sort((a, b) => b.updatedAt - a.updatedAt);
      set({ sessions, sessionsLoaded: true });
    } catch (error) {
      set({ sessionsLoaded: true, toast: { id: ++toastSeq, text: errorText(error), tone: "error" } });
    }
  },

  async refreshWorkspace() {
    try {
      set({ workspace: await api.workspace() });
    } catch (error) {
      get().toastNow(errorText(error), "error");
    }
  },

  refreshProviders() {
    set({ providersLoading: true });
    providersPending = api.providers().then(
      (response) => {
        set({ providers: response.providers, providersLoaded: true, providersLoading: false });
        // The router's lock is about its brain key, not about any provider key being present.
        void get().refreshRouterLock();
      },
      (error: unknown) => {
        set({ providersLoaded: true, providersLoading: false });
        get().toastNow(errorText(error), "error");
      },
    );
    return providersPending;
  },

  async refreshRouterLock() {
    try {
      const view = await api.router();
      const locked = view.brainLocked === true || view.brainProvider === null;
      set({ routerLocked: locked });
    } catch {
      // The router endpoint is unreachable: keep the previous answer rather than guessing.
    }
  },

  async refreshMcp() {
    try {
      const response = await api.mcp();
      set({ mcpServers: response.servers, mcpLoaded: true });
    } catch (error) {
      set({ mcpLoaded: true });
      get().toastNow(errorText(error), "error");
    }
  },

  selectSession(id) {
    set({ activeSessionId: id, ...(narrowScreen() ? { railOpen: false } : {}) });
    writeHash(id);
  },

  async newSession(worktree) {
    const workspace = get().workspace;
    if (workspace === null) return;
    set({ sessionCreating: true });
    // Asked for before the first provider list arrived: wait for it, so the session starts on a real model.
    if (!get().providersLoaded) await providersPending;
    // Settings may have changed since the last check, e.g. after a `git pull`.
    void get().refreshTrust();
    try {
      const created = await api.createSession({
        workspacePath: workspace.path,
        ...newSessionModel(get().providers, get().sessions),
        ...(worktree !== undefined ? { worktree } : {}),
      });
      await get().refreshSessions();
      get().selectSession(created.id);
    } catch (error) {
      get().toastNow(errorText(error), "error");
    } finally {
      set({ sessionCreating: false });
    }
  },

  async deleteSession(id) {
    try {
      await api.deleteSession(id);
      const remaining = get().sessions.filter((s) => s.id !== id);
      set({ sessions: remaining });
      if (get().activeSessionId === id) {
        const next = remaining[0]?.id ?? null;
        get().selectSession(next);
        // Deleting the last session returns to the home page; it never silently starts a new one.
      }
      await get().refreshSessions();
    } catch (error) {
      get().toastNow(errorText(error), "error");
    }
  },

  async setProjectContext(contextWindow) {
    try {
      set({ workspace: await api.setProjectContext(contextWindow) });
      void get().refreshProviders();
    } catch (error) {
      get().toastNow(errorText(error), "error");
    }
  },

  async switchWorkspace(path, create = false) {
    try {
      const workspace = await api.setWorkspace(path, create);
      set({ workspace, workspaceDialogOpen: false, sessions: [], sessionsLoaded: false, activeSessionId: null });
      await Promise.all([get().refreshTrust(), get().refreshProviders(), get().refreshMcp()]);
      await get().refreshSessions();
      const first = get().sessions[0]?.id ?? null;
      if (first !== null) get().selectSession(first);
      else await get().newSession();
      get().toastNow("Now working in " + workspace.path, "info");
      return "ok";
    } catch (error) {
      if (error instanceof ApiError && error.code === "workspace.not_found") return "missing";
      get().toastNow(errorText(error), "error");
      return "failed";
    }
  },

  setTheme(theme) {
    localStorage.setItem(THEME_KEY, theme);
    applyTheme(theme);
    set({ theme });
  },

  toggleTheme() {
    get().setTheme(get().theme === "dark" ? "light" : "dark");
  },

  setDensity(density) {
    localStorage.setItem(DENSITY_KEY, density);
    applyDensity(density);
    set({ density });
  },

  toggleRail: () => set((s) => ({ railOpen: !s.railOpen, ...(!s.railOpen && narrowScreen() ? { inspectorOpen: false } : {}) })),
  // The right column holds one thing at a time: the terminal/browser panel or
  // the todo/file inspector. This button always brings the inspector forward.
  toggleInspector: () =>
    set((s) =>
      s.workPanel !== null ? { workPanel: null, inspectorOpen: true } : { inspectorOpen: !s.inspectorOpen, ...(!s.inspectorOpen && narrowScreen() ? { railOpen: false } : {}) },
    ),
  setSettingsOpen: (open) => set({ settingsOpen: open }),
  openSettings: (section) => set({ settingsOpen: true, settingsSection: section ?? null }),
  setInspectorOpen: (open) => set({ inspectorOpen: open }),
  setWorkspaceDialogOpen: (open) => set({ workspaceDialogOpen: open }),
  setModelPickerOpen: (open) => set({ modelPickerOpen: open }),
  setExtensionsMenuOpen: (open) => set({ extensionsMenuOpen: open }),
  setRouterKeyDialogOpen: (open) => set({ routerKeyDialogOpen: open }),
  setConnecting: (target) => set({ connecting: target }),
  setSetupOpen: (open) => set({ setupOpen: open }),
  setAppUseOpen: (open) => set({ appUseOpen: open }),
  setRouterLocked: (locked) => set({ routerLocked: locked }),

  toastNow(text, tone = "info") {
    const toast: Toast = { id: ++toastSeq, text, tone };
    set({ toast });
    if (toastTimer !== null) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      if (get().toast?.id === toast.id) set({ toast: null });
    }, 5_000);
  },

  dismissToast() {
    if (toastTimer !== null) clearTimeout(toastTimer);
    toastTimer = null;
    set({ toast: null });
  },

  askConfirm(options) {
    // One at a time: a second request declines the first and takes its place.
    get().resolveConfirm(false);
    return new Promise<boolean>((resolve) => {
      set({
        confirm: {
          id: ++confirmSeq,
          title: options.title ?? "Confirm",
          message: options.message,
          confirmLabel: options.confirmLabel ?? "Continue",
          cancelLabel: options.cancelLabel ?? "Cancel",
          tone: options.tone ?? "default",
          resolve,
        },
      });
    });
  },

  resolveConfirm(ok) {
    const current = get().confirm;
    if (current === null) return;
    set({ confirm: null });
    current.resolve(ok);
  },
}));

// The API layer asks through lib/confirm so it never has to import this store.
setConfirmHandler((options) => useApp.getState().askConfirm(options));
