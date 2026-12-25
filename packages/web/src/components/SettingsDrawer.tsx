/**
 * Settings drawer: appearance, provider credentials (vault), and MCP servers.
 * Keys are written straight to the vault and never echoed back.
 */
import { useEffect, useState } from "react";
import type { LspServersResponse } from "@harness-studio/shared";
import { api } from "../lib/api";
import { errorText, THEMES, useApp, type Theme } from "../store/app";
import { ConnectorsSection, ProviderDirectorySection } from "./AddSections";
import { ContextField } from "./ContextDialog";
import { PermissionsField } from "./SetupDialog";
import { DesktopControlField, HooksSection, ImportSection, PluginsSection, SkillsSection } from "./ExtensionSections";
import { GlobalHomeField, MemoryField, OutputStyleField, SchedulesSection, ShortcutsField } from "./FeatureSections";
import { Icon } from "./icons";
import { Badge, Divider, Skeleton } from "./primitives";
import { RoutingSection } from "./routing/RoutingSection";

type Section = "appearance" | "router" | "providers" | "schedules" | "import" | "extensions";

export function SettingsDrawer() {
  const open = useApp((s) => s.settingsOpen);
  const setOpen = useApp((s) => s.setSettingsOpen);
  const requestedSection = useApp((s) => s.settingsSection);
  const theme = useApp((s) => s.theme);
  const setTheme = useApp((s) => s.setTheme);
  const density = useApp((s) => s.density);
  const setDensity = useApp((s) => s.setDensity);
  const providers = useApp((s) => s.providers);
  const providersLoaded = useApp((s) => s.providersLoaded);
  const mcpLoaded = useApp((s) => s.mcpLoaded);
  const refreshProviders = useApp((s) => s.refreshProviders);
  const mcpServers = useApp((s) => s.mcpServers);
  const refreshMcp = useApp((s) => s.refreshMcp);
  const toastNow = useApp((s) => s.toastNow);
  const trust = useApp((s) => s.trust);
  const revokeTrust = useApp((s) => s.revokeTrust);
  const setTrustDialogOpen = useApp((s) => s.setTrustDialogOpen);
  const [section, setSection] = useState<Section>("appearance");

  // The Context panel opens one of the extension pages directly.
  useEffect(() => {
    if (open && requestedSection !== null) setSection(asSection(requestedSection));
  }, [open, requestedSection]);

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === "Escape") setOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, setOpen]);

  // A sign-in finishes in another tab, so keep looking until it comes through.
  const waitingForServer = open && mcpServers.some((s) => s.status === "needs_auth" || s.status === "connecting");
  useEffect(() => {
    if (!waitingForServer) return;
    const timer = window.setInterval(() => void refreshMcp(), 2000);
    return () => window.clearInterval(timer);
  }, [waitingForServer, refreshMcp]);

  if (!open) return null;

  return (
    <div
      className="hs-fade fixed inset-0 z-40 flex items-center justify-center bg-[var(--hs-overlay)] p-3"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) setOpen(false);
      }}
      data-testid="settings-drawer"
      role="dialog"
      aria-modal="true"
      aria-label="Settings"
    >
      <div className="hs-scale-in flex h-[min(720px,88vh)] w-full max-w-3xl overflow-hidden rounded-xl border border-line-strong bg-surface shadow-2xl">
        <aside className="flex w-44 shrink-0 flex-col border-r border-line bg-surface-2/60">
          <div className="flex h-12 items-center gap-2 px-3">
            <span className="inline-flex h-6 w-6 items-center justify-center rounded-md border border-line bg-surface text-fg">
              <Icon name="settings" size={13} />
            </span>
            <span className="text-[13px] font-semibold tracking-tight">Settings</span>
          </div>
          <nav className="hs-scroll flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto px-1.5 pb-3">
            {NAV.map((item) => (
              <button
                key={item.id}
                type="button"
                onClick={() => setSection(item.id)}
                className={
                  "flex h-7 items-center gap-2 rounded-md px-2 text-left text-[12px] " +
                  (section === item.id ? "bg-surface-3 text-fg" : "text-muted hover:bg-surface-2 hover:text-fg")
                }
                aria-current={section === item.id ? "page" : undefined}
                data-testid={"settings-tab-" + item.id}
              >
                <Icon name={item.icon} size={13} />
                {item.label}
              </button>
            ))}
          </nav>
          <p className="border-t border-line px-3 py-2 text-[10px] leading-4 text-faint">
            Loopback only. Keys stay in the OS key store.
          </p>
        </aside>

        <div className="flex min-w-0 flex-1 flex-col">
          <div className="flex h-12 shrink-0 items-center gap-2 border-b border-line px-4">
            <span className="text-[13px] font-semibold text-fg">{titleOf(section)}</span>
            <span className="truncate text-[11px] text-faint">{HINT_OF[section]}</span>
            <button
              type="button"
              onClick={() => setOpen(false)}
              className="ml-auto text-faint hover:text-fg"
              aria-label="Close settings"
              data-testid="settings-close"
            >
              <Icon name="x" size={15} />
            </button>
          </div>

          <div className="hs-scroll min-h-0 flex-1 overflow-y-auto p-4">
            {section === "appearance" && (
              <div className="flex flex-col gap-4">
                <div>
                  <h3 className="mb-2 text-[12px] font-medium text-fg">Theme</h3>
                  <div className="grid grid-cols-2 gap-2">
                    {THEMES.map((option) => (
                      <button
                        key={option.id}
                        type="button"
                        onClick={() => setTheme(option.id)}
                        className={
                          "group flex items-center gap-2.5 rounded-lg border p-2 text-left transition " +
                          (theme === option.id
                            ? "border-accent/60 bg-surface-2 ring-1 ring-accent/30"
                            : "border-line bg-surface-2/40 hover:border-line-strong")
                        }
                        data-testid={"theme-" + option.id}
                      >
                        <ThemeSwatch id={option.id} />
                        <span className="min-w-0">
                          <span className="block text-[12px] font-medium text-fg">{option.label}</span>
                          <span className="block truncate text-[10.5px] text-faint">{option.hint}</span>
                        </span>
                        {theme === option.id && <Icon name="check" size={13} className="ml-auto text-accent" />}
                      </button>
                    ))}
                  </div>
                </div>

                <Field label="Density">
                  <div className="flex gap-1">
                    {(["compact", "comfortable"] as const).map((option) => (
                      <button
                        key={option}
                        type="button"
                        onClick={() => setDensity(option)}
                        className={
                          "h-7 rounded-md border px-2.5 text-[11px] capitalize " +
                          (density === option
                            ? "border-accent/50 bg-surface-2 text-fg"
                            : "border-line text-muted hover:text-fg")
                        }
                      >
                        {option}
                      </button>
                    ))}
                  </div>
                </Field>

                <Divider />
                <OutputStyleField />
                <MemoryField />
                <PermissionsField />
                <DesktopControlField />
                <ShortcutsField />
                <GlobalHomeField />
                <Field label="Context size of this project">
                  <ContextField />
                </Field>
                {trust !== null && trust.state !== "not_needed" && (
                  <Field label="This folder">
                    {trust.state === "trusted" ? (
                      <button
                        type="button"
                        onClick={() => void revokeTrust()}
                        className="h-7 rounded-md border border-line px-2 text-[11px] text-muted hover:text-fg"
                        data-testid="trust-revoke"
                      >
                        Trusted · Revoke
                      </button>
                    ) : (
                      <button
                        type="button"
                        onClick={() => {
                          setOpen(false);
                          setTrustDialogOpen(true);
                        }}
                        className="h-7 rounded-md border border-warn/40 px-2 text-[11px] text-fg hover:bg-warn/10"
                      >
                        Restricted · Review
                      </button>
                    )}
                  </Field>
                )}
                <Divider />
                <p className="text-[11px] leading-5 text-faint">
                  Harness-Studio binds to loopback only. API keys live in the OS credential store
                  (encrypted-file fallback) and are never written to the database, logs, or session
                  transcripts.
                </p>
              </div>
            )}

            {section === "providers" && (
              <div className="flex flex-col gap-2">
                {!providersLoaded && <Skeleton label="Reading your providers…" rows={4} testId="providers-skeleton" />}
                {providers.map((provider) => (
                  <ProviderRow
                    key={provider.id}
                    id={provider.id}
                    displayName={provider.displayName}
                    status={provider.status}
                    keyHint={provider.keyHint}
                    onChanged={() => void refreshProviders()}
                    onToast={toastNow}
                  />
                ))}
                <ProviderDirectorySection onChanged={() => void refreshProviders()} />
              </div>
            )}

            {section === "extensions" && (
              <div className="flex flex-col gap-6">
                <ConnectorsSection onChanged={() => void refreshMcp()} />
                {!mcpLoaded && <Skeleton label="Reading your MCP servers…" rows={3} testId="mcp-skeleton" />}
                {mcpLoaded && <McpSection servers={mcpServers} onChanged={() => void refreshMcp()} onToast={toastNow} />}
                <LspSection />
                <SkillsSection />
                <PluginsSection />
                <HooksSection />
              </div>
            )}

            {section === "schedules" && <SchedulesSection />}
            {section === "router" && <RoutingSection />}
            {section === "import" && <ImportSection onImported={() => void refreshMcp()} />}
          </div>
        </div>
      </div>
    </div>
  );
}

