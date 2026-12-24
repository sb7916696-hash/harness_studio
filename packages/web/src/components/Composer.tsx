/**
 * Docked composer (master §11.2): auto-sizing textarea, `/` command and `@`
 * file popovers, attachment pills, agent pill (Tab cycles), model picker
 * trigger and permission-mode toggle.
 */
import { promptHistory, rememberPrompt } from "../lib/prompt-history";
import { modeBeforePlan, rememberMode } from "../lib/mode-memory";
import { ThinkingPicker } from "./ThinkingPicker";
import { ModeMenu, type Mode } from "./ModeMenu";
import { useEffect, useMemo, useRef, useState } from "react";
import type { WorkspaceFilesResponse } from "@harness-studio/shared";
import { api } from "../lib/api";
import { fuzzyFilter } from "../lib/fuzzy";
import { basename } from "../lib/format";
import { actionFor } from "../lib/keybindings";
import type { FileAttachment } from "../lib/parts";
import { useApp } from "../store/app";
import { useSession } from "../store/session";
import { Icon } from "./icons";
import { Badge, Kbd, Spinner } from "./primitives";

type FileRow = WorkspaceFilesResponse["files"][number];

type Popover =
  | { kind: "slash"; query: string; index: number }
  | { kind: "mention"; query: string; index: number };

/** Plan works out what to build and stops; Build builds it. */
const AGENTS = [
  { key: "build", label: "Build", agent: null as string | null },
  { key: "plan", label: "Plan", agent: "plan" },
] as const;

/** Mirrors the server's per-file limit (25 MiB). */
const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
const MAX_FILES_PER_PICK = 10;

function tokenRange(
  text: string,
  caret: number,
  symbol: "/" | "@",
): { start: number; query: string } | null {
  const before = text.slice(0, caret);
  const index = before.lastIndexOf(symbol);
  if (index < 0) return null;
  const preceding = index === 0 ? "" : before.charAt(index - 1);
  if (preceding !== "" && !/\s/.test(preceding)) return null;
  const query = before.slice(index + 1);
  if (query.includes("\n")) return null;
  return { start: index, query };
}

