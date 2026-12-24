/**
 * Left rail: workspace switcher, `+ New Session`, grouped history with running
 * spinner + fork/delete actions, and the Settings footer (MCP lives inside Settings) (master §11.1).
 */
import { useMemo, useState } from "react";
import { api } from "../lib/api";
import { basename, dayBucket, relativeTime } from "../lib/format";
import { errorText, useApp, type SessionSummary } from "../store/app";
import { useSession } from "../store/session";
import { Icon } from "./icons";
import { IconButton, Spinner, Skeleton } from "./primitives";

const GROUPS = ["Today", "Yesterday", "Older"] as const;

/** Starts a session in its own git worktree, so its changes stay on a separate branch. */
function WorktreeButton() {
  const newSession = useApp((s) => s.newSession);
  const [name, setName] = useState<string | null>(null);

  if (name === null) {
    return (
      <button type="button" onClick={() => setName("")} className="text-left font-mono text-[10px] text-faint hover:text-fg" data-testid="new-worktree">
        + in a new git worktree
      </button>
    );
  }
  const clean = name.trim();
  return (
    <input
      autoFocus
      value={name}
      onChange={(event) => setName(event.target.value)}
      onBlur={() => setName(null)}
      onKeyDown={(event) => {
        if (event.key === "Escape") setName(null);
        if (event.key === "Enter" && clean !== "") {
          void newSession(clean);
          setName(null);
        }
      }}
      placeholder="Branch name, then Enter"
      aria-label="Worktree name"
      className="h-6 w-full rounded-sm border border-line bg-surface px-1.5 font-mono text-[11px] text-fg outline-none focus:border-accent"
      data-testid="new-worktree-name"
    />
  );
}

