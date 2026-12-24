/**
 * Right-hand panel for the Terminal and the shared Browser. It docks to the
 * right of the transcript, resizes horizontally, and can take the whole window
 * (the same panel, not a second copy, so the shell and page keep their state).
 * It stays mounted once opened, so hiding it keeps the scrollback alive.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import type { BrowserActionBody, BrowserSelection } from "@harness-studio/shared";
import { keyAction, shownAddress } from "../lib/browser-input";
import { api } from "../lib/api";
import { errorText, useApp, type WorkPanelTab } from "../store/app";
import { Icon, type IconName } from "./icons";
import { IconButton, Skeleton } from "./primitives";
import { SelectionCard } from "./BrowserSelectionCard";
import { FilesPanel } from "./FilesPanel";
import { AnnotationLayer, renderAnnotated, type DrawTool, type Mark } from "./BrowserAnnotations";

const TABS: Array<{ key: WorkPanelTab; label: string; icon: IconName }> = [
  { key: "files", label: "Files", icon: "folder" },
  { key: "terminal", label: "Terminal", icon: "terminal" },
  { key: "browser", label: "Browser", icon: "globe" },
];

const DEFAULT_WIDTH = 560;
const MIN_WIDTH = 340;
const MAX_WIDTH = 1200;
/** Space the rail and a readable transcript keep, so the panel cannot swallow them. */
const RESERVED_WIDTH = 620;

/**
 * The panel may grow until the rest of the window still has room for the rail
 * and a readable transcript; on a small window it stops at MIN_WIDTH instead.
 */
function maxPanelWidth(): number {
  return Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, window.innerWidth - RESERVED_WIDTH));
}

function clampWidth(value: number): number {
  return Math.min(maxPanelWidth(), Math.max(MIN_WIDTH, Math.round(value)));
}