export function Composer() {
  const catalog = useApp((s) => s.catalog);
  const providers = useApp((s) => s.providers);
  const workspace = useApp((s) => s.workspace);
  const toastNow = useApp((s) => s.toastNow);
  const setModelPickerOpen = useApp((s) => s.setModelPickerOpen);
  const composerInsert = useApp((s) => s.composerInsert);
  const clearComposerInsert = useApp((s) => s.clearComposerInsert);
  const inspectorOpen = useApp((s) => s.inspectorOpen);
  const workPanel = useApp((s) => s.workPanel);

  const detail = useSession((s) => s.detail);
  const sessionId = useSession((s) => s.id);
  const busy = useSession((s) => s.busy);
  const send = useSession((s) => s.send);
  const abort = useSession((s) => s.abort);
  const queued = useSession((s) => s.queued);
  const todos = useSession((s) => s.todos);
  const cancelQueued = useSession((s) => s.cancelQueued);
  const sendQueuedNow = useSession((s) => s.sendQueuedNow);
  const takeBackQueued = useSession((s) => s.takeBackQueued);
  const setAgent = useSession((s) => s.setAgent);
  const setMode = useSession((s) => s.setMode);

  const [text, setText] = useState("");
  const [planFolded, setPlanFolded] = useState(() => localStorage.getItem("hs.planFolded") === "1");
  const foldPlan = (): void => {
    localStorage.setItem("hs.planFolded", planFolded ? "0" : "1");
    setPlanFolded(!planFolded);
  };
  const [attachments, setAttachments] = useState<FileAttachment[]>([]);
  const [uploading, setUploading] = useState(false);
  const [popover, setPopover] = useState<Popover | null>(null);
  const [mentionFiles, setMentionFiles] = useState<FileRow[]>([]);
  const [mentionPending, setMentionPending] = useState(false);
  const textarea = useRef<HTMLTextAreaElement | null>(null);
  const fileInput = useRef<HTMLInputElement | null>(null);
  const lastEsc = useRef(0);
  /** Where Up/Down stands in the prompt history; null while the user is writing something of their own. */
  const recall = useRef<{ list: string[]; index: number; draft: string } | null>(null);
  const uploadRef = useRef<(files: File[]) => void>(() => undefined);

  const agentKey = detail?.agentName === "plan" ? "plan" : "build";
  const mode = detail?.mode ?? "default";

  const model = providers
    .find((p) => p.id === detail?.providerId)
    ?.models.find((m) => m.id === detail?.modelId);
  const provider = providers.find((p) => p.id === detail?.providerId);

  const slashMatches = useMemo(() => {
    if (popover?.kind !== "slash" || catalog === null) return [];
    return fuzzyFilter(catalog.slashCommands, popover.query, (command) => command.name).slice(0, 8);
  }, [popover, catalog]);

  const mentionMatches = useMemo(() => {
    if (popover?.kind !== "mention") return [];
    return mentionFiles;
  }, [popover, mentionFiles]);

  /* ------------------------------ mention search ----------------------------- */
  const mentionQuery = popover?.kind === "mention" ? popover.query : null;
  useEffect(() => {
    if (mentionQuery === null) return;
    let cancelled = false;
    setMentionPending(true);
    const timer = setTimeout(() => {
      void api
        .files(mentionQuery, 12)
        .then((response) => {
          if (!cancelled) setMentionFiles(response.files);
        })
        .catch(() => {
          if (!cancelled) setMentionFiles([]);
        })
        .finally(() => {
          if (!cancelled) setMentionPending(false);
        });
    }, 90);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [mentionQuery]);

  /* -------------------------------- textarea -------------------------------- */
  useEffect(() => {
    const node = textarea.current;
    if (node === null) return;
    node.style.height = "auto";
    node.style.height = Math.min(220, Math.max(40, node.scrollHeight)) + "px";
  }, [text]);

  /* Text from the Browser panel (a selected element + its change request). */
  useEffect(() => {
    if (composerInsert === null) return;
    if (composerInsert.text !== "") {
      setText((current) => {
        const base = current.trimEnd();
        return base === "" ? composerInsert.text + "\n" : base + "\n\n" + composerInsert.text + "\n";
      });
    }
    if (composerInsert.files !== undefined) uploadRef.current(composerInsert.files);
    clearComposerInsert();
    requestAnimationFrame(() => {
      const node = textarea.current;
      if (node === null) return;
      node.focus();
      node.selectionStart = node.value.length;
      node.selectionEnd = node.value.length;
    });
  }, [composerInsert, clearComposerInsert]);

  const syncPopover = (value: string, caret: number): void => {
    const slash = tokenRange(value, caret, "/");
    if (slash !== null) {
      setPopover((current) => ({
        kind: "slash",
        query: slash.query,
        index: current?.kind === "slash" ? Math.min(current.index, 7) : 0,
      }));
      return;
    }
    const mention = tokenRange(value, caret, "@");
    if (mention !== null) {
      setPopover((current) => ({
        kind: "mention",
        query: mention.query,
        index: current?.kind === "mention" ? current.index : 0,
      }));
      return;
    }
    setPopover(null);
  };

  const replaceToken = (symbol: "/" | "@", replacement: string): void => {
    const node = textarea.current;
    const caret = node?.selectionStart ?? text.length;
    const range = tokenRange(text, caret, symbol);
    if (range === null) return;
    const next = text.slice(0, range.start) + replacement + text.slice(caret);
    setText(next);
    setPopover(null);
    const position = range.start + replacement.length;
    requestAnimationFrame(() => {
      if (node !== null) {
        node.focus();
        node.selectionStart = position;
        node.selectionEnd = position;
      }
    });
  };

  const chooseSlash = (name: string): void => {
    replaceToken("/", "/" + name + " ");
  };

  const chooseFile = (file: FileRow): void => {
    replaceToken("@", "@" + file.path + " ");
    if (file.type === "file") {
      setAttachments((current) =>
        current.some((item) => item.path === file.path)
          ? current
          : [...current, { type: "file", path: file.path }],
      );
    }
  };

  const cycleAgent = (direction: 1 | -1): void => {
    const current = AGENTS.findIndex((item) => item.key === agentKey);
    const next = AGENTS[(current + direction + AGENTS.length) % AGENTS.length];
    if (next === undefined) return;
    void setAgent(next.agent);
    // Plan has its own mode; leaving Plan gives back the mode the user had chosen (Bypass stays Bypass).
    if (next.key === "plan" && mode !== "plan") {
      rememberMode(sessionId, mode);
      void setMode("plan");
    }
    if (next.key !== "plan" && mode === "plan") void setMode(modeBeforePlan(sessionId));
  };

  /**
   * Copies files chosen in the system picker (or dropped on the composer)
   * into this session's workspace, then lists them as attachment pills.
   * Uploads run one at a time so a multi-file pick cannot hold every buffer
   * in memory at once.
   */
  const uploadFiles = (files: File[]): void => {
    if (files.length === 0) return;
    if (sessionId === null) {
      toastNow("Open a session before uploading files", "warn");
      return;
    }
    if (files.length > MAX_FILES_PER_PICK) {
      toastNow(`Pick at most ${MAX_FILES_PER_PICK} files at a time`, "warn");
      return;
    }
    const oversized = files.find((file) => file.size > MAX_UPLOAD_BYTES);
    if (oversized !== undefined) {
      toastNow(`${oversized.name} is larger than 25 MiB`, "warn");
      return;
    }
    setUploading(true);
    void (async () => {
      const failures: string[] = [];
      for (const file of files) {
        try {
          const stored = await api.uploadFile(sessionId, file);
          if (useSession.getState().id !== sessionId) return;
          setAttachments((current) =>
            current.some((item) => item.path === stored.path)
              ? current
              : [...current, { type: stored.type, path: stored.path }],
          );
        } catch (error) {
          failures.push(file.name + ": " + (error as Error).message);
        }
      }
      if (useSession.getState().id !== sessionId) return;
      setUploading(false);
      if (failures.length > 0) toastNow("Upload failed — " + failures.join("; "), "error");
    })();
  };

  uploadRef.current = uploadFiles;

  const removeAttachment = (attachment: FileAttachment): void => {
    setAttachments((current) => current.filter((item) => item.path !== attachment.path));
    if (sessionId !== null) {
      void api.deleteUpload(sessionId, basename(attachment.path)).catch(() => undefined);
    }
  };

  /** True if there was nothing to send, or it went. */
  const sendDraft = async (): Promise<boolean> => {
    if (uploading) {
      toastNow("Wait for the upload to finish", "warn");
      return false;
    }
    const value = text;
    if (value.trim() === "" && attachments.length === 0) return true;
    setPopover(null);
    const ok = await send(value, attachments);
    if (ok) {
      rememberPrompt(value);
      recall.current = null;
      setText("");
      setAttachments([]);
    }
    return ok;
  };

  const submit = (): void => {
    void sendDraft();
  };

  const onKeyDown = (event: React.KeyboardEvent<HTMLTextAreaElement>): void => {
    const list = popover?.kind === "slash" ? slashMatches : popover?.kind === "mention" ? mentionMatches : [];

    if (actionFor(event.nativeEvent) === "sendNow") {
      event.preventDefault();
      // The draft goes too, behind what was already queued.
      event.stopPropagation();
      void sendDraft().then((ok) => {
        if (ok && busy) void sendQueuedNow();
      });
      return;
    }

    if (popover !== null && list.length > 0) {
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        const delta = event.key === "ArrowDown" ? 1 : -1;
        setPopover((current) =>
          current === null
            ? current
            : { ...current, index: (current.index + delta + list.length) % list.length },
        );
        return;
      }
      if (event.key === "Enter" || event.key === "Tab") {
        event.preventDefault();
        if (popover.kind === "slash") {
          const command = slashMatches[popover.index]?.item;
          if (command !== undefined) chooseSlash(command.name);
        } else {
          const file = mentionMatches[popover.index];
          if (file !== undefined) chooseFile(file);
        }
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        setPopover(null);
        return;
      }
    }

    if (event.key === "Tab") {
      event.preventDefault();
      cycleAgent(event.shiftKey ? -1 : 1);
      return;
    }

    // From the first line, Up takes back what's queued, one entry per line, ahead of the draft.
    if (event.key === "ArrowUp" && queued.length > 0 && !text.slice(0, event.currentTarget.selectionStart ?? 0).includes("\n")) {
      event.preventDefault();
      void takeBackQueued(text.trim() === "").then((back) => {
        if (back.length > 0) setText((current) => [...back, current].filter((line) => line !== "").join("\n"));
      });
      return;
    }

    if ((event.key === "ArrowUp" || event.key === "ArrowDown") && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey) {
      const node = event.currentTarget;
      const browsing = recall.current !== null && recall.current.list[recall.current.index] === text;
      // Up starts from an empty box (or keeps going); inside the user's own text the arrows only move the caret.
      if (event.key === "ArrowUp" && (browsing || text === "") && !text.slice(0, node.selectionStart ?? 0).includes("\n")) {
        const state = browsing ? recall.current! : (() => {
          const list = promptHistory(useSession.getState().parts.flatMap((p) => (p.kind === "user" ? [p.text] : [])));
          return { list, index: list.length, draft: text };
        })();
        if (state.index > 0) {
          event.preventDefault();
          recall.current = { ...state, index: state.index - 1 };
          setText(state.list[state.index - 1] ?? "");
        }
        return;
      }
      if (event.key === "ArrowDown" && browsing && !text.slice(node.selectionEnd ?? 0).includes("\n")) {
        event.preventDefault();
        const state = recall.current!;
        const next = state.index + 1;
        recall.current = next >= state.list.length ? null : { ...state, index: next };
        setText(next >= state.list.length ? state.draft : state.list[next] ?? "");
        return;
      }
    }

    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      submit();
      return;
    }

    if (event.key === "Escape") {
      const now = Date.now();
      if (busy && now - lastEsc.current < 650) {
        lastEsc.current = 0;
        void abort();
        return;
      }
      lastEsc.current = now;
    }
  };

  const canSend = (text.trim() !== "" || attachments.length > 0) && !uploading;

  return (
    <div
      className="relative shrink-0 px-4 pb-4 pt-2"
      data-testid="composer"
      onDragOver={(event) => {
        if (event.dataTransfer.types.includes("Files")) event.preventDefault();
      }}
      onDrop={(event) => {
        if (event.dataTransfer.files.length === 0) return;
        event.preventDefault();
        uploadFiles([...event.dataTransfer.files]);
      }}
    >
      <div className="relative mx-auto w-full max-w-[860px]">
        {popover !== null && (
          <div
            className="hs-scroll absolute bottom-full left-0 z-30 mb-1 max-h-64 w-full overflow-y-auto rounded-md border border-line bg-surface p-1 shadow-lg"
            data-testid={popover.kind === "slash" ? "slash-menu" : "mention-menu"}
            role="listbox"
          >
            {popover.kind === "slash" ? (
              slashMatches.length === 0 ? (
                <div className="px-1.5 py-1 font-mono text-[11px] text-faint">no commands match</div>
              ) : (
                slashMatches.map((entry, index) => (
                  <button
                    key={entry.item.name}
                    type="button"
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => chooseSlash(entry.item.name)}
                    data-testid={"slash-item-/" + entry.item.name}
                    className={
                      "flex w-full items-baseline gap-2 rounded-sm px-1.5 py-1 text-left " +
                      (index === popover.index ? "bg-surface-3" : "hover:bg-surface-2")
                    }
                  >
                    <span className="font-mono text-[12px] text-fg">/{entry.item.name}</span>
                    {entry.item.usage !== undefined && (
                      <span className="font-mono text-[10px] text-faint">{entry.item.usage}</span>
                    )}
                    <span className="min-w-0 flex-1 truncate text-[11px] text-muted">
                      {entry.item.description}
                    </span>
                    <Badge>{entry.item.source}</Badge>
                  </button>
                ))
              )
            ) : mentionMatches.length === 0 ? (
              <div className={"px-1.5 py-1 font-mono text-[11px] text-faint" + (mentionPending ? " animate-pulse motion-reduce:animate-none" : "")}>{mentionPending ? "searching files…" : "no files match"}</div>
            ) : (
              mentionMatches.map((file, index) => (
                <button
                  key={file.path}
                  type="button"
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => chooseFile(file)}
                  data-testid={"mention-item-" + file.path}
                  className={
                    "flex w-full items-center gap-2 rounded-sm px-1.5 py-1 text-left " +
                    (index === popover.index ? "bg-surface-3" : "hover:bg-surface-2")
                  }
                >
                  <Icon name={file.type === "directory" ? "folder" : "file"} size={12} />
                  <span className="font-mono text-[11px] text-fg">{basename(file.path)}</span>
                  <span className="min-w-0 flex-1 truncate font-mono text-[10px] text-faint">
                    {file.path}
                  </span>
                  {file.type === "directory" && <Badge>dir</Badge>}
                </button>
              ))
            )}
          </div>
        )}

        {model?.supportsTools === false && (
          <div className="mb-1 rounded-sm border border-line bg-surface px-2 py-1 text-[11px] text-muted" data-testid="no-tools-warning">
            This model has no tools of its own: it writes what to do and Harness-Studio does it. One with the tools icon works faster.
          </div>
        )}

        {/* A finished plan has nothing left to say once the agent is done; the inspector still lists it. */}
        {!(inspectorOpen && workPanel === null) && todos.length > 0 && (busy || todos.some((t) => t.status !== "completed")) && (
          <div className="mb-1.5 rounded-lg border border-line bg-surface-2/80 px-2.5 py-1.5" data-testid="live-plan">
            <div className="flex items-center gap-2 text-faint">
              <span className="shrink-0 font-mono text-[10px] uppercase tracking-wider">Plan · {todos.filter((t) => t.status === "completed").length}/{todos.length}</span>
              {/* Folded, the plan still says what is being worked on. */}
              <span className="min-w-0 flex-1 truncate text-[11px] text-fg" data-testid="plan-current">
                {planFolded ? todos.find((t) => t.status === "in_progress")?.content ?? "" : ""}
              </span>
              <button
                type="button"
                onClick={foldPlan}
                aria-expanded={!planFolded}
                aria-label={planFolded ? "Show the plan" : "Hide the plan"}
                title={planFolded ? "Show the plan" : "Hide the plan"}
                className="-mr-1 inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-sm hover:bg-surface-3 hover:text-fg"
                data-testid="plan-fold"
              >
                <Icon name={planFolded ? "chevron-down" : "chevron-up"} size={12} />
              </button>
            </div>
            <div className={planFolded ? "hidden" : "mt-1 flex flex-col gap-0.5"}>
              {todos.map((todo) => (
                <div
                  key={todo.id}
                  data-testid="todo-item"
                  data-status={todo.status}
                  className="flex items-start gap-1.5 text-[11px]"
                >
                  <span
                    className={
                      "mt-0.5 inline-flex h-3 w-3 shrink-0 items-center justify-center rounded-[3px] border " +
                      (todo.status === "completed"
                        ? "border-ok/50 bg-ok/15 text-ok"
                        : todo.status === "in_progress"
                          ? "border-accent/60 bg-accent/15 text-accent"
                          : "border-line text-transparent")
                    }
                  >
                    {todo.status === "completed" ? <Icon name="check" size={8} /> : null}
                  </span>
                  <span className={todo.status === "completed" ? "text-faint line-through" : "text-fg"}>
                    {todo.content}
                  </span>
                </div>
              ))}
            </div>
          </div>
        )}

        {queued.length > 0 && (
          <div className="mb-1 flex flex-col gap-1" data-testid="queued-messages">
            {queued.map((item) => (
              <div key={item.id} className="flex items-start gap-1.5 rounded-sm border border-line bg-surface-2 px-2 py-1 text-[12px] text-muted" data-testid="queued-message">
                <span className="shrink-0 font-mono text-[10px] leading-5 text-faint">{item.kind === "command" ? "after this run" : "next step"}</span>
                <span className="min-w-0 flex-1 whitespace-pre-wrap break-words">{item.text}</span>
                <button
                  type="button"
                  onClick={() => void cancelQueued(item.id)}
                  className="shrink-0 text-faint hover:text-fg"
                  aria-label="Take this message back"
                  data-testid="queued-cancel"
                >
                  <Icon name="x" size={11} />
                </button>
              </div>
            ))}
          </div>
        )}

        <div className="rounded-xl border border-line bg-surface shadow-[var(--hs-shadow-sm)] transition-[border-color,box-shadow] focus-within:border-line-strong focus-within:shadow-[var(--hs-glow)]">
          {attachments.length > 0 && (
            <div className="flex flex-wrap gap-1 border-b border-line px-2 py-1">
              {attachments.map((attachment) => (
                <span
                  key={attachment.path}
                  className="inline-flex min-w-0 max-w-full items-center gap-1 rounded-sm border border-line bg-surface-2 px-1.5 py-0.5 font-mono text-[11px] text-muted"
                  title={attachment.path}
                  data-testid="attachment-pill"
                  data-attachment-type={attachment.type}
                >
                  <Icon name={attachment.type === "image" ? "paperclip" : "file"} size={10} />
                  <span className="min-w-0 truncate">{basename(attachment.path)}</span>
                  <button
                    type="button"
                    onClick={() => removeAttachment(attachment)}
                    className="shrink-0 text-faint hover:text-fg"
                    aria-label={"Remove attachment " + basename(attachment.path)}
                    data-testid="attachment-remove"
                  >
                    <Icon name="x" size={9} />
                  </button>
                </span>
              ))}
            </div>
          )}

          <textarea
            ref={textarea}
            value={text}
            onChange={(event) => {
              setText(event.target.value);
              syncPopover(event.target.value, event.target.selectionStart ?? event.target.value.length);
            }}
            onKeyDown={onKeyDown}
            onKeyUp={(event) => {
              if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
                const node = event.currentTarget;
                syncPopover(node.value, node.selectionStart ?? 0);
              }
            }}
            onClick={(event) => {
              const node = event.currentTarget;
              syncPopover(node.value, node.selectionStart ?? 0);
            }}
            onBlur={() => {
              window.setTimeout(() => setPopover(null), 120);
            }}
            placeholder={busy
              ? "Working… type here to add to it. The agent reads this at its next step, or now with Ctrl+Enter."
              : "Ask Harness-Studio…  ( / commands · @ files · ! shell · Shift+Enter newline )"}
            rows={1}
            className="hs-scroll block w-full resize-none bg-transparent px-2.5 py-2 text-[13px] leading-5 text-fg outline-none placeholder:text-faint"
            data-testid="composer-input"
            aria-label="Message"
          />

          <div className="flex flex-wrap items-center gap-1 border-t border-line px-1.5 py-1">
            <button
              type="button"
              onClick={() => cycleAgent(1)}
              className="inline-flex h-6 items-center gap-1 rounded-sm border border-line bg-surface-2 px-1.5 font-mono text-[11px] text-fg hover:border-line-strong"
              title="Agent: Plan works out what to build, Build builds it (Tab switches)"
              data-testid="agent-pill"
              data-agent={agentKey}
            >
              <Icon name={agentKey === "plan" ? "sparkle" : "code"} size={11} />
              {AGENTS.find((item) => item.key === agentKey)?.label ?? agentKey}
            </button>

            <button
              type="button"
              onClick={() => setModelPickerOpen(true)}
              className="inline-flex h-6 min-w-0 max-w-[240px] shrink items-center gap-1 overflow-hidden rounded-sm border border-line bg-surface-2 px-1.5 font-mono text-[11px] text-muted hover:border-line-strong hover:text-fg"
              title="Switch provider & model (Ctrl+M)"
              data-testid="model-picker-button"
            >
              <span className="shrink-0 whitespace-nowrap text-faint">{provider?.displayName ?? "no provider"}</span>
              <span className="min-w-0 truncate text-fg">
                {model?.displayName ?? model?.id ?? detail?.modelId ?? "\u2014"}
              </span>
              <Icon name="chevrons-up-down" size={10} />
            </button>

            <ModeMenu
              mode={mode as Mode}
              onChange={(next) => void setMode(next)}
            />

            <ThinkingPicker />

            <button
              type="button"
              onClick={() => fileInput.current?.click()}
              disabled={uploading || sessionId === null}
              className="inline-flex h-6 items-center gap-1 rounded-sm border border-line bg-surface-2 px-1.5 font-mono text-[11px] text-muted hover:border-line-strong hover:text-fg disabled:cursor-not-allowed disabled:opacity-60"
              title="Upload files from your computer (or drop them here)"
              data-testid="composer-upload"
            >
              {uploading ? <Spinner size={10} /> : <Icon name="paperclip" size={11} />}
              {uploading ? "Uploading" : "Attach"}
            </button>
            <input
              ref={fileInput}
              type="file"
              multiple
              className="hidden"
              aria-label="Upload files from your computer"
              data-testid="composer-file-input"
              onChange={(event) => {
                const files = event.target.files === null ? [] : [...event.target.files];
                event.target.value = "";
                uploadFiles(files);
              }}
            />

            <span className={"ml-1 hidden items-center gap-1 font-mono text-[10px] text-faint " + (busy ? "" : "2xl:flex")}>
              <Kbd>Tab</Kbd> agent
              <Kbd>Esc</Kbd>
              <Kbd>Esc</Kbd> stop
            </span>

            <div className="ml-auto flex items-center gap-1">
              {busy ? (
                <button
                  type="button"
                  onClick={() => void abort()}
                  className="inline-flex h-6 items-center gap-1 rounded-sm border border-line bg-surface-2 px-2 text-[11px] text-fg hover:bg-surface-3"
                  title="Stop the agent (Esc twice). Ctrl+B moves a running command to the background."
                  data-testid="composer-stop"
                >
                  <Icon name="stop" size={10} /> Stop
                </button>
              ) : null}
              <button
                type="button"
                onClick={submit}
                disabled={!canSend}
                className="inline-flex h-6 items-center gap-1 rounded-sm border border-accent/50 bg-accent px-2 text-[11px] font-medium text-accent-fg hover:opacity-90 disabled:cursor-not-allowed disabled:border-line disabled:bg-surface-2 disabled:text-faint"
                data-testid="composer-send"
                title={busy ? "Send it now: the agent reads it at its next step (Enter)" : "Send (Enter)"}
              >
                <Icon name="send" size={11} />
                Send
              </button>
            </div>
          </div>
        </div>

        <div className="flex items-center justify-between px-1 pt-1 font-mono text-[10px] text-faint">
          {/* The header shows the folder; on a narrow window it has no room for it, so it stands here. */}
          <span className="min-w-0 truncate min-[721px]:invisible">
            {workspace?.path !== undefined && workspace.path !== "" ? workspace.path : ""}
          </span>
          <span className="flex items-center gap-2">
            <span>
              {text.length > 0 ? text.length + " chars" : ""}
            </span>
            <button
              type="button"
              title="Mention a file of this folder (or type @)"
              aria-label="Mention a file of this folder"
              className="whitespace-nowrap rounded-sm px-1 hover:bg-surface-2 hover:text-fg"
              onClick={() => {
                const active = text + (text.endsWith(" ") || text === "" ? "" : " ") + "@";
                setText(active);
                textarea.current?.focus();
                syncPopover(active, active.length);
              }}
              data-testid="composer-attach"
            >
              @ mention a file
            </button>
          </span>
        </div>
      </div>
    </div>
  );
}
