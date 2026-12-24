/**
 * Files: the project's folders and files, read-only. A folder opens in place, a
 * text file opens in the reader below it. Every file and folder can be shown in
 * the operating system's file manager (Explorer, Finder, the desktop's own
 * opener); a browser is never used. Nothing here writes to the project.
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import type { WorkspaceReadResponse, WorkspaceTreeResponse } from "@harness-studio/shared";
import { api } from "../lib/api";
import { errorText, useApp } from "../store/app";
import { Icon } from "./icons";
import { IconButton, Spinner } from "./primitives";

function formatSize(bytes: number | undefined): string {
  if (bytes === undefined) return "";
  if (bytes < 1024) return bytes + " B";
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0) + " KB";
  return (bytes / (1024 * 1024)).toFixed(1) + " MB";
}

function baseName(p: string | null | undefined): string {
  if (p === null || p === undefined || p === "") return "Project";
  return p.replace(/[\\/]+$/, "").split(/[\\/]/).pop() ?? p;
}

function crumbs(folder: string): Array<{ label: string; path: string }> {
  if (folder === "") return [];
  const parts = folder.split("/");
  return parts.map((label, index) => ({ label, path: parts.slice(0, index + 1).join("/") }));
}

export function FilesPanel({ visible }: { visible: boolean }) {
  const workspace = useApp((s) => s.workspace);
  const toastNow = useApp((s) => s.toastNow);
  const [folder, setFolder] = useState("");
  const [tree, setTree] = useState<WorkspaceTreeResponse | null>(null);
  const [file, setFile] = useState<WorkspaceReadResponse | null>(null);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);

  const load = useCallback(async (next: string): Promise<void> => {
    setBusy(true);
    setFailure(null);
    try {
      const res = await api.workspaceTree(next);
      setTree(res);
      setFolder(res.path);
    } catch (error) {
      setFailure(errorText(error));
      setTree(null);
    } finally {
      setBusy(false);
    }
  }, []);

  const openFile = useCallback(async (path: string): Promise<void> => {
    setBusy(true);
    setFailure(null);
    try {
      setFile(await api.workspaceRead(path));
    } catch (error) {
      setFailure(errorText(error));
    } finally {
      setBusy(false);
    }
  }, []);

  // A different project starts at its root again.
  useEffect(() => {
    setFile(null);
    void load("");
  }, [load, workspace?.path]);

  // Keep the panel fresh when it is shown again: a file the agent wrote shows up.
  useEffect(() => {
    if (!visible || tree !== null) return;
    void load(folder);
  }, [visible, tree, folder, load]);

  const reveal = (path: string): void => {
    void api.workspaceReveal(path).catch((error: unknown) => toastNow(errorText(error), "error"));
  };

  const trail = useMemo(() => crumbs(folder), [folder]);
  const entries = tree?.entries ?? [];
  const root = baseName(workspace?.path);

  return (
    <div className={visible ? "flex h-full flex-col" : "hidden"} data-testid="files-panel">
      <div className="flex h-8 shrink-0 items-center gap-1 border-b border-line px-1.5">
        <button
          type="button"
          disabled={folder === "" || busy}
          onClick={() => void load(folder.split("/").slice(0, -1).join("/"))}
          className="inline-flex h-6 items-center gap-1 rounded-sm px-1.5 font-mono text-[10px] text-muted hover:bg-surface-2 disabled:opacity-40"
          title="Up one folder"
          data-testid="files-up"
        >
          <Icon name="chevron-right" size={10} className="-rotate-90" />
          up
        </button>
        <div className="flex min-w-0 flex-1 items-center gap-0.5 overflow-hidden font-mono text-[10px] text-faint">
          <button
            type="button"
            onClick={() => void load("")}
            className="shrink-0 rounded-sm px-1 text-muted hover:bg-surface-2 hover:text-fg"
            title={workspace?.path ?? undefined}
          >
            {root}
          </button>
          {trail.map((part) => (
            <span key={part.path} className="flex min-w-0 items-center gap-0.5">
              <span className="text-faint">/</span>
              <button
                type="button"
                onClick={() => void load(part.path)}
                className="truncate rounded-sm px-1 text-muted hover:bg-surface-2 hover:text-fg"
                title={part.path}
              >
                {part.label}
              </button>
            </span>
          ))}
          {busy && <Spinner size={10} />}
        </div>
        <IconButton
          icon="refresh"
          size={11}
          label="Refresh"
          onClick={() => void load(folder)}
          data-testid="files-refresh"
        />
        <IconButton
          icon="folder"
          size={11}
          label="Show this folder in the file manager"
          onClick={() => reveal(folder)}
          data-testid="files-reveal-folder"
        />
      </div>

      {failure !== null && (
        <div className="mx-1.5 mt-1 rounded-sm border border-danger/40 bg-danger/10 px-2 py-1 text-[10px] text-danger" role="alert">
          {failure}
        </div>
      )}

      <div className="min-h-0 flex-1 overflow-auto hs-scroll px-1 py-1">
        {tree !== null && entries.length === 0 && !busy && (
          <div className="px-1 py-2 text-[10px] text-faint">This folder is empty.</div>
        )}
        {entries.map((entry) => (
          <div key={entry.path} className="group flex items-center gap-1 rounded-sm hover:bg-surface-2">
            <button
              type="button"
              onClick={() => void (entry.type === "directory" ? load(entry.path) : openFile(entry.path))}
              className="flex min-w-0 flex-1 items-center gap-1.5 px-1 py-0.5 text-left"
              title={entry.path}
              data-testid="files-entry"
              data-type={entry.type}
            >
              <Icon
                name={entry.type === "directory" ? "folder" : "file"}
                size={11}
                className={entry.type === "directory" ? "shrink-0 text-accent" : "shrink-0 text-faint"}
              />
              <span className={"truncate text-[11px] " + (entry.hidden === true ? "text-muted" : "text-fg")}>{entry.name}</span>
              {entry.type === "file" && (
                <span className="ml-auto shrink-0 font-mono text-[9px] text-faint">{formatSize(entry.size)}</span>
              )}
            </button>
            <button
              type="button"
              onClick={() => reveal(entry.path)}
              className="mr-0.5 hidden shrink-0 rounded-sm p-0.5 text-faint hover:bg-surface-3 hover:text-fg group-hover:block"
              title="Show in the file manager"
              aria-label={"Show " + entry.name + " in the file manager"}
            >
              <Icon name="folder" size={10} />
            </button>
          </div>
        ))}
      </div>

      {file !== null && (
        <div className="flex max-h-[55%] min-h-[120px] shrink-0 flex-col border-t border-line" data-testid="files-reader">
          <div className="flex h-8 shrink-0 items-center gap-1 px-1.5">
            <Icon name="file" size={11} className="shrink-0 text-faint" />
            <span className="min-w-0 flex-1 truncate font-mono text-[10px] text-fg" title={file.path}>
              {file.path}
            </span>
            <span className="shrink-0 font-mono text-[9px] text-faint">{formatSize(file.size)}</span>
            <IconButton
              icon="folder"
              size={11}
              label="Show this file in the file manager"
              onClick={() => reveal(file.path)}
              data-testid="files-reveal-file"
            />
            <IconButton icon="x" size={11} label="Close file" onClick={() => setFile(null)} data-testid="files-close" />
          </div>
          {file.binary ? (
            <div className="px-2 py-1 text-[10px] text-muted">This is a binary file, so there is no text to show.</div>
          ) : (
            <pre className="hs-scroll min-h-0 flex-1 overflow-auto whitespace-pre-wrap break-words px-2 py-1 font-mono text-[10px] leading-4 text-muted">
              {file.text ?? ""}
            </pre>
          )}
          {file.truncated && (
            <div className="border-t border-line px-2 py-0.5 text-[9px] text-faint">Showing the first 512 KB of this file.</div>
          )}
        </div>
      )}
    </div>
  );
}