export function WorkPanel() {
  const panel = useApp((s) => s.workPanel);
  const setWorkPanel = useApp((s) => s.setWorkPanel);
  const [opened, setOpened] = useState<Set<WorkPanelTab>>(new Set());
  const [shells, setShells] = useState<number[]>([1]);
  const [activeShell, setActiveShell] = useState(1);
  const [width, setWidth] = useState(() => clampWidth(DEFAULT_WIDTH));
  const [expanded, setExpanded] = useState(false);
  const drag = useRef<{ startX: number; startWidth: number } | null>(null);
  const lastTab = useRef<WorkPanelTab>("terminal");
  if (panel !== null) lastTab.current = panel;
  const tab = lastTab.current;

  useEffect(() => {
    if (panel !== null) {
      setOpened((current) => (current.has(panel) ? current : new Set(current).add(panel)));
      return;
    }
    setExpanded(false);
  }, [panel]);

  // A smaller window shrinks the panel, never the other way round.
  useEffect(() => {
    const onResize = (): void => setWidth((value) => clampWidth(value));
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  // Escape leaves full screen but keeps the panel open.
  useEffect(() => {
    if (!expanded) return;
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      setExpanded(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [expanded]);

  return (
    <div
      className={
        panel === null
          ? "hidden"
          : expanded
            ? "fixed inset-0 z-50 flex flex-col overflow-hidden bg-surface"
            : "relative flex shrink-0 flex-col overflow-hidden border-l border-line bg-surface"
      }
      style={expanded ? undefined : { width: width + "px" }}
      data-testid="work-panel"
      data-expanded={expanded ? "true" : "false"}
    >
      {!expanded && (
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize panel"
          title="Drag to resize, double-click to reset"
          className="group absolute inset-y-0 left-0 z-10 flex w-1.5 cursor-col-resize items-center justify-center hover:bg-accent/15"
          onPointerDown={(event) => {
            event.preventDefault();
            drag.current = { startX: event.clientX, startWidth: width };
            event.currentTarget.setPointerCapture(event.pointerId);
          }}
          onPointerMove={(event) => {
            const start = drag.current;
            if (start === null) return;
            const next = start.startWidth - (event.clientX - start.startX);
            setWidth(clampWidth(next));
          }}
          onPointerUp={(event) => {
            drag.current = null;
            event.currentTarget.releasePointerCapture(event.pointerId);
          }}
          onPointerCancel={() => {
            drag.current = null;
          }}
          onDoubleClick={() => setWidth(DEFAULT_WIDTH)}
          data-testid="work-panel-resize"
        >
          <span className="h-10 w-0.5 rounded-full bg-line-strong group-hover:bg-accent" />
        </div>
      )}
      <div className="flex h-9 shrink-0 items-center gap-1 border-b border-line px-1.5">
        {TABS.map((item) => (
          <button
            key={item.key}
            type="button"
            onClick={() => setWorkPanel(item.key)}
            className={
              "inline-flex h-6 items-center gap-1 rounded-sm px-1.5 font-mono text-[11px] " +
              (tab === item.key ? "bg-surface-3 text-fg" : "text-muted hover:bg-surface-2")
            }
            data-testid={"work-tab-" + item.key}
          >
            <Icon name={item.icon} size={11} />
            {item.label}
          </button>
        ))}
        {tab === "terminal" && (
          <div className="ml-2 flex items-center gap-0.5 border-l border-line pl-2">
            {shells.map((shell, index) => (
              <span
                key={shell}
                className={
                  "inline-flex h-6 items-center gap-1 rounded-sm px-1.5 font-mono text-[10px] " +
                  (shell === activeShell ? "bg-surface-2 text-fg" : "text-faint")
                }
              >
                <button type="button" onClick={() => setActiveShell(shell)} data-testid={"shell-tab-" + index}>
                  shell {index + 1}
                </button>
                {shells.length > 1 && (
                  <button
                    type="button"
                    aria-label={"Close shell " + (index + 1)}
                    className="hover:text-fg"
                    onClick={() => {
                      const rest = shells.filter((s) => s !== shell);
                      setShells(rest);
                      if (shell === activeShell) setActiveShell(rest[rest.length - 1] ?? 1);
                    }}
                  >
                    <Icon name="x" size={9} />
                  </button>
                )}
              </span>
            ))}
            <IconButton
              icon="plus"
              size={11}
              label="New shell"
              disabled={shells.length >= 6}
              onClick={() => {
                const next = Math.max(...shells) + 1;
                setShells([...shells, next]);
                setActiveShell(next);
              }}
              data-testid="shell-new"
            />
          </div>
        )}
        <div className="ml-auto flex items-center gap-0.5">
          <IconButton
            icon={expanded ? "collapse" : "expand"}
            size={12}
            label={expanded ? "Exit full screen (Esc)" : "Full screen"}
            onClick={() => setExpanded((value) => !value)}
            data-testid="work-panel-expand"
          />
          <IconButton
            icon="x"
            size={12}
            label="Hide panel"
            onClick={() => {
              setExpanded(false);
              setWorkPanel(null);
            }}
            data-testid="work-panel-close"
          />
        </div>
      </div>
      <div className="relative min-h-0 flex-1 overflow-hidden">
        {opened.has("files") && <FilesPanel visible={panel === "files"} />}
        {opened.has("terminal") &&
          shells.map((shell) => <TerminalView key={shell} visible={panel === "terminal" && shell === activeShell} />)}
        {opened.has("browser") && <BrowserView visible={panel === "browser"} />}
      </div>
    </div>
  );
}

function cssVar(name: string): string {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

function terminalTheme(): { background: string; foreground: string; cursor: string; selectionBackground: string } {
  return {
    background: cssVar("--hs-code-bg"),
    foreground: cssVar("--hs-fg"),
    cursor: cssVar("--hs-accent"),
    selectionBackground: cssVar("--hs-line-strong"),
  };
}

function TerminalView({ visible }: { visible: boolean }) {
  const host = useRef<HTMLDivElement | null>(null);
  const [generation, setGeneration] = useState(0);
  const [exited, setExited] = useState(false);
  const [starting, setStarting] = useState(true);
  const toastNow = useApp((s) => s.toastNow);
  const theme = useApp((s) => s.theme);
  const termRef = useRef<Terminal | null>(null);

  // Restyled in place: changing theme must not restart the shell.
  useEffect(() => {
    if (termRef.current !== null) termRef.current.options.theme = terminalTheme();
  }, [theme]);

  useEffect(() => {
    const node = host.current;
    if (node === null) return;
    let disposed = false;
    let termId: string | null = null;
    let source: EventSource | null = null;
    setExited(false);
    setStarting(true);

    const term = new Terminal({
      cursorBlink: true,
      fontFamily: cssVar("--font-mono") || "monospace",
      fontSize: 12,
      scrollback: 5000,
      theme: terminalTheme(),
    });
    termRef.current = term;
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(node);
    const fitNow = (): void => {
      if (node.clientWidth > 0 && node.clientHeight > 0) fit.fit();
    };
    fitNow();

    // Keystrokes are sent in order, one request at a time.
    let pending = "";
    let sending = false;
    const flush = (): void => {
      if (sending || pending === "" || termId === null) return;
      const data = pending;
      pending = "";
      sending = true;
      api
        .terminalInput(termId, data)
        .catch(() => undefined)
        .finally(() => {
          sending = false;
          flush();
        });
    };
    const send = (data: string): void => {
      pending += data;
      flush();
    };

    api
      .createTerminal(Math.max(term.cols, 10), Math.max(term.rows, 4))
      .then((created) => {
        if (disposed) {
          void api.closeTerminal(created.id).catch(() => undefined);
          return;
        }
        termId = created.id;
        setStarting(false);
        source = new EventSource("/api/terminals/" + encodeURIComponent(created.id) + "/events");
        source.addEventListener("data", (event) => {
          term.write(JSON.parse((event as MessageEvent<string>).data) as string);
        });
        source.addEventListener("exit", () => {
          term.write("\r\n\x1b[2m[process exited]\x1b[0m\r\n");
          source?.close();
          setExited(true);
        });

        if (created.pty) {
          term.onData(send);
          return;
        }
        // Plain pipes have no line editor, so the client echoes and sends whole lines.
        let line = "";
        term.onData((data) => {
          if (data === "\r") {
            term.write("\r\n");
            send(line + "\n");
            line = "";
          } else if (data === "\x7f") {
            if (line.length > 0) {
              line = line.slice(0, -1);
              term.write("\b \b");
            }
          } else if (data >= " ") {
            line += data;
            term.write(data);
          }
        });
      })
      .catch((error: unknown) => {
        if (!disposed) setStarting(false);
        toastNow(errorText(error), "error");
      });

    const observer = new ResizeObserver(() => {
      fitNow();
      if (termId !== null && term.cols >= 10 && term.rows >= 4) {
        void api.terminalResize(termId, term.cols, term.rows).catch(() => undefined);
      }
    });
    observer.observe(node);

    return () => {
      disposed = true;
      observer.disconnect();
      source?.close();
      if (termId !== null) void api.closeTerminal(termId).catch(() => undefined);
      termRef.current = null;
      term.dispose();
    };
  }, [generation, toastNow]);

  return (
    <div className={"absolute inset-0 flex-col overflow-hidden " + (visible ? "flex" : "hidden")} data-testid="terminal-view">
      <div ref={host} className="min-h-0 flex-1 overflow-hidden bg-code-bg p-1" />
      {starting && (
        <div className="pointer-events-none absolute inset-x-3 top-3">
          <Skeleton label="Starting a shell…" rows={2} testId="terminal-skeleton" />
        </div>
      )}
      {exited && (
        <button
          type="button"
          onClick={() => setGeneration((value) => value + 1)}
          className="absolute right-2 top-2 h-6 rounded-sm border border-line bg-surface-2 px-2 text-[11px] text-muted hover:text-fg"
          data-testid="terminal-restart"
        >
          Start a new shell
        </button>
      )}
    </div>
  );
}

/** The page itself, not a card or a field shown over it. */
function onPage(event: { target: EventTarget; currentTarget: EventTarget }): boolean {
  return event.target === event.currentTarget || (event.target as HTMLElement).dataset?.testid === "browser-frame";
}

function BrowserView({ visible }: { visible: boolean }) {
  const [address, setAddress] = useState("");
  const [isOpen, setIsOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  /** Navigations asked for here and not answered yet (the status only says "loading" once the next poll comes). */
  const [pending, setPending] = useState(0);
  /** False until the browser's state was read once. */
  const [known, setKnown] = useState(false);
  const addressBox = useRef<HTMLInputElement | null>(null);
  const [tabs, setTabs] = useState<Array<{ id: string; url: string | null; title: string | null; active: boolean }>>([]);
  const [title, setTitle] = useState("");
  const [frame, setFrame] = useState(0);
  const [size, setSize] = useState({ width: 1280, height: 800 });
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [picking, setPicking] = useState(false);
  const [inspecting, setInspecting] = useState(false);
  const [selection, setSelection] = useState<BrowserSelection | null>(null);
  const [, setComment] = useState("");
  /** Drawing over the page: the tool in hand and the marks so far. The view stops following the page meanwhile. */
  const [drawTool, setDrawTool] = useState<DrawTool | null>(null);
  const [marks, setMarks] = useState<Mark[]>([]);
  const [note, setNote] = useState("");
  /** The agent's own cursor on the page, and a question the page is asking. */
  const [agent, setAgent] = useState<Awaited<ReturnType<typeof api.browserStatus>>["agent"]>(undefined);
  const [question, setQuestion] = useState<Awaited<ReturnType<typeof api.browserStatus>>["question"]>(undefined);
  const [answerText, setAnswerText] = useState<string | null>(null);
  const [surface, setSurface] = useState({ width: 0, height: 0 });
  const [imgBox, setImgBox] = useState({ left: 0, top: 0, width: 0, height: 0 });
  const image = useRef<HTMLImageElement | null>(null);
  const drawing = drawTool !== null || marks.length > 0;
  const drawingRef = useRef(false);
  drawingRef.current = drawing;
  const editing = useRef(false);
  const commentBox = useRef<HTMLTextAreaElement | null>(null);
  const insertIntoComposer = useApp((s) => s.insertIntoComposer);

  const applyStatus = useCallback((status: Awaited<ReturnType<typeof api.browserStatus>>): void => {
    setKnown(true);
    setIsOpen(status.open);
    setLoading(status.loading);
    setTabs(status.tabs);
    if (status.question === undefined) setTitle(status.title ?? "");
    setAgent((prev) => (prev?.at === status.agent?.at ? prev : status.agent));
    setQuestion((prev) => (JSON.stringify(prev) === JSON.stringify(status.question) ? prev : status.question));
    if (status.question === undefined) setAnswerText(null);
    setSize((prev) => (prev.width === status.width && prev.height === status.height ? prev : { width: status.width, height: status.height }));
    // The screenshot only changes when the page did, so the image is not re-fetched on every poll.
    setFrame(status.revision);
    if (status.url !== null && !editing.current) setAddress(shownAddress(status.url));
  }, []);

  // Chromium starts as soon as the panel is shown, so the first address does not wait on a cold browser.
  useEffect(() => {
    if (visible) void api.browserPrewarm().catch(() => undefined);
  }, [visible]);

  // Keeps the page's viewport at the panel's own shape, so the screenshot fills it edge to edge (no bars).
  const surfaceBox = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!visible) return;
    const node = surfaceBox.current;
    if (node === null || typeof ResizeObserver === "undefined") return;
    let timer = 0;
    const push = (): void => {
      const width = Math.round(node.clientWidth);
      const height = Math.round(node.clientHeight);
      if (width < 40 || height < 40) return;
      // A phone-sized panel still gets a readable desktop layout; the page is scaled down to fit.
      const target = width < 720 ? { width: 720, height: Math.round((720 * height) / width) } : { width, height };
      void api.browserResize(target.width, target.height)
        .then(() => api.browserStatus())
        .then(applyStatus)
        .catch(() => undefined);
    };
    const look = (): void => setSurface({ width: node.clientWidth, height: node.clientHeight });
    look();
    const observer = new ResizeObserver(() => {
      look();
      window.clearTimeout(timer);
      timer = window.setTimeout(push, 180);
    });
    observer.observe(node);
    push();
    return () => {
      window.clearTimeout(timer);
      observer.disconnect();
    };
  }, [visible]);

  // The agent drives the same page, so the view follows it while visible.
  useEffect(() => {
    if (!visible) return;
    let cancelled = false;
    let timer = 0;
    const tick = (): void => {
      api
        .browserStatus()
        .then((status) => {
          if (cancelled || drawingRef.current) return;
          applyStatus(status);
          // Fast while the page is moving, calmer while it sits still (the frame itself is cached: this only
          // reads state). A panel the user cannot see polls slowly so it costs nothing in the background.
          const hidden = typeof document !== "undefined" && document.visibilityState === "hidden";
          timer = window.setTimeout(tick, hidden ? 1500 : status.loading || (status.agent !== undefined && status.serverNow - status.agent.at < 5000) ? 150 : 450);
        })
        .catch(() => {
          if (cancelled) return;
          setKnown(true);
          timer = window.setTimeout(tick, 1200);
        });
    };
    tick();
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [visible, applyStatus]);

  /** `navigation`: the page changes, so the panel shows that it is loading until the answer comes. */
  const run = (work: Promise<Awaited<ReturnType<typeof api.browserStatus>>>, navigation = false): void => {
    setError(null);
    setNotice(null);
    if (navigation) setPending((count) => count + 1);
    work
      .then((status) => {
        applyStatus(status);
        setNotice(status.navigation?.notice ?? null);
      })
      .catch((failure: unknown) => setError(errorText(failure)))
      .finally(() => {
        if (navigation) setPending((count) => Math.max(0, count - 1));
      });
  };
  const busy = loading || pending > 0;

  // What is done to the page goes one after the other, or fast typing arrives in the wrong order; waiting letters and scrolls are joined.
  const waiting = useRef<BrowserActionBody[]>([]);
  const sending = useRef(false);
  const act = (next: BrowserActionBody): void => {
    const last = waiting.current.at(-1);
    if (last?.action === "type" && next.action === "type") last.text += next.text;
    else if (last?.action === "scroll" && next.action === "scroll") last.deltaY += next.deltaY;
    else waiting.current.push({ ...next });
    if (sending.current) return;
    sending.current = true;
    setError(null);
    setNotice(null);
    void (async () => {
      for (let body = waiting.current.shift(); body !== undefined; body = waiting.current.shift()) {
        try {
          applyStatus(await api.browserAction(body));
        } catch (failure) {
          setError(errorText(failure));
        }
      }
      sending.current = false;
    })();
  };

  const clearSelection = useCallback((): void => {
    setPicking(false);
    setSelection(null);
    setComment("");
    void api.browserClearSelection().catch(() => undefined);
  }, []);

  // A hidden panel must not leave its outline on the page the agent sees.
  useEffect(() => {
    if (!visible) clearSelection();
  }, [visible, clearSelection]);

  /* Where the screenshot sits in the surface, so the drawing layer covers exactly it. */
  const measure = useCallback((): void => {
    const node = image.current;
    if (node === null) return;
    setImgBox({ left: node.offsetLeft, top: node.offsetTop, width: node.clientWidth, height: node.clientHeight });
  }, []);
  useEffect(() => {
    const node = image.current;
    if (node === null || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [isOpen, measure]);

  const stopDrawing = (): void => {
    setDrawTool(null);
    setMarks([]);
    setNote("");
  };

  const chooseTool = (tool: DrawTool): void => {
    if (picking || selection !== null) clearSelection();
    measure();
    setDrawTool(drawTool === tool ? null : tool);
  };

  const addDrawingToPrompt = (): void => {
    const node = image.current;
    if (node === null || marks.length === 0) return;
    renderAnnotated(node, marks, size.width, size.height)
      .then((file) => {
        insertIntoComposer(
          "Annotated screenshot of " + address + " (marked in red): " + (note.trim() === "" ? "look at what I marked and fix it." : note.trim()),
          [file],
        );
        stopDrawing();
      })
      .catch((failure: unknown) => setError(errorText(failure)));
  };

  const navigate = (): void => {
    editing.current = false;
    if (address.trim() === "") return;
    clearSelection();
    stopDrawing();
    run(api.browserNavigate(address.trim()), true);
  };

  const runToolbar = (action: "back" | "forward" | "reload"): void => {
    clearSelection();
    stopDrawing();
    run(api.browserAction({ action }), true);
  };

  /** Maps the clicked screenshot pixel back to the page's 1280×800 viewport. */
  const pickElement = (x: number, y: number): void => {
    if (inspecting) return;
    setInspecting(true);
    setError(null);
    api
      .browserSelect(x, y)
      .then((response) => {
        setSelection(response.selection);
        setPicking(false);
        setComment("");
        setFrame((value) => value + 1);
        requestAnimationFrame(() => commentBox.current?.focus());
      })
      .catch((failure: unknown) => setError(errorText(failure)))
      .finally(() => setInspecting(false));
  };

  // The page fills the panel; a page shown in another size (the agent looks at it as on a phone) keeps its shape, centred.
  const wide = size.width / Math.max(1, size.height);
  const fits = surface.height === 0 || Math.abs(wide / (surface.width / surface.height) - 1) < 0.04;
  const shape = fits ? undefined : { width: Math.min(surface.width, surface.height * wide), height: Math.min(surface.height, surface.width / wide) };

  return (
    <div
      className={"absolute inset-0 flex-col overflow-hidden " + (visible ? "flex" : "hidden")}
      data-testid="browser-view"
      onKeyDownCapture={(event) => {
        if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "l") {
          event.preventDefault();
          event.stopPropagation();
          addressBox.current?.select();
        }
      }}
    >
      <div className="flex h-8 shrink-0 items-center gap-1 border-b border-line px-1.5">
        <IconButton icon="chevron-right" className="rotate-180" size={12} label="Back" disabled={!isOpen} onClick={() => runToolbar("back")} />
        <IconButton icon="chevron-right" size={12} label="Forward" disabled={!isOpen} onClick={() => runToolbar("forward")} />
        <IconButton icon="refresh" size={12} label="Reload" disabled={!isOpen} onClick={() => runToolbar("reload")} />
        <IconButton
          icon="target"
          size={12}
          label={picking ? "Cancel element selection (Esc)" : "Select an element to annotate"}
          active={picking}
          disabled={!isOpen || inspecting}
          onClick={() => {
            if (picking) {
              clearSelection();
              return;
            }
            setSelection(null);
            setComment("");
            setDrawTool(null);
            setPicking(true);
          }}
          data-testid="browser-pick"
        />
        <IconButton icon="edit" size={12} label="Pencil: draw on the page" active={drawTool === "pencil"} disabled={!isOpen} onClick={() => chooseTool("pencil")} data-testid="browser-tool-pencil" />
        <IconButton icon="square" size={12} label="Rectangle: box an area" active={drawTool === "rect"} disabled={!isOpen} onClick={() => chooseTool("rect")} data-testid="browser-tool-rect" />
        <IconButton icon="type" size={12} label="Text: add a note on the page" active={drawTool === "text"} disabled={!isOpen} onClick={() => chooseTool("text")} data-testid="browser-tool-text" />
        {drawing && <IconButton icon="x" size={12} label="Stop drawing and clear the marks" onClick={stopDrawing} data-testid="browser-tool-close" />}
        <input
          ref={addressBox}
          value={address}
          onFocus={(event) => event.currentTarget.select()}
          onChange={(event) => {
            editing.current = true;
            setAddress(event.target.value);
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter") navigate();
          }}
          onBlur={() => {
            editing.current = false;
          }}
          placeholder="Search or type an address"
          spellCheck={false}
          className="h-6 min-w-0 flex-1 rounded-sm border border-line bg-surface-2 px-1.5 font-mono text-[11px] text-fg outline-none focus:border-accent"
          data-testid="browser-address"
          aria-label="Address"
        />
        {busy && <span className="shrink-0 animate-pulse font-mono text-[10px] text-accent" data-testid="browser-loading" role="status">Loading…</span>}
        {title !== "" && <span className="hidden max-w-[240px] truncate font-mono text-[10px] text-faint md:inline">{title}</span>}
      </div>
      {isOpen && tabs.length > 0 && (
        <div className="flex h-6 shrink-0 items-center gap-0.5 overflow-x-auto border-b border-line px-1" data-testid="browser-tabs" role="tablist">
          {tabs.map((tab) => (
            <div key={tab.id} className={"flex max-w-[160px] shrink-0 items-center rounded-sm border px-1 font-mono text-[10px] " + (tab.active ? "border-accent/60 bg-surface-2 text-fg" : "border-transparent text-muted hover:text-fg")}>
              <button type="button" role="tab" aria-selected={tab.active} className="min-w-0 truncate" onClick={() => run(api.browserActivateTab(tab.id), true)} data-testid="browser-tab" title={tab.url ?? ""}>
                {tab.title !== null && tab.title !== "" ? tab.title : tab.url !== null ? shownAddress(tab.url) : "New tab"}
              </button>
              <button type="button" aria-label="Close tab" className="ml-1 text-faint hover:text-fg" onClick={() => run(api.browserCloseTab(tab.id), true)} data-testid="browser-tab-close">
                ×
              </button>
            </div>
          ))}
          <button type="button" aria-label="New tab" className="shrink-0 px-1.5 font-mono text-[12px] text-muted hover:text-fg" onClick={() => run(api.browserNewTab(), true)} data-testid="browser-tab-new">
            +
          </button>
        </div>
      )}
      {error !== null && (
        <div className="shrink-0 border-b border-line px-2 py-1 font-mono text-[10px] text-fg" data-testid="browser-error">
          {error}
        </div>
      )}
      {error === null && notice !== null && (
        <div className="shrink-0 border-b border-line px-2 py-1 font-mono text-[10px] text-muted" data-testid="browser-notice">
          {notice}
        </div>
      )}
      <div
        ref={surfaceBox}
        className="relative flex min-h-0 flex-1 items-center justify-center overflow-hidden bg-canvas outline-none focus:ring-1 focus:ring-accent/50"
        tabIndex={0}
        data-testid="browser-surface"
        onWheel={(event) => {
          if (isOpen && !drawing && onPage(event)) act({ action: "scroll", deltaY: event.deltaY });
        }}
        onPaste={(event) => {
          const text = event.clipboardData.getData("text/plain");
          if (!isOpen || drawing || text === "" || !onPage(event)) return;
          event.preventDefault();
          act({ action: "type", text });
        }}
        onKeyDown={(event) => {
          if (event.key === "Escape" && (picking || selection !== null)) {
            event.preventDefault();
            clearSelection();
            return;
          }
          if (drawing) {
            if (event.key === "Escape") stopDrawing();
            if ((event.ctrlKey || event.metaKey) && event.key === "z") setMarks((all) => all.slice(0, -1));
            return;
          }
          // Keys typed into a card over the page (a comment, an answer) belong to that card.
          const next = isOpen && onPage(event) ? keyAction(event) : null;
          if (next === null) return;
          event.preventDefault();
          act(next);
        }}
      >
        {busy && (
          <div aria-hidden className="pointer-events-none absolute inset-0 z-20 bg-canvas/20 motion-reduce:bg-transparent" data-testid="browser-veil">
            <div className="absolute inset-x-0 top-0 h-0.5 animate-pulse bg-accent motion-reduce:animate-none" data-testid="browser-progress" />
          </div>
        )}
        {isOpen ? (
          <img
            ref={image}
            onLoad={measure}
            src={"/api/browser/screenshot?f=" + frame}
            alt={title !== "" ? "Page: " + title : "Browser page"}
            draggable={false}
            style={shape}
            className={
              (fits ? "h-full w-full " : "border border-line ") + "object-fill select-none " +
              (picking ? "cursor-crosshair" : "cursor-pointer")
            }
            data-testid="browser-frame"
            onClick={(event) => {
              const box = event.currentTarget.getBoundingClientRect();
              const x = Math.round(((event.clientX - box.left) / box.width) * size.width);
              const y = Math.round(((event.clientY - box.top) / box.height) * size.height);
              if (picking) pickElement(x, y);
              else act({ action: "click", x, y });
            }}
          />
        ) : !known || busy ? (
          <div className="flex h-full w-full items-center justify-center px-4">
            <div className="w-full max-w-[420px]">
              <Skeleton label={busy ? "Starting the browser and loading the page…" : "Checking the browser…"} rows={4} testId="browser-skeleton" />
            </div>
          </div>
        ) : (
          <div className="flex h-full w-full items-center justify-center px-4">
            <div className="max-w-md text-center text-[11px] leading-5 text-faint" data-testid="browser-empty">
              Type an address or words to search for above, then press Enter. The agent uses this same browser, and you can watch and take over at any time. It is
              Harness-Studio's own browser: your browser and its sign-ins are never used.
            </div>
          </div>
        )}

        {isOpen && agent !== undefined && imgBox.width > 0 && !drawing && (
          <div
            aria-hidden
            className="pointer-events-none absolute z-10 transition-[left,top] duration-200 ease-out motion-reduce:transition-none"
            style={{ left: imgBox.left + (agent.x / size.width) * imgBox.width, top: imgBox.top + (agent.y / size.height) * imgBox.height }}
            data-testid="browser-agent-cursor"
            data-action={agent.action}
          >
            <span key={agent.at} className="absolute -left-3 -top-3 h-6 w-6 animate-[ping_0.6s_ease-out_1] rounded-full border-2 border-accent opacity-0 motion-reduce:animate-none" />
            <svg width="18" height="20" viewBox="0 0 18 20" className="drop-shadow-md">
              <path d="M1 1l6 16 2.4-6.6L16 8z" className="fill-accent stroke-white" strokeWidth="1.5" strokeLinejoin="round" />
            </svg>
            <span className={"absolute whitespace-nowrap rounded-sm " + (agent.x > size.width * 0.8 ? "right-1 " : "left-4 ") + (agent.y > size.height * 0.92 ? "bottom-1 " : "top-4 ") + "bg-accent px-1.5 py-0.5 text-[10px] font-medium text-accent-fg shadow-md"}>Agent: {agent.action}</span>
          </div>
        )}

        {question !== undefined && (
          <div className="absolute inset-x-2 top-2 z-30 rounded-md border border-line-strong bg-surface p-2 shadow-xl" role="alertdialog" aria-label="The page asks" data-testid="browser-question">
            <div className="text-[10px] text-faint">This page asks</div>
            <div className="hs-scroll mt-0.5 max-h-32 overflow-y-auto whitespace-pre-wrap break-words text-[12px] text-fg">{question.message}</div>
            {question.type === "prompt" && (
              <input
                value={answerText ?? question.value}
                onChange={(event) => setAnswerText(event.target.value)}
                onKeyDown={(event) => event.stopPropagation()}
                aria-label="Your answer"
                className="mt-1 h-6 w-full rounded-sm border border-line bg-surface-2 px-1.5 text-[11px] text-fg outline-none focus:border-accent"
                data-testid="browser-question-text"
              />
            )}
            <div className="mt-1.5 flex justify-end gap-1">
              {question.type !== "alert" && (
                <button type="button" className="rounded-sm border border-line bg-surface-2 px-2 py-0.5 text-[11px] text-muted hover:text-fg" onClick={() => run(api.browserAction({ action: "answer", accept: false }))} data-testid="browser-question-cancel">
                  Cancel
                </button>
              )}
              <button type="button" className="rounded-sm border border-accent/50 bg-accent px-2 py-0.5 text-[11px] font-medium text-accent-fg hover:opacity-90" onClick={() => run(api.browserAction({ action: "answer", accept: true, ...(question.type === "prompt" ? { text: answerText ?? question.value } : {}) }))} data-testid="browser-question-ok">
                OK
              </button>
            </div>
          </div>
        )}

        {isOpen && drawTool !== null && imgBox.width > 0 && (
          <div className="absolute z-10" style={{ left: imgBox.left, top: imgBox.top, width: imgBox.width, height: imgBox.height }}>
            <AnnotationLayer width={size.width} height={size.height} tool={drawTool} marks={marks} onAdd={(mark) => setMarks((all) => [...all, mark])} />
          </div>
        )}
        {isOpen && drawTool === null && marks.length > 0 && imgBox.width > 0 && (
          <div className="pointer-events-none absolute z-10" style={{ left: imgBox.left, top: imgBox.top, width: imgBox.width, height: imgBox.height }}>
            <AnnotationLayer width={size.width} height={size.height} tool="pencil" marks={marks} onAdd={() => undefined} />
          </div>
        )}

        {marks.length > 0 && (
          <div className="absolute inset-x-2 bottom-2 z-20 rounded-md border border-danger/50 bg-surface p-2 shadow-lg" data-testid="browser-drawing-card">
            <textarea
              value={note}
              onChange={(event) => setNote(event.target.value)}
              onKeyDown={(event) => {
                event.stopPropagation();
                if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
                  event.preventDefault();
                  addDrawingToPrompt();
                }
              }}
              placeholder="What should change? (Ctrl+Enter to add the marked-up screenshot)"
              rows={2}
              className="hs-scroll block w-full resize-none rounded-sm border border-line bg-surface-2 px-1.5 py-1 text-[11px] leading-4 text-fg outline-none focus:border-accent"
              data-testid="browser-drawing-note"
              aria-label="What should change in the marked areas"
            />
            <div className="mt-1 flex items-center gap-1">
              <span className="flex-1 font-mono text-[10px] text-faint">{marks.length} mark{marks.length === 1 ? "" : "s"}</span>
              <button type="button" onClick={() => setMarks((all) => all.slice(0, -1))} className="rounded-sm border border-line bg-surface-2 px-2 py-0.5 font-mono text-[11px] text-muted hover:text-fg" data-testid="browser-drawing-undo">
                Undo
              </button>
              <button type="button" onClick={stopDrawing} className="rounded-sm border border-line bg-surface-2 px-2 py-0.5 font-mono text-[11px] text-muted hover:text-fg" data-testid="browser-drawing-clear">
                Clear
              </button>
              <button type="button" onClick={addDrawingToPrompt} className="rounded-sm border border-accent/50 bg-accent px-2 py-0.5 font-mono text-[11px] font-medium text-accent-fg hover:opacity-90" data-testid="browser-drawing-add">
                Add to prompt
              </button>
            </div>
          </div>
        )}

        {picking && (
          <div
            className="pointer-events-none absolute left-1/2 top-2 z-20 -translate-x-1/2 rounded-sm border border-accent/50 bg-surface px-2 py-1 font-mono text-[10px] text-accent shadow-lg"
            data-testid="browser-pick-hint"
          >
            {inspecting ? "Inspecting…" : "Click an element on the page to annotate it"}
          </div>
        )}

        {selection !== null && (
          <SelectionCard
            selection={selection}
            onClose={clearSelection}
            onAdd={(text, files) => {
              insertIntoComposer(text, files);
              clearSelection();
            }}
          />
        )}
      </div>
    </div>
  );
}