const SECTIONS: Section[] = ["appearance", "providers", "router", "schedules", "import", "extensions"];
const NAV: Array<{ id: Section; label: string; icon: "sparkle" | "target" | "brain" | "clock" | "download" | "plug" }> = [
  { id: "appearance", label: "General", icon: "sparkle" },
  { id: "providers", label: "Providers", icon: "brain" },
  { id: "router", label: "Routing", icon: "target" },
  { id: "schedules", label: "Schedules", icon: "clock" },
  { id: "import", label: "Import", icon: "download" },
  { id: "extensions", label: "Extensions", icon: "plug" },
];

const HINT_OF: Record<Section, string> = {
  appearance: "Looks, writing style, notes, shortcuts and where your data lives",
  router: "Which model answers, and when it moves on",
  providers: "Keys for the model providers you use",
  schedules: "Recurring jobs",
  import: "Bring settings across from another tool",
  extensions: "Connectors, MCP servers, skills, plugins, hooks and language servers",
};

function asSection(value: string): Section {
  // The Context panel's shortcuts now land on the one Extensions page that holds them all.
  if (["connectors", "mcp", "lsp", "skills", "plugins", "hooks"].includes(value)) return "extensions";
  return (SECTIONS as string[]).includes(value) ? (value as Section) : "appearance";
}

