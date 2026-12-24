/**
 * The Extensions menu, next to the context pill: one button opens the list of
 * extension families (MCP, Plugins, Skills, Connectors, Hooks, Language servers),
 * and pointing at a family opens its flyout beside it. Each entry keeps its own
 * status: a switch where the harness can persist it (MCP servers, plugins), a
 * remove action for the user's own entries (skills, hooks, connectors), and a
 * status dot for what is only reported. The footer reveals the family's
 * configuration file, opens the full Settings page, or starts an addition.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import type { ExtensionsResponse, ExtensionFamily } from "@harness-studio/shared";
import { api } from "../lib/api";
import { askConfirm } from "../lib/confirm";
import { errorText, useApp } from "../store/app";
import { Icon, type IconName } from "./icons";

type Family = ExtensionFamily;

interface FlyoutItem {
  id: string;
  label: string;
  /** dot colour: green connected/working, red error, amber needs sign-in, none = no dot */
  dot?: "ok" | "error" | "warn";
  /** right-side text: "Sign in" or a count */
  trailing?: string;
  /** open the service's sign-in page instead of Settings */
  signInUrl?: string;
  /** a persisted on/off state: the row shows a switch */
  enabled?: boolean;
  onToggle?: () => void;
  /** a destructive action for the user's own entries */
  onRemove?: () => void;
}

const FAMILIES: Array<{ id: Family; label: string; icon: IconName }> = [
  { id: "mcp", label: "MCP", icon: "plug" },
  { id: "plugins", label: "Plugins", icon: "puzzle" },
  { id: "skills", label: "Skills", icon: "sparkle" },
  { id: "connectors", label: "Connectors", icon: "globe" },
  { id: "hooks", label: "Hooks", icon: "bolt" },
  { id: "lsp", label: "Language servers", icon: "code" },
];

/** The section a family's rows live in; Settings shows them all on its Extensions page. */
const SETTINGS_SECTION: Record<Family, string> = {
  mcp: "extensions",
  plugins: "extensions",
  skills: "extensions",
  connectors: "extensions",
  hooks: "extensions",
  lsp: "extensions",
};

/** The element Settings should scroll to, and the first field an "Add" should focus. */
const ANCHOR: Record<Family, { section: string; add?: string }> = {
  mcp: { section: "mcp-section", add: "mcp-name" },
  plugins: { section: "plugins-section", add: "plugin-source" },
  skills: { section: "skills-section", add: "skill-name" },
  connectors: { section: "connectors-section", add: "connector-name" },
  hooks: { section: "hooks-section", add: "hook-command" },
  lsp: { section: "lsp-section", add: "lsp-refresh" },
};

const ADD_LABEL: Record<Family, string> = {
  mcp: "Add MCP server",
  plugins: "Add plugin",
  skills: "Add skill",
  connectors: "Add connector",
  hooks: "Add hook",
  lsp: "Add language server",
};

