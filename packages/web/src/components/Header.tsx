/**
 * Top bar: inline-editable title, workspace + branch badge, a compact context
 * usage meter (click for the Context panel), and the terminal/browser toggles.
 */
import { useState } from "react";
import { formatTokens, percent } from "../lib/format";
import { useApp } from "../store/app";
import { useSession } from "../store/session";
import { ExtensionsMenu } from "./ExtensionsMenu";
import { Icon } from "./icons";
import { IconButton } from "./primitives";
import { useNetworkState } from "../lib/network";
export function Header() {
  const railOpen = useApp((s) => s.railOpen);
  const toggleRail = useApp((s) => s.toggleRail);
  const toggleInspector = useApp((s) => s.toggleInspector);
  const providers = useApp((s) => s.providers);
  const workspace = useApp((s) => s.workspace);
  const workPanel = useApp((s) => s.workPanel);
  const setWorkPanel = useApp((s) => s.setWorkPanel);
  const trust = useApp((s) => s.trust);
  const setTrustDialogOpen = useApp((s) => s.setTrustDialogOpen);
  const setSettingsOpen = useApp((s) => s.setSettingsOpen);

  const detail = useSession((s) => s.detail);
  const contextBudget = useSession((s) => s.contextBudget);
  const connection = useSession((s) => s.connection);
  const network = useNetworkState();
  const setTitle = useSession((s) => s.setTitle);

  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");

  const provider = providers.find((p) => p.id === detail?.providerId);
  const model = provider?.models.find((m) => m.id === detail?.modelId);

  // A reading of 0 means the window is unknown, so the model's own window stands in.
  const contextWindow = contextBudget !== null && contextBudget.contextWindow > 0 ? contextBudget.contextWindow : model?.contextWindow ?? 0;
  // What the model holds now. The session's running token total is not that: it counts every request.
  const used = contextBudget?.estimatedTokens ?? 0;
  const pct = contextWindow > 0 ? percent(used, contextWindow) : 0;

  const commitTitle = (): void => {
    setEditing(false);
    const next = draft.trim();
    if (next !== "" && next !== detail?.title) void setTitle(next);
  };

  return (
    <header
      className="hs-glass relative z-10 flex h-12 shrink-0 items-center gap-2 border-b border-line px-2.5"
      data-testid="top-header"
    >
      {!railOpen && (
        <IconButton icon="panel-left" label="Show session rail (Ctrl+B)" onClick={toggleRail} data-testid="rail-open" />
      )}

      <div className="flex shrink-0 items-center gap-1.5 max-[520px]:hidden" data-testid="app-brand">
        <span className="hs-wordmark-bloom text-[12.5px] font-semibold tracking-tight text-fg max-[900px]:hidden">Harness-Studio</span>
        <span aria-hidden className="mx-1 h-4 w-px bg-line max-[900px]:hidden" />
      </div>

      <div className="min-w-0 flex-1">
        {editing ? (
          <input
            autoFocus
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            onBlur={commitTitle}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                commitTitle();
              } else if (event.key === "Escape") {
                event.preventDefault();
                setEditing(false);
              }
            }}
            className="w-full rounded-sm border border-line bg-surface-2 px-1.5 py-0.5 text-[13px] text-fg outline-none focus:border-accent"
            data-testid="title-input"
            aria-label="Session title"
          />
        ) : (
          <button
            type="button"
            onClick={() => {
              setDraft(detail?.title ?? "");
              setEditing(true);
            }}
            className="max-w-full truncate rounded-sm px-1 text-left text-[13px] font-medium text-fg hover:bg-surface-2"
            title="Rename session"
            data-testid="session-title"
          >
            {detail?.title ?? "Untitled session"}
          </button>
        )}
        <div className="flex items-center gap-1.5 truncate px-1 font-mono text-[10px] text-faint max-[720px]:hidden">
          <span className="truncate" title={workspace?.path}>
            {workspace?.path ?? ""}
          </span>
          {workspace?.gitBranch != null && (
            <span className="inline-flex items-center gap-0.5 text-muted">
              <Icon name="fork" size={9} />
              {workspace.gitBranch}
            </span>
          )}
          {workspace?.gitStatus !== null && workspace?.gitStatus !== undefined && (
            <span className="text-warn">±{workspace.gitStatus}</span>
          )}
        </div>
      </div>

      {(trust?.state === "untrusted" || trust?.state === "changed") && (
        <button
          type="button"
          onClick={() => setTrustDialogOpen(true)}
          className="inline-flex h-6 shrink-0 items-center gap-1 rounded-sm border border-warn/40 px-1.5 font-mono text-[10px] text-warn hover:bg-warn/10"
          title="This folder's hooks, MCP servers and rules are off. Click to review them."
          data-testid="trust-badge"
        >
          <Icon name="shield" size={10} />
          Restricted
        </button>
      )}

      {network !== "ok" && (
        <span
          className={
            "inline-flex h-6 shrink-0 items-center gap-1.5 rounded-full border px-2 font-mono text-[10px] " +
            (network === "offline"
              ? "border-danger/40 bg-danger/10 text-danger"
              : "border-warn/40 bg-warn/10 text-warn")
          }
          title={
            network === "offline"
              ? "The harness server is not answering. Work is paused until it returns."
              : "The harness server is answering slowly. Replies may take longer."
          }
          data-testid="network-badge"
          data-state={network}
        >
          <Icon name={network === "offline" ? "alert" : "loader"} size={11} className={network === "slow" ? "hs-spin" : undefined} />
          {network === "offline" ? "network error" : "network slow"}
        </span>
      )}

      {connection !== "open" && (
        <span
          className="inline-flex h-6 shrink-0 items-center gap-1.5 rounded-full border border-line bg-surface-2 px-2 font-mono text-[10px] text-muted"
          data-testid="connection-badge"
        >
          <Icon name="loader" size={11} className="hs-spin text-accent" />
          {connection === "connecting" ? "connecting" : "reconnecting"}
        </span>
      )}

      <button
        type="button"
        onClick={() => toggleInspector()}
        title="Context window usage — click for details"
        className="group flex items-center gap-1.5 rounded-sm border border-line bg-surface-2 px-1.5 py-0.5 font-mono text-[10px] text-muted hover:border-line-strong hover:text-fg"
        data-testid="usage-pill"
      >
        <span className="relative h-1 w-12 overflow-hidden rounded-full bg-surface-3">
          <span
            className={
              "absolute inset-y-0 left-0 rounded-full " +
              (pct > 85 ? "bg-danger" : pct > 65 ? "bg-warn" : "bg-accent")
            }
            style={{ width: Math.max(2, pct) + "%" }}
          />
        </span>
        <span className="tabular-nums">{pct}%</span>
        <span className="hidden tabular-nums text-faint min-[760px]:inline">
          {formatTokens(used)}
          {contextWindow > 0 ? " / " + formatTokens(contextWindow) : ""}
        </span>
      </button>

      <ExtensionsMenu />

      <IconButton
        icon="settings"
        label="Settings"
        onClick={() => setSettingsOpen(true)}
        data-testid="open-settings"
      />

      <IconButton
        icon="folder"
        label="Toggle project files"
        active={workPanel === "files"}
        onClick={() => setWorkPanel(workPanel === "files" ? null : "files")}
        data-testid="toggle-files"
      />
      <IconButton
        icon="terminal"
        label="Toggle terminal (Ctrl+`)"
        active={workPanel === "terminal"}
        onClick={() => setWorkPanel(workPanel === "terminal" ? null : "terminal")}
        data-testid="toggle-terminal"
      />
      <IconButton
        icon="globe"
        label="Toggle browser"
        active={workPanel === "browser"}
        onClick={() => setWorkPanel(workPanel === "browser" ? null : "browser")}
        data-testid="toggle-browser"
      />
    </header>
  );
}