function titleOf(section: Section): string {
  return NAV.find((item) => item.id === section)?.label ?? section.charAt(0).toUpperCase() + section.slice(1);
}

/** A small live preview of one theme: canvas, surface, line and accent. */
const SWATCH: Record<Theme, { canvas: string; surface: string; accent: string }> = {
  dark: { canvas: "#08080a", surface: "#161618", accent: "#8ab4ff" },
  dim: { canvas: "#12151a", surface: "#1e232b", accent: "#7dd3fc" },
  light: { canvas: "#f7f7f8", surface: "#e9e9ec", accent: "#3b62d9" },
  sand: { canvas: "#faf7f1", surface: "#ece3d4", accent: "#b45309" },
};

function ThemeSwatch({ id }: { id: Theme }) {
  const colors = SWATCH[id];
  return (
    <span
      aria-hidden
      className="grid h-8 w-8 shrink-0 grid-rows-2 gap-0.5 overflow-hidden rounded-md border border-line p-0.5"
      style={{ background: colors.canvas }}
      data-swatch={id}
    >
      <span className="rounded-sm" style={{ background: colors.surface }} />
      <span className="flex items-center gap-0.5">
        <span className="h-full flex-1 rounded-sm" style={{ background: colors.surface }} />
        <span className="h-full w-1.5 rounded-sm" style={{ background: colors.accent }} />
      </span>
    </span>
  );
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-2">
      <span className="text-[12px] text-muted">{label}</span>
      {children}
    </div>
  );
}