export function SessionRail({ collapsed = false }: { collapsed?: boolean }) {
  const sessions = useApp((s) => s.sessions);
  const sessionsLoaded = useApp((s) => s.sessionsLoaded);
  const activeSessionId = useApp((s) => s.activeSessionId);
  const workspace = useApp((s) => s.workspace);
  const selectSession = useApp((s) => s.selectSession);
  const newSession = useApp((s) => s.newSession);
  const deleteSession = useApp((s) => s.deleteSession);
  const setSettingsOpen = useApp((s) => s.setSettingsOpen);
  const setWorkspaceDialogOpen = useApp((s) => s.setWorkspaceDialogOpen);
  const refreshSessions = useApp((s) => s.refreshSessions);
  const toastNow = useApp((s) => s.toastNow);
  const sessionCreating = useApp((s) => s.sessionCreating);
  const switchWorkspace = useApp((s) => s.switchWorkspace);

  const busyId = useSession((s) => (s.busy ? s.id : null));
  const [renaming, setRenaming] = useState<{ id: string; title: string } | null>(null);
  const [pickingProject, setPickingProject] = useState(false);

  /** New project: the OS file manager picks the folder, then the workspace switches to it. */
  const pickProject = async (): Promise<void> => {
    setPickingProject(true);
    try {
      const picked = await api.workspacePick(workspace?.path);
      if (picked.path === null) return;
      const outcome = await switchWorkspace(picked.path);
      if (outcome === "missing") toastNow("That folder no longer exists", "warn");
      if (outcome === "failed") toastNow("Couldn't open that folder", "error");
    } catch (error) {
      toastNow(errorText(error), "error");
    } finally {
      setPickingProject(false);
    }
  };

  const commitRename = async (): Promise<void> => {
    const edit = renaming;
    setRenaming(null);
    if (edit === null || edit.title.trim() === "") return;
    try {
      if (useSession.getState().id === edit.id) await useSession.getState().setTitle(edit.title);
      else await api.patchSession(edit.id, { title: edit.title.trim() });
      await refreshSessions();
    } catch (error) {
      toastNow(errorText(error), "error");
    }
  };

  const grouped = useMemo(() => {
    const buckets: Record<string, SessionSummary[]> = { Today: [], Yesterday: [], Older: [] };
    for (const session of sessions) buckets[dayBucket(session.updatedAt)]?.push(session);
    return buckets;
  }, [sessions]);

  const forkLast = async (session: SessionSummary): Promise<void> => {
    try {
      const detail = await api.session(session.id);
      const target = [...detail.messages].reverse().find((m) => m.role === "user");
      if (target === undefined) {
        toastNow("Nothing to fork yet", "warn");
        return;
      }
      const created = await api.fork(session.id, target.id);
      await refreshSessions();
      selectSession(created.id);
    } catch (error) {
      toastNow(errorText(error), "error");
    }
  };

  return (
    <aside
      className="flex h-full flex-col border-r border-line bg-surface/95 transition-all duration-200"
      style={{ width: collapsed ? 48 : 264 }}
      data-testid="session-rail"
    >
      <div className="flex flex-col gap-1.5 border-b border-line p-2.5">
        <button
          type="button"
          onClick={() => setWorkspaceDialogOpen(true)}
          className="group flex w-full items-start gap-2 rounded-md px-1.5 py-1 text-left transition-colors hover:bg-surface-2"
          data-testid="workspace-switcher"
          title={workspace?.path ?? "Choose workspace"}
        >
          <span className="mt-0.5 text-faint transition-colors group-hover:text-muted shrink-0">
            <Icon name="folder" size={14} />
          </span>
          {!collapsed && (
            <>
              <span className="min-w-0 flex-1">
                <span className="block truncate text-[13px] font-medium text-fg" data-testid="workspace-name">
                  {workspace === null ? "…" : basename(workspace.path)}
                </span>
                <span className="flex items-center gap-1.5 text-[11px] text-faint">
                  {workspace?.gitBranch !== null && workspace?.gitBranch !== undefined ? (
                    <span className="inline-flex items-center gap-0.5">
                      <Icon name="fork" size={10} />
                      {workspace.gitBranch}
                    </span>
                  ) : (
                    <span>no git</span>
                  )}
                  {workspace?.agentsMd === true && <span>AGENTS.md</span>}
                </span>
              </span>
            </>
          )}
          <span className="mt-0.5 text-faint transition-colors group-hover:text-muted shrink-0">
            <Icon name="chevrons-up-down" size={12} />
          </span>
        </button>

        <button
          type="button"
          onClick={() => void newSession()}
          aria-busy={sessionCreating}
          className="hs-lift group relative flex h-8 items-center justify-center gap-1.5 overflow-hidden rounded-md border border-line-strong/80 bg-surface-2 text-[12px] text-fg hover:border-accent/60 hover:bg-surface-3"
          data-testid="new-session"
        >
          {sessionCreating ? (
            <span className="text-accent">
              <Spinner size={12} />
            </span>
          ) : (
            <Icon name="plus" size={13} />
          )}
          {!collapsed && (
            <span className={sessionCreating ? "hs-dots" : ""}>{sessionCreating ? "Preparing session" : "New Session"}</span>
          )}
          {!sessionCreating && !collapsed && <span className="ml-1 text-[10px] text-faint">Ctrl+N</span>}
        </button>
        {!collapsed && <WorktreeButton />}
        {!collapsed && (
          <button
            type="button"
            onClick={() => void pickProject()}
            disabled={pickingProject}
            className="text-left font-mono text-[10px] text-faint hover:text-fg disabled:opacity-60"
            data-testid="new-project"
          >
            {pickingProject ? "waiting for the file manager…" : "+ New project"}
          </button>
        )}
      </div>

      <div className="hs-scroll min-h-0 flex-1 overflow-y-auto px-1.5 py-2">
        {sessions.length === 0 &&
          (sessionsLoaded ? (
            !collapsed && <div className="px-2 py-3 text-[12px] text-faint">No sessions in this workspace yet.</div>
          ) : (
            <div className="px-2 py-2">
              <Skeleton label="Loading sessions…" rows={4} testId="rail-skeleton" />
            </div>
          ))}
        {GROUPS.map((group) => {
          const items = grouped[group] ?? [];
          if (items.length === 0) return null;
          return (
            <section key={group} className="mb-2">
              {!collapsed && (
                <h2 className="px-1.5 pb-1 pt-1 font-mono text-[10px] uppercase tracking-wider text-faint">
                  {group}
                </h2>
              )}
              <ul className="flex flex-col gap-0.5">
                {items.map((session) => {
                  const active = session.id === activeSessionId;
                  const running = session.id === busyId;
                  return (
                    <li key={session.id} className="group/row relative">
                      {renaming?.id === session.id && (
                        <input
                          autoFocus
                          value={renaming.title}
                          onChange={(event) => setRenaming({ id: session.id, title: event.target.value })}
                          onBlur={() => void commitRename()}
                          onKeyDown={(event) => {
                            if (event.key === "Enter") void commitRename();
                            if (event.key === "Escape") setRenaming(null);
                          }}
                          aria-label="Session name"
                          className="absolute inset-0 z-10 w-full rounded-sm border border-accent bg-surface px-1.5 text-[12px] text-fg outline-none"
                          data-testid="rail-rename-input"
                        />
                      )}
                      <button
                        type="button"
                        onClick={() => selectSession(session.id)}
                        data-testid="session-row"
                        data-session-id={session.id}
                        data-active={active ? "true" : "false"}
                        className={
                          "relative flex w-full items-center gap-1.5 rounded-md py-1.5 pl-2 pr-1.5 text-left transition-colors " +
                          (active ? "bg-surface-3 text-fg" : "text-muted hover:bg-surface-2 hover:text-fg")
                        }
                      >
                        <span
                          aria-hidden
                          className={
                            "absolute inset-y-1 left-0 w-[2px] rounded-full bg-accent transition-opacity " +
                            (active ? "opacity-100" : "opacity-0")
                          }
                        />
                        <span className="flex h-4 w-4 shrink-0 items-center justify-center text-faint">
                          {running ? <Spinner size={11} /> : <Icon name="code" size={12} />}
                        </span>
                        {!collapsed && (
                          <span className="min-w-0 flex-1">
                            <span className="block truncate text-[12px]">
                              {session.title ?? "Untitled session"}
                            </span>
                            <span className="block truncate font-mono text-[10px] text-faint">
                              {relativeTime(session.updatedAt)}
                              {session.costUsd !== null && session.costUsd > 0
                                ? " · $" + session.costUsd.toFixed(3)
                                : ""}
                            </span>
                          </span>
                        )}
                      </button>
                      {!collapsed && (
                        <span className="absolute right-1 top-1 hidden items-center gap-0.5 rounded-sm bg-surface-3 px-0.5 group-hover/row:flex group-focus-within/row:flex">
                          <IconButton
                            icon="edit"
                            label="Rename session"
                            size={12}
                            className="h-5 w-5"
                            onClick={() => setRenaming({ id: session.id, title: session.title ?? "" })}
                            data-testid="rail-rename"
                          />
                          <IconButton
                            icon="fork"
                            label="Fork session from its last turn"
                            size={12}
                            className="h-5 w-5"
                            onClick={() => void forkLast(session)}
                            data-testid="rail-fork"
                          />
                          <IconButton
                            icon="trash"
                            label="Delete session"
                            size={12}
                            className="h-5 w-5 hover:text-danger"
                            onClick={() => void deleteSession(session.id)}
                            data-testid="rail-delete"
                          />
                        </span>
                      )}
                    </li>
                  );
                })}
              </ul>
            </section>
          );
        })}
      </div>

      {!collapsed && (
        <div className="flex flex-col gap-1 border-t border-line p-2">
          <button
            type="button"
            onClick={() => setSettingsOpen(true)}
            className="flex h-7 items-center gap-2 rounded-sm px-1.5 text-[12px] text-muted hover:bg-surface-2 hover:text-fg"
            data-testid="rail-open-settings"
          >
            <Icon name="settings" size={13} />
            Settings
          </button>
        </div>
      )}
    </aside>
  );
}