export function ExtensionsMenu() {
  const open = useApp((s) => s.extensionsMenuOpen);
  const setOpen = useApp((s) => s.setExtensionsMenuOpen);
  const openSettings = useApp((s) => s.openSettings);
  const toastNow = useApp((s) => s.toastNow);
  const mcpServers = useApp((s) => s.mcpServers);
  const refreshMcp = useApp((s) => s.refreshMcp);
  const [family, setFamily] = useState<Family | null>(null);
  const [extensions, setExtensions] = useState<ExtensionsResponse | null>(null);
  const [connectors, setConnectors] = useState<Array<{ id: string; name: string; added: boolean; status?: string; authUrl?: string }> | null>(null);
  const [lsp, setLsp] = useState<Array<{ id: string; available: boolean }> | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  // A flyout shown by hovering goes away when the pointer leaves the whole
  // menu; one the user clicked stays until they click again or go elsewhere.
  const [pinned, setPinned] = useState(false);
  const wrap = useRef<HTMLDivElement | null>(null);

  const loadExtensions = useCallback((): void => {
    void api.extensions().then(setExtensions).catch(() => setExtensions(null));
    void api
      .connectors()
      .then((r) => setConnectors(r.connectors.map((c) => ({ id: c.id, name: c.name, added: c.added, status: c.status, authUrl: c.authUrl }))))
      .catch(() => setConnectors([]));
    void api
      .lspServers()
      .then((r) => setLsp(r.servers.map((s) => ({ id: s.id, available: s.available }))))
      .catch(() => setLsp([]));
    void refreshMcp();
  }, [refreshMcp]);

  // The lists are read once per open; MCP comes from the store so it stays current.
  useEffect(() => {
    if (!open) {
      setFamily(null);
      setPinned(false);
      return;
    }
    loadExtensions();
  }, [open, loadExtensions]);

  /** Closes the menu and forgets which flyout was open. */
  const closeMenu = useCallback((): void => {
    setOpen(false);
    setFamily(null);
    setPinned(false);
  }, [setOpen]);

  // Click outside closes; Escape closes.
  useEffect(() => {
    if (!open) return;
    const onDown = (event: MouseEvent): void => {
      if (wrap.current !== null && !wrap.current.contains(event.target as Node)) closeMenu();
    };
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === "Escape") closeMenu();
    };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [open, closeMenu]);

  /** Runs one row action with a per-row busy guard; failures become a toast. */
  const run = (id: string, action: () => Promise<void>): void => {
    if (busy !== null) return;
    setBusy(id);
    action()
      .catch((error: unknown) => toastNow(errorText(error), "error"))
      .finally(() => setBusy(null));
  };

  const toggleMcp = (name: string, enabled: boolean): void =>
    run(name, async () => {
      await api.setMcpEnabled(name, enabled);
      await refreshMcp();
      loadExtensions();
      toastNow(name + (enabled ? " enabled" : " disabled"), "info");
    });

  const togglePlugin = (name: string, enabled: boolean): void =>
    run("plugin:" + name, async () => {
      await api.setPluginEnabled(name, enabled);
      await refreshMcp();
      loadExtensions();
      toastNow(name + (enabled ? " enabled" : " disabled"), "info");
    });

  const removeSkill = (id: string, name: string): void =>
    run("skill:" + id, async () => {
      if (!(await askConfirm({ title: "Remove skill", message: "Remove the skill “" + name + "”?", confirmLabel: "Remove", tone: "danger" }))) return;
      await api.deleteSkill(id);
      loadExtensions();
      toastNow("Skill removed", "info");
    });

  const removeHook = (index: number): void =>
    run("hook:" + index, async () => {
      if (!(await askConfirm({ title: "Remove hook", message: "Remove this hook?", confirmLabel: "Remove", tone: "danger" }))) return;
      await api.deleteHook(index);
      loadExtensions();
      toastNow("Hook removed", "info");
    });

  const removeConnector = (id: string, name: string): void =>
    run("connector:" + id, async () => {
      if (!(await askConfirm({ title: "Remove connector", message: "Remove " + name + "? Its tools stop working; you can add it again later.", confirmLabel: "Remove", tone: "danger" }))) return;
      await api.deleteMcp(id);
      await refreshMcp();
      loadExtensions();
      toastNow(name + " removed", "info");
    });

  /** The rows for one family, with the actions that family really supports. */
  const itemsFor = (id: Family): FlyoutItem[] => {
    switch (id) {
      case "mcp":
        return mcpServers.map((s) => ({
          id: s.name,
          label: s.name,
          dot: s.status === "disabled" ? undefined : s.status === "connected" ? "ok" : s.status === "error" ? "error" : "warn",
          ...(s.status === "needs_auth" ? { trailing: "Sign in", signInUrl: s.authUrl } : {}),
          ...(s.status === "needs_auth"
            ? {}
            : { enabled: s.status !== "disabled", onToggle: () => toggleMcp(s.name, s.status === "disabled") }),
        }));
      case "plugins":
        return (extensions?.plugins ?? []).map((p) => ({
          id: p.name,
          label: p.name,
          dot: p.enabled ? "ok" : undefined,
          enabled: p.enabled,
          onToggle: () => togglePlugin(p.name, !p.enabled),
        }));
      case "skills":
        return (extensions?.skills ?? []).map((s) => ({
          id: s.id,
          label: s.name,
          dot: "ok",
          ...(s.removable ? { onRemove: () => removeSkill(s.id, s.name) } : {}),
        }));
      case "connectors":
        return (connectors ?? []).map((c) => {
          if (c.added && c.status === "connected") return { id: c.id, label: c.name, dot: "ok" as const, onRemove: () => removeConnector(c.id, c.name) };
          if (c.added && c.status === "needs_auth") return { id: c.id, label: c.name, dot: "warn" as const, trailing: "Sign in", signInUrl: c.authUrl, onRemove: () => removeConnector(c.id, c.name) };
          if (c.added) return { id: c.id, label: c.name, dot: "error" as const, onRemove: () => removeConnector(c.id, c.name) };
          return { id: c.id, label: c.name };
        });
      case "hooks":
        return (extensions?.hooks ?? []).map((h, i) => ({
          id: String(i),
          label: h.command,
          dot: h.scope === "plugin" ? undefined : h.scope === "user" ? "ok" : "warn",
          trailing: h.event,
          ...(h.scope === "user" ? { onRemove: () => removeHook(i) } : {}),
        }));
      case "lsp":
        return (lsp ?? []).map((s) => ({ id: s.id, label: s.id, dot: s.available ? "ok" : "error" }));
    }
  };

  /** The count shown on the family row (MCP shows a dot when something needs attention). */
  const familyMeta = (id: Family): { count?: number; dot?: "ok" | "error" | "warn" } => {
    switch (id) {
      case "mcp": {
        const error = mcpServers.some((s) => s.status === "error");
        const warn = mcpServers.some((s) => s.status === "needs_auth");
        return { count: mcpServers.length, dot: error ? "error" : warn ? "warn" : mcpServers.length > 0 ? "ok" : undefined };
      }
      case "plugins":
        return { count: extensions?.plugins.length ?? 0 };
      case "skills":
        return { count: extensions?.skills.length ?? 0 };
      case "connectors": {
        const list = connectors ?? [];
        const error = list.some((c) => c.added && c.status !== undefined && c.status !== "connected" && c.status !== "needs_auth");
        return { count: list.filter((c) => c.added).length, dot: error ? "error" : list.some((c) => c.added) ? "ok" : undefined };
      }
      case "hooks":
        return { count: extensions?.hooks.length ?? 0 };
      case "lsp":
        return { count: (lsp ?? []).filter((s) => s.available).length };
    }
  };

  /** Opens Settings on the family, then scrolls to its section (and focuses its add field). */
  const openFamily = (id: Family, mode: "manage" | "add"): void => {
    setOpen(false);
    openSettings(SETTINGS_SECTION[id]);
    const anchor = ANCHOR[id];
    window.setTimeout(() => {
      const section = document.querySelector('[data-testid="' + anchor.section + '"]');
      section?.scrollIntoView({ block: "start", behavior: "smooth" });
      if (mode === "add" && anchor.add !== undefined) {
        (document.querySelector('[data-testid="' + anchor.add + '"]') as HTMLElement | null)?.focus();
      }
    }, 120);
  };

  /** Reveals the file that holds this family's settings, for editing by hand. */
  const revealConfig = (id: Family): void =>
    run("config:" + id, async () => {
      const result = await api.extensionConfigFile(id);
      toastNow("Opened " + result.path, "info");
      closeMenu();
    });

  const chooseRow = (item: FlyoutItem): void => {
    if (item.signInUrl !== undefined) {
      // Sign-in opens in the harness's own browser; the menu stays open so the user comes back to it.
      void api
        .browserNavigate(item.signInUrl)
        .then(() => {
          useApp.getState().setWorkPanel("browser");
          toastNow("Sign in in the Browser panel, then come back here.", "info");
        })
        .catch((error: unknown) => toastNow(errorText(error), "error"));
      return;
    }
    if (item.onToggle !== undefined) {
      item.onToggle();
    }
    // Rows with nothing to run are informational; the footer's Manage row opens Settings.
  };

  return (
    <div className="relative" ref={wrap}>
      <button
        type="button"
        onClick={() => (open ? closeMenu() : setOpen(true))}
        title="Extensions"
        aria-expanded={open}
        aria-haspopup="menu"
        className={
          "inline-flex h-6 items-center gap-1 rounded-sm border px-1.5 font-mono text-[10px] " +
          (open ? "border-line-strong bg-surface-3 text-fg" : "border-line bg-surface-2 text-muted hover:text-fg")
        }
        data-testid="extensions-button"
      >
        <Icon name="settings" size={11} />
      </button>

      {open && (
        <div className="hs-fade absolute right-0 top-7 z-40" data-testid="extensions-menu">
          {/*
            The flyout and the menu share one hover area, so the pointer can
            travel from a family row into the flyout (and across the gap)
            without the flyout closing under it.
          */}
          <div
            className="flex items-start"
            onMouseLeave={() => {
              if (!pinned) setFamily(null);
            }}
          >
            {/* The family's flyout: opens beside the menu, to its left, like the screenshot. */}
            {family !== null && (
              <div className="mr-1.5">
                <FamilyFlyout
                  family={family}
                  items={itemsFor(family)}
                  busy={busy}
                  onChoose={chooseRow}
                  onManage={() => openFamily(family, "manage")}
                  onAdd={() => openFamily(family, "add")}
                  onConfig={() => revealConfig(family)}
                />
              </div>
            )}

            <div className="w-56 rounded-lg border border-line-strong bg-surface p-1 shadow-2xl" role="menu">
              <div className="px-2.5 pb-1 pt-1.5 text-[12px] text-faint">Extensions</div>
              {FAMILIES.map((f) => {
                const meta = familyMeta(f.id);
                return (
                  <button
                    key={f.id}
                    type="button"
                    role="menuitem"
                    aria-haspopup="true"
                    aria-expanded={family === f.id}
                    onMouseEnter={() => setFamily(f.id)}
                    onClick={() => {
                      // Clicking pins the flyout open, so its rows can be reached.
                      if (family === f.id && pinned) {
                        setPinned(false);
                        setFamily(null);
                      } else {
                        setFamily(f.id);
                        setPinned(true);
                      }
                    }}
                    className={
                      "flex h-9 w-full items-center gap-2.5 rounded-md px-2.5 text-left text-[13px] " +
                      (family === f.id ? "bg-surface-3 text-fg" : "text-fg hover:bg-surface-2")
                    }
                    data-testid={"extensions-family-" + f.id}
                  >
                    <Icon name={f.icon} size={15} className="shrink-0 text-muted" />
                    <span className="min-w-0 flex-1 truncate">{f.label}</span>
                    {meta.dot === "error" && <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-danger" aria-hidden />}
                    {meta.dot === "warn" && <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-warn" aria-hidden />}
                    {meta.dot === "ok" && <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-ok" aria-hidden />}
                    {meta.count !== undefined && meta.count > 0 && (
                      <span className="shrink-0 font-mono text-[11px] text-faint tabular-nums">{meta.count}</span>
                    )}
                    <Icon name="chevron-right" size={12} className="shrink-0 text-faint" />
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

/** One family's panel: its entries with switches/removals, then the configuration and manage rows. */
function FamilyFlyout({
  family,
  items,
  busy,
  onChoose,
  onManage,
  onAdd,
  onConfig,
}: {
  family: Family;
  items: FlyoutItem[];
  busy: string | null;
  onChoose: (item: FlyoutItem) => void;
  onManage: () => void;
  onAdd: () => void;
  onConfig: () => void;
}) {
  const label = FAMILIES.find((f) => f.id === family)?.label ?? family;
  return (
    <div
      className="w-80 max-h-[70vh] overflow-hidden rounded-lg border border-line-strong bg-surface shadow-2xl"
      data-testid={"extensions-flyout-" + family}
    >
      <div className="hs-scroll max-h-[380px] overflow-y-auto rounded-t-lg p-1">
        {items.length === 0 && (
          <div className="px-3 py-4 text-center text-[11.5px] leading-5 text-faint">
            {family === "mcp"
              ? "No MCP servers. Add one below."
              : family === "lsp"
                ? "No language servers found."
                : family === "skills"
                  ? "No skills installed."
                  : "Nothing here yet."}
          </div>
        )}
        {items.map((item) => {
          const rowBusy = busy === item.id || busy === "plugin:" + item.id || busy === "skill:" + item.id || busy === "hook:" + item.id || busy === "connector:" + item.id;
          return (
            <div
              key={item.id}
              className="group flex h-9 items-center rounded-md px-2.5 hover:bg-surface-2"
              data-testid={"extensions-item-" + item.id}
            >
              <button
                type="button"
                onClick={() => onChoose(item)}
                className="flex min-w-0 flex-1 items-center gap-2.5 text-left text-[13px] text-fg disabled:opacity-50"
                disabled={busy !== null}
              >
                {item.dot !== undefined ? (
                  <span
                    className={
                      "h-1.5 w-1.5 shrink-0 rounded-full " +
                      (item.dot === "ok" ? "bg-ok" : item.dot === "error" ? "bg-danger" : "bg-warn")
                    }
                    aria-hidden
                  />
                ) : (
                  <span className="h-1.5 w-1.5 shrink-0" aria-hidden />
                )}
                <span className="min-w-0 flex-1 truncate">{item.label}</span>
                {item.trailing !== undefined && (
                  <span className="shrink-0 font-mono text-[11px] text-faint">{item.trailing}</span>
                )}
              </button>

              {item.enabled !== undefined && item.onToggle !== undefined && (
                <button
                  type="button"
                  role="switch"
                  aria-checked={item.enabled}
                  aria-label={item.label + (item.enabled ? " enabled" : " disabled")}
                  onClick={() => onChoose(item)}
                  disabled={busy !== null}
                  className={
                    "relative ml-2 inline-flex h-3.5 w-6 shrink-0 items-center rounded-full border transition disabled:opacity-50 " +
                    (item.enabled ? "border-ok/50 bg-ok/80" : "border-line-strong bg-surface-3")
                  }
                  data-testid={"extensions-toggle-" + item.id}
                >
                  <span
                    className={
                      "h-2.5 w-2.5 rounded-full bg-white shadow transition-transform " +
                      (item.enabled ? "translate-x-[10px]" : "translate-x-[1px]")
                    }
                  />
                </button>
              )}

              {item.onRemove !== undefined && (
                <button
                  type="button"
                  title={"Remove " + item.label}
                  aria-label={"Remove " + item.label}
                  onClick={item.onRemove}
                  disabled={busy !== null}
                  className="ml-1.5 hidden h-5 w-5 shrink-0 items-center justify-center rounded-sm text-faint hover:bg-surface-3 hover:text-danger group-hover:flex disabled:opacity-50"
                  data-testid={"extensions-remove-" + item.id}
                >
                  <Icon name="trash" size={11} />
                </button>
              )}
              {rowBusy && <span className="ml-1.5 h-2 w-2 shrink-0 animate-pulse rounded-full bg-accent" aria-hidden />}
            </div>
          );
        })}
      </div>

      <div className="border-t border-line p-1">
        <button
          type="button"
          onClick={onConfig}
          className="flex h-8 w-full items-center gap-2.5 rounded-md px-2.5 text-left text-[12.5px] text-fg hover:bg-surface-2"
          data-testid="extensions-config-file"
        >
          <Icon name="file" size={13} className="shrink-0 text-muted" />
          Configuration file
        </button>
        <button
          type="button"
          onClick={onManage}
          className="flex h-8 w-full items-center gap-2.5 rounded-md px-2.5 text-left text-[12.5px] text-fg hover:bg-surface-2"
          data-testid="extensions-manage"
        >
          <Icon name="settings" size={13} className="shrink-0 text-muted" />
          Manage {label}
        </button>
        {/* Language servers are found on the machine, not added by hand. */}
        {family !== "lsp" && (
          <button
            type="button"
            onClick={onAdd}
            className="flex h-8 w-full items-center gap-2.5 rounded-md px-2.5 text-left text-[12.5px] text-fg hover:bg-surface-2"
            data-testid="extensions-add"
          >
            <Icon name="plus" size={13} className="shrink-0 text-muted" />
            {ADD_LABEL[family]}
          </button>
        )}
      </div>
    </div>
  );
}