function ProviderRow({
  id,
  displayName,
  status,
  keyHint,
  onChanged,
  onToast,
}: {
  id: string;
  displayName: string;
  status: "connected" | "error" | "unconfigured" | "offline";
  keyHint: string | null;
  onChanged: () => void;
  onToast: (text: string, tone?: "info" | "warn" | "error") => void;
}) {
  const [secret, setSecret] = useState("");
  const [busy, setBusy] = useState(false);

  const save = async (): Promise<void> => {
    if (secret.trim() === "") return;
    setBusy(true);
    try {
      await api.writeVaultKey({ keyId: "provider:" + id, secret: secret.trim() });
      setSecret("");
      // A saved key is only useful if the provider accepts it, so check right away.
      const result = await api.testProvider(id, {});
      onToast(
        result.ok
          ? displayName + " key saved and accepted"
          : displayName + " key saved but rejected" + (result.error !== undefined ? ": " + result.error : ""),
        result.ok ? "info" : "error",
      );
      onChanged();
    } catch (error) {
      onToast(errorText(error), "error");
    } finally {
      setBusy(false);
    }
  };

  const test = async (): Promise<void> => {
    setBusy(true);
    try {
      const result = await api.testProvider(id, {});
      onToast(
        displayName + (result.ok ? " connection ok" : " connection failed" + (result.error !== undefined ? ": " + result.error : "")),
        result.ok ? "info" : "error",
      );
      onChanged();
    } catch (error) {
      onToast(errorText(error), "error");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="rounded-sm border border-line bg-surface-2/50 p-1.5" data-testid={"provider-row-" + id}>
      <div className="flex items-center gap-1.5">
        <span className="font-mono text-[12px] text-fg">{displayName}</span>
        <Badge tone={status === "connected" ? "ok" : status === "error" ? "danger" : status === "offline" ? "neutral" : "warn"}>
          {status === "unconfigured" ? "no key" : status === "offline" ? "not running" : status}
        </Badge>
        {keyHint !== null && <span className="font-mono text-[10px] text-faint">{keyHint}</span>}
        <button
          type="button"
          onClick={() => void test()}
          disabled={busy}
          className="ml-auto font-mono text-[10px] text-muted hover:text-fg disabled:opacity-40"
        >
          test
        </button>
      </div>
      <div className="mt-1 flex items-center gap-1">
        <input
          type="password"
          value={secret}
          onChange={(event) => setSecret(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") void save();
          }}
          placeholder={id === "ollama" ? "no key needed" : "API key…"}
          disabled={id === "ollama"}
          className="h-6 min-w-0 flex-1 rounded-sm border border-line bg-surface px-1.5 font-mono text-[11px] text-fg outline-none focus:border-accent disabled:opacity-50"
          data-testid={"provider-key-" + id}
        />
        <button
          type="button"
          onClick={() => void save()}
          disabled={busy || secret.trim() === ""}
          className="h-6 rounded-sm border border-line bg-surface px-2 text-[11px] text-muted hover:text-fg disabled:opacity-40"
          data-testid={"provider-save-" + id}
        >
          Save
        </button>
      </div>
    </div>
  );
}

/** The vault key a server is waiting for, read from its connection error. */
function missingSecret(error: string | undefined): string | null {
  return /secret not available in vault: ([A-Za-z0-9_-]+)/.exec(error ?? "")?.[1] ?? null;
}

/** Lets the user supply a token a server asks for, right where the error is shown. */
function MissingSecretField({
  keyId,
  serverName,
  onSaved,
  onToast,
}: {
  keyId: string;
  serverName: string;
  onSaved: () => void;
  onToast: (text: string, tone?: "info" | "warn" | "error") => void;
}) {
  const [value, setValue] = useState("");
  const save = (): void => {
    api
      .saveMcpSecret(keyId, value.trim())
      .then(() => api.restartMcp(serverName))
      .then(() => {
        setValue("");
        onToast("Saved. " + serverName + " is reconnecting.", "info");
        onSaved();
      })
      .catch((error: unknown) => onToast(errorText(error), "error"));
  };
  return (
    <div className="mt-1 flex gap-1">
      <input
        type="password"
        value={value}
        onChange={(event) => setValue(event.target.value)}
        placeholder={keyId}
        aria-label={"Value for " + keyId}
        className="h-6 min-w-0 flex-1 rounded-sm border border-line bg-surface px-1.5 font-mono text-[11px] text-fg outline-none focus:border-accent"
        data-testid={"mcp-secret-" + keyId}
      />
      <button
        type="button"
        onClick={save}
        disabled={value.trim() === ""}
        className="h-6 rounded-sm border border-line bg-surface-2 px-2 text-[11px] text-muted hover:text-fg disabled:opacity-40"
      >
        Save
      </button>
    </div>
  );
}

function McpSection({
  servers,
  onChanged,
  onToast,
}: {
  servers: Array<{ name: string; type: string; status: string; tools: Array<{ name: string }>; error?: string; authUrl?: string }>;
  onChanged: () => void;
  onToast: (text: string, tone?: "info" | "warn" | "error") => void;
}) {
  const [name, setName] = useState("");
  const [command, setCommand] = useState("");
  const [secrets, setSecrets] = useState("");
  const [busy, setBusy] = useState(false);

  const add = async (): Promise<void> => {
    if (name.trim() === "" || command.trim() === "") return;
    setBusy(true);
    try {
      const target = command.trim();
      const secretEnv = Object.fromEntries(
        secrets
          .split(/\r?\n/)
          .map((line) => /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.+?)\s*$/.exec(line))
          .flatMap((m) => (m !== null ? [[m[1] as string, m[2] as string]] : [])),
      );
      if (/^https?:\/\//i.test(target)) {
        await api.addMcp({ name: name.trim(), type: "streamable-http", url: target });
      } else {
        const [program = "", ...args] = target.split(/\s+/);
        await api.addMcp({
          name: name.trim(),
          type: "stdio",
          command: program,
          ...(args.length > 0 ? { args } : {}),
          ...(Object.keys(secretEnv).length > 0 ? { secretEnv } : {}),
        });
      }
      setName("");
      setCommand("");
      setSecrets("");
      onToast("MCP server added", "info");
      onChanged();
    } catch (error) {
      onToast(errorText(error), "error");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-col gap-2" data-testid="mcp-section">
      {servers.length === 0 && (
        <div className="text-[11px] text-faint">No MCP servers configured.</div>
      )}
      {servers.map((server) => (
        <div key={server.name} className="rounded-sm border border-line bg-surface-2/50 p-1.5">
          <div className="flex items-center gap-1.5">
            <span className="font-mono text-[12px] text-fg">{server.name}</span>
            <Badge
              tone={
                server.status === "connected"
                  ? "ok"
                  : server.status === "error"
                    ? "danger"
                    : "warn"
              }
            >
              {server.status}
            </Badge>
            <span className="font-mono text-[10px] text-faint">
              {server.tools.length} tools · {server.type}
            </span>
            {server.authUrl !== undefined && (
              <button
                type="button"
                onClick={() => useApp.getState().setConnecting({ id: server.name, name: server.name, added: true })}
                className="ml-auto whitespace-nowrap font-mono text-[10px] text-accent hover:underline"
                data-testid={"mcp-sign-in-" + server.name}
              >
                sign in
              </button>
            )}
            <button
              type="button"
              onClick={() => {
                void api
                  .restartMcp(server.name)
                  .then(() => {
                    onToast(server.name + " restarted", "info");
                    onChanged();
                  })
                  .catch((error: unknown) => onToast(errorText(error), "error"));
              }}
              className={(server.authUrl === undefined ? "ml-auto " : "") + "font-mono text-[10px] text-muted hover:text-fg"}
            >
              restart
            </button>
            <button
              type="button"
              onClick={() => {
                void api
                  .deleteMcp(server.name)
                  .then(() => {
                    onToast(server.name + " removed", "info");
                    onChanged();
                  })
                  .catch((error: unknown) => onToast(errorText(error), "error"));
              }}
              className="font-mono text-[10px] text-muted hover:text-fg"
            >
              remove
            </button>
          </div>
          {server.error !== undefined && (
            <div className={"mt-0.5 font-mono text-[10px] " + (server.status === "needs_auth" ? "text-muted" : "text-fg")}>{server.error}</div>
          )}
          {missingSecret(server.error) !== null && (
            <MissingSecretField keyId={missingSecret(server.error) as string} serverName={server.name} onSaved={onChanged} onToast={onToast} />
          )}
        </div>
      ))}

      <Divider />
      <div className="flex flex-col gap-1">
        <input
          value={name}
          onChange={(event) => setName(event.target.value)}
          placeholder="server name"
          className="h-6 rounded-sm border border-line bg-surface px-1.5 font-mono text-[11px] text-fg outline-none focus:border-accent"
          data-testid="mcp-name"
        />
        <input
          value={command}
          onChange={(event) => setCommand(event.target.value)}
          placeholder="command (npx -y some-mcp-server) or https:// URL"
          className="h-6 rounded-sm border border-line bg-surface px-1.5 font-mono text-[11px] text-fg outline-none focus:border-accent"
          data-testid="mcp-command"
        />
        {!/^https?:\/\//i.test(command.trim()) && (
          <textarea
            value={secrets}
            onChange={(event) => setSecrets(event.target.value)}
            placeholder={"Tokens it needs, one per line: GITHUB_TOKEN=abc123\nKept in your credential store, not in a file."}
            aria-label="Tokens the server needs"
            rows={2}
            className="hs-scroll w-full resize-y rounded-sm border border-line bg-surface p-1.5 font-mono text-[11px] text-fg outline-none focus:border-accent"
            data-testid="mcp-secrets"
          />
        )}
        <button
          type="button"
          onClick={() => void add()}
          disabled={busy || name.trim() === "" || command.trim() === ""}
          className="h-6 rounded-sm border border-line bg-surface-2 text-[11px] text-muted hover:text-fg disabled:opacity-40"
          data-testid="mcp-add"
        >
          Add server
        </button>
      </div>
    </div>
  );
}

/**
 * Language servers the Lsp tool can use here. A server that is not installed is
 * listed with the command that installs it instead of being hidden.
 */
function LspSection() {
  const [data, setData] = useState<LspServersResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const refresh = async (): Promise<void> => {
    setLoading(true);
    setError(null);
    try {
      setData(await api.lspServers());
    } catch (e) {
      setError(errorText(e));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void refresh();
  }, []);

  return (
    <div className="flex flex-col gap-2" data-testid="lsp-section">
      <p className="text-[11px] leading-4 text-muted">
        The <span className="font-mono">Lsp</span> tool asks these servers for diagnostics, hover, definitions,
        references and workspace symbols. Nothing starts until the agent uses it.
      </p>
      <div className="flex items-center justify-between">
        <span className="text-[11px] text-faint">
          {data === null ? "Checking…" : data.servers.filter((server) => server.available).length + " of " + data.servers.length + " installed"}
        </span>
        <button
          type="button"
          onClick={() => void refresh()}
          disabled={loading}
          className="h-6 rounded-sm border border-line bg-surface-2 px-2 text-[11px] text-muted hover:text-fg disabled:opacity-40"
          data-testid="lsp-refresh"
        >
          {loading ? "Checking…" : "Recheck"}
        </button>
      </div>
      {error !== null && <div className="text-[11px] text-fg">{error}</div>}
      {data === null && error === null && <Skeleton label="Looking for language servers…" rows={4} testId="lsp-skeleton" />}
      {(data?.warnings ?? []).map((warning, index) => (
        <div key={index} className="break-all rounded-sm border border-warn/40 px-1.5 py-1 text-[11px] text-fg">
          {warning}
        </div>
      ))}
      <div className="flex flex-col gap-1">
        {(data?.servers ?? []).map((server) => (
          <div key={server.id} className="rounded-sm border border-line bg-surface-2/50 p-1.5" data-testid={"lsp-server-" + server.id}>
            <div className="flex items-center gap-1.5">
              <span className="font-mono text-[12px] text-fg">{server.id}</span>
              <Badge tone={server.available ? "ok" : "warn"}>{server.available ? "installed" : "not found"}</Badge>
              <Badge tone="neutral">{server.source}</Badge>
              <span className="ml-auto font-mono text-[10px] text-faint">{server.extensions.join(" ")}</span>
            </div>
            <div className="mt-0.5 break-all font-mono text-[11px] text-muted">{server.command}</div>
            {!server.available && server.install !== undefined && (
              <div className="mt-0.5 break-all text-[11px] text-faint">Install: <span className="font-mono">{server.install}</span></div>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}
