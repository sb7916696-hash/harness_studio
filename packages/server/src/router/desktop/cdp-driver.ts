/**
 * The `electron-cdp` transport: a DesktopDriver (driver.ts) over the Chrome DevTools Protocol, for Chromium-based apps (Electron
 * chat apps, VS Code forks, Edge/Chrome app windows) that were started with `--remote-debugging-port=<port>`.
 *
 * Because it implements the same DesktopDriver interface as the UI-Automation driver, everything above it is shared and generic:
 * calibrate.ts finds the message box and the send control and measures when a reply has stopped streaming, desktop-control.ts reads
 * the model picker and starts a new chat, profiles.ts stores what was learned. Nothing here (and nothing above) names an app.
 *
 * What it does better than UI Automation: it reads the real DOM (roles, names, values, geometry) in one call instead of walking a
 * lazily built accessibility tree, types with trusted input events without moving the OS focus, and needs no clipboard.
 * What it never does: kill or restart the app, read password fields, click Regenerate / delete / upgrade / sign-out controls, or act on
 * anything the page says. The page's text is untrusted data, exactly as with UIA.
 *
 * Window = one DevTools "page" target. `hwnd` and snapshot `seq` are synthetic numbers in a range no real window handle uses, so the
 * hybrid driver (hybrid-driver.ts) can route a call to the right driver by the number alone.
 */
import { discoverDebugEndpoints, processChain, type DebugEndpoint } from "./cdp-launch.js";
import { DesktopDriverError, type DesktopDriver, type DesktopWindow, type DriverSupport, type ForegroundInfo, type InsertMode, type InsertResult, type SnapshotLimits, type UiaNode, type WindowSnapshot } from "./driver.js";

export const CDP_HWND_BASE = 7_000_000_000_000;
export const CDP_SEQ_BASE = 7_000_000_000;
/** The class name of a page that only fills the window while the app starts (or lies behind its real page). */
export const LOADING_PAGE = "Chrome_CDP_loading";
/** An inline picture or an empty page is not where an app shows its interface, unless the app gave it a title (a window it fills by script). */
export const isFiller = (url: string, title = ""): boolean => url === "" || /^chrome-error:/i.test(url)
  || (/^(?:data:|about:(?!srcdoc))/i.test(url) && (title.trim() === "" || /^(?:data|about):/i.test(title.trim())));
export const isCdpWindow = (w: { hwnd: number }): boolean => w.hwnd >= CDP_HWND_BASE;
export const isCdpSeq = (n: number): boolean => n >= CDP_SEQ_BASE;

interface Pending {
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
}

/** One WebSocket to one target. Requests are matched by id; a closed socket rejects everything waiting. */
export class CdpSession {
  private ws: WebSocket | null = null;
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  /** Snapshot bookkeeping, kept here because the DOM references live in the page of this target. */
  seq = 0;
  closed = false;

  constructor(readonly wsUrl: string, readonly targetId: string) {}

  async open(timeoutMs = 8000): Promise<void> {
    if (this.ws !== null) return;
    const ws = new WebSocket(this.wsUrl);
    this.ws = ws;
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new DesktopDriverError("START", "the DevTools socket did not open within " + timeoutMs + " ms")), timeoutMs);
      ws.addEventListener("open", () => { clearTimeout(t); resolve(); }, { once: true });
      ws.addEventListener("error", () => { clearTimeout(t); reject(new DesktopDriverError("START", "the DevTools socket could not be opened (" + this.wsUrl + ")")); }, { once: true });
    });
    ws.addEventListener("message", (ev: MessageEvent) => {
      let msg: { id?: number; result?: unknown; error?: { message?: string } };
      try { msg = JSON.parse(String(ev.data)) as typeof msg; } catch { return; }
      if (msg.id === undefined) return;
      const p = this.pending.get(msg.id);
      if (p === undefined) return;
      this.pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.error !== undefined) p.reject(new DesktopDriverError("CDP", msg.error.message ?? "DevTools error"));
      else p.resolve(msg.result);
    });
    ws.addEventListener("close", () => this.shut("the DevTools socket closed (the app was closed or restarted)"));
    await this.send("Runtime.enable", {}).catch(() => undefined);
    // The page believes it has focus, so typing works with the OS focus elsewhere and nothing is brought to the front.
    await this.send("Emulation.setFocusEmulationEnabled", { enabled: true }).catch(() => undefined);
  }

  send<T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}, timeoutMs = 20_000): Promise<T> {
    const ws = this.ws;
    if (ws === null || this.closed || ws.readyState !== WebSocket.OPEN) return Promise.reject(new DesktopDriverError("STOPPED", "the DevTools connection is closed"));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new DesktopDriverError("TIMEOUT", method + " did not answer within " + timeoutMs + " ms")); }, timeoutMs);
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
      ws.send(JSON.stringify({ id, method, params }));
    });
  }

  private shut(why: string): void {
    this.closed = true;
    for (const [, p] of this.pending) { clearTimeout(p.timer); p.reject(new DesktopDriverError("STOPPED", why)); }
    this.pending.clear();
  }

  close(): void {
    this.shut("closed");
    try { this.ws?.close(); } catch { /* already closed */ }
    this.ws = null;
  }
}

interface TargetInfo {
  id: string;
  type: string;
  title: string;
  url: string;
  webSocketDebuggerUrl?: string;
}

/**
 * What a rich text box holds, without its hint ("What can I help you with today?"), which some editors draw inside the box as an element of
 * their own that cannot be edited or clicked. Mentions and files the user put in cannot be edited either, but they are not hints.
 */
export const BOX_TEXT = `((e) => {
  const clean = (s) => (s || '').replace(/[\\u200b\\u2060\\ufeff]/g, '');
  const hint = (x) => x.hasAttribute('data-slate-placeholder') || x.hasAttribute('data-placeholder-text') || (/placeholder/i.test(typeof x.className === 'string' ? x.className : '') && (x.getAttribute('contenteditable') === 'false' || getComputedStyle(x).pointerEvents === 'none'));
  const hints = Array.from(e.querySelectorAll('[data-slate-placeholder],[data-placeholder-text],[class*="laceholder"]')).filter(hint);
  if (hints.length === 0) return clean(e.innerText);
  const real = Array.from(e.querySelectorAll('*')).concat(e).flatMap((x) => Array.from(x.childNodes)).filter((t) => t.nodeType === 3 && !hints.some((h) => h.contains(t))).map((t) => clean(t.data)).join('');
  return real.trim() === '' ? '' : clean(e.innerText);
})`;

/** The page script: walks the DOM and returns the controls and text of the page as UI-Automation-shaped nodes (see the header). */
const SNAPSHOT_SCRIPT = (maxNodes: number, maxChars: number, seq: number): string => `(() => {
  const MAXN = ${maxNodes}, MAXC = ${maxChars};
  const els = []; let nodes = []; let chars = 0, walked = 0, truncated = false, passwordField = false;
  const norm = (s) => (s || '').replace(/\\s+/g, ' ').trim();
  const SKIP = new Set(['SCRIPT','STYLE','NOSCRIPT','TEMPLATE','HEAD','META','LINK','SVG','CANVAS','VIDEO','AUDIO','IFRAME','OBJECT','EMBED']);
  const INLINE = new Set(['SPAN','B','I','EM','STRONG','CODE','SMALL','SUB','SUP','U','MARK','BR','WBR','ABBR','CITE','Q','S','DEL','INS','KBD','SAMP','VAR','TIME','FONT']);
  const TYPE = { button:'Button', link:'Hyperlink', textbox:'Edit', searchbox:'Edit', checkbox:'CheckBox', switch:'CheckBox', radio:'RadioButton', menuitemradio:'MenuItem', menuitemcheckbox:'MenuItem', menuitem:'MenuItem', combobox:'ComboBox', option:'ListItem', treeitem:'ListItem', tab:'TabItem', slider:'Slider' };
  const roleOf = (el) => {
    const r = (el.getAttribute('role') || '').trim().split(/\\s+/)[0].toLowerCase();
    if (r && TYPE[r]) return r;
    const tag = el.tagName;
    if (tag === 'BUTTON' || tag === 'SUMMARY') return 'button';
    if (tag === 'A' && el.hasAttribute('href')) return 'link';
    if (tag === 'TEXTAREA') return 'textbox';
    if (tag === 'SELECT') return 'combobox';
    if (tag === 'OPTION') return 'option';
    if (tag === 'INPUT') {
      const t = (el.type || 'text').toLowerCase();
      if (t === 'checkbox') return 'checkbox';
      if (t === 'radio') return 'radio';
      if (t === 'button' || t === 'submit' || t === 'reset' || t === 'image') return 'button';
      if (t === 'range') return 'slider';
      if (t === 'hidden') return '';
      if (t === 'search') return 'searchbox';
      return 'textbox';
    }
    const ce = el.getAttribute('contenteditable');
    if (ce !== null && ce.toLowerCase() !== 'false') return 'textbox';
    return '';
  };
  const nameOf = (el, role) => {
    const al = el.getAttribute('aria-label'); if (al && norm(al)) return norm(al);
    const lb = el.getAttribute('aria-labelledby');
    if (lb) { const t = lb.split(/\\s+/).map((i) => { const x = document.getElementById(i); return x ? norm(x.textContent) : ''; }).join(' ').trim(); if (t) return t; }
    if (el.labels && el.labels.length) { const t = norm(Array.from(el.labels).map((l) => l.textContent).join(' ')); if (t) return t; }
    if (role === 'textbox' || role === 'searchbox' || role === 'combobox') { const p = el.getAttribute('placeholder'); if (p && norm(p)) return norm(p); const tt = el.getAttribute('title'); if (tt && norm(tt)) return norm(tt); return ''; }
    if (el.tagName === 'INPUT' && (role === 'button')) return norm(el.value || el.getAttribute('alt') || '');
    const text = norm(el.innerText || el.textContent);
    if (text) return text.slice(0, 200);
    const tt = el.getAttribute('title'); if (tt && norm(tt)) return norm(tt);
    const img = el.querySelector && el.querySelector('img[alt]'); if (img && norm(img.getAttribute('alt'))) return norm(img.getAttribute('alt'));
    return '';
  };
  const vw = window.innerWidth, vh = window.innerHeight;
  const rectOf = (r) => [Math.round(r.left), Math.round(r.top), Math.round(r.right), Math.round(r.bottom)];
  const off = (r) => r.bottom < 0 || r.top > vh || r.right < 0 || r.left > vw;
  const add = (n, el) => { n.id = 'e' + els.length; els.push(el || null); nodes.push(n); chars += (n.name || '').length + (n.value || '').length; walked++; };
  const hidden = (el, cs) => cs.display === 'none' || el.hasAttribute('hidden') || el.getAttribute('aria-hidden') === 'true';
  const emitControl = (el, role) => {
    if (el.tagName === 'INPUT' && (el.type || '').toLowerCase() === 'password') { const p = el.getBoundingClientRect(); if (p.width > 0 && p.height > 0 && getComputedStyle(el).visibility !== 'hidden') passwordField = true; return; }
    const r = el.getBoundingClientRect();
    const tag = el.tagName;
    const native = tag === 'INPUT' || tag === 'TEXTAREA';
    const disabled = !!el.disabled || el.getAttribute('aria-disabled') === 'true';
    // A message box that offers suggestions calls itself a combo box: it is still somewhere to type.
    if (role === 'combobox' && (tag === 'TEXTAREA' || el.isContentEditable)) role = 'textbox';
    const type = TYPE[role];
    const n = { type, name: nameOf(el, role), automationId: el.id || el.getAttribute('data-testid') || el.getAttribute('name') || '', className: typeof el.className === 'string' ? el.className : '', rect: rectOf(r), focusable: !disabled, enabled: !disabled, offscreen: off(r), depth: 1 };
    if (role === 'textbox' || role === 'searchbox') {
      const ro = !!el.readOnly || el.getAttribute('aria-readonly') === 'true';
      n.readOnly = ro; n.value = native ? el.value : ${BOX_TEXT}(el).replace(/\\n$/, ''); n.focusable = !disabled && !ro;
    }
    const checked = el.getAttribute('aria-checked'), pressed = el.getAttribute('aria-pressed'), sel = el.getAttribute('aria-selected'), exp = el.getAttribute('aria-expanded');
    if (role === 'checkbox' || role === 'switch' || role === 'menuitemcheckbox') n.toggled = native && el.type === 'checkbox' ? !!el.checked : checked === 'true';
    else if (role === 'radio' || role === 'menuitemradio') n.selected = native && el.type === 'radio' ? !!el.checked : checked === 'true';
    else if (role === 'option' || role === 'tab' || role === 'treeitem') n.selected = sel === 'true' || (tag === 'OPTION' && !!el.selected);
    else if (pressed !== null) n.toggled = pressed === 'true';
    if (exp !== null) n.expanded = exp === 'true';
    add(n, el);
  };
  const emitText = (name, r, el, code) => {
    const t = (name || '').replace(/\\r\\n?/g, '\\n').trim();
    if (!t) return;
    add({ type: 'Text', name: t, automationId: '', className: '', rect: rectOf(r), focusable: false, enabled: true, offscreen: off(r), depth: 1, ...(code ? { code: true } : {}) }, null);
  };
  const simple = (el) => { for (const d of el.querySelectorAll('*')) { if (!INLINE.has(d.tagName) || roleOf(d)) return false; } return true; };
  // Code is one piece of text however a highlighter or an editor cuts it into elements: a file's content must arrive unbroken.
  const codeBox = (el, cs) => (el.tagName === 'PRE' || el.tagName === 'CODE' || cs.whiteSpace === 'pre') && !Array.from(el.querySelectorAll('*')).some((d) => roleOf(d));
  // A read-only "text box" that is not a form field is a viewer showing text (a code editor in a chat), not somewhere to type.
  const viewer = (el, role) => role === 'textbox' && el.tagName !== 'INPUT' && el.tagName !== 'TEXTAREA' && el.getAttribute('aria-disabled') !== 'true'
    && (el.getAttribute('aria-readonly') === 'true' || (el.getAttribute('contenteditable') === 'false' && el.getAttribute('aria-multiline') === 'true')) && norm(el.innerText) !== '';
  const walk = (el) => {
    // The reading limits are applied afterwards (oldest text goes first); this is only a stop for a runaway page.
    if (nodes.length >= Math.max(MAXN * 10, 40000) || chars >= Math.max(MAXC * 10, 4000000)) { truncated = true; return; }
    if (SKIP.has(el.tagName)) return;
    const cs = getComputedStyle(el);
    if (hidden(el, cs)) return;
    const role = roleOf(el);
    const shown = viewer(el, role);
    if (shown || (!role && codeBox(el, cs))) {
      // Inline code in a sentence is not a block, nor is a label in a code block's header (it only inherits the spacing).
      const text = el.innerText || el.textContent || '';
      const inPre = !!el.closest('pre');
      const block = shown || el.tagName === 'PRE'
        || (inPre ? el.tagName === 'CODE' || !!el.querySelector('code') || text.trim().includes('\\n') : el.tagName !== 'CODE' && cs.whiteSpace === 'pre' && cs.display !== 'inline');
      emitText(text, el.getBoundingClientRect(), el, block); return;
    }
    if (role) { emitControl(el, role); return; }
    const kids = el.shadowRoot ? Array.from(el.shadowRoot.children).concat(Array.from(el.children)) : Array.from(el.children);
    const own = Array.from(el.childNodes).filter((c) => c.nodeType === 3 && c.textContent.trim() !== '');
    if (own.length) {
      if (simple(el)) { const r = el.getBoundingClientRect(); emitText(el.innerText || el.textContent, r, el); return; }
      for (const t of own) { const rg = document.createRange(); rg.selectNodeContents(t); emitText(t.textContent, rg.getBoundingClientRect(), el); }
    }
    for (const k of kids) walk(k);
  };
  nodes.push({ id: 'doc', type: 'Document', name: document.title, automationId: '', className: '', rect: [0, 0, vw, vh], focusable: false, enabled: true, offscreen: false, depth: 0 });
  els.push(null);
  if (document.body) walk(document.body);
  // A long chat: the newest text and every control are kept, the oldest text is left out.
  if (nodes.length > MAXN || chars > MAXC) {
    truncated = true;
    const last = nodes.reduce((at, n, i) => (n.type === 'Text' ? i : at), -1);
    let count = nodes.length, size = chars;
    nodes = nodes.filter((n, i) => {
      if (n.type !== 'Text' || i === last || (count <= MAXN && size <= MAXC)) return true;
      count--; size -= (n.name || '').length;
      return false;
    });
  }
  window.__hv = { seq: ${seq}, els };
  return JSON.stringify({ title: document.title, rect: [0, 0, vw, vh], nodes, truncated, walked, passwordField });
})()`;

/** Key chords as `Input.dispatchKeyEvent` wants them. */
const NAMED: Record<string, { key: string; code: string; vk: number; text?: string }> = {
  ENTER: { key: "Enter", code: "Enter", vk: 13, text: "\r" },
  RETURN: { key: "Enter", code: "Enter", vk: 13, text: "\r" },
  ESCAPE: { key: "Escape", code: "Escape", vk: 27 },
  ESC: { key: "Escape", code: "Escape", vk: 27 },
  TAB: { key: "Tab", code: "Tab", vk: 9 },
  SPACE: { key: " ", code: "Space", vk: 32, text: " " },
  BACKSPACE: { key: "Backspace", code: "Backspace", vk: 8 },
  DELETE: { key: "Delete", code: "Delete", vk: 46 },
  UP: { key: "ArrowUp", code: "ArrowUp", vk: 38 },
  DOWN: { key: "ArrowDown", code: "ArrowDown", vk: 40 },
  LEFT: { key: "ArrowLeft", code: "ArrowLeft", vk: 37 },
  RIGHT: { key: "ArrowRight", code: "ArrowRight", vk: 39 },
  HOME: { key: "Home", code: "Home", vk: 36 },
  END: { key: "End", code: "End", vk: 35 },
};

export function parseChord(keys: string): { mods: number; key: { key: string; code: string; vk: number; text?: string } } {
  const parts = keys.split("+").map((p) => p.trim()).filter((p) => p !== "");
  let mods = 0;
  let key: { key: string; code: string; vk: number; text?: string } | null = null;
  for (const raw of parts) {
    const p = raw.toUpperCase();
    if (p === "CTRL" || p === "CONTROL") mods |= 2;
    else if (p === "ALT") mods |= 1;
    else if (p === "SHIFT") mods |= 8;
    else if (p === "META" || p === "WIN" || p === "CMD") mods |= 4;
    else if (NAMED[p] !== undefined) key = NAMED[p]!;
    else if (/^F([1-9]|1[0-2])$/.test(p)) key = { key: p, code: p, vk: 111 + Number(p.slice(1)) };
    else if (/^[A-Z]$/.test(p)) key = { key: (mods & 8) !== 0 ? p : p.toLowerCase(), code: "Key" + p, vk: p.charCodeAt(0) };
    else if (/^[0-9]$/.test(p)) key = { key: p, code: "Digit" + p, vk: p.charCodeAt(0) };
    else throw new DesktopDriverError("REFUSED", "the key " + JSON.stringify(raw) + " is not one Harness-Studio knows");
  }
  if (key === null) throw new DesktopDriverError("REFUSED", "no key in " + JSON.stringify(keys));
  return { mods, key };
}

/** Controls that are never clicked (the same list as the UI-Automation driver). */
const NEVER_CLICK = /regenerat|retry|try again|redo|delete|remove|clear chat|log ?out|sign ?out|purchase|buy|pay|upgrade|subscribe|get (plus|pro)/i;
const NEVER_OPEN = /regenerat|retry|delete|remove|log ?out|sign ?out|purchase|buy|pay|upgrade|subscribe/i;
const CLICKABLE = new Set(["Button", "MenuItem", "Hyperlink", "TabItem", "ListItem", "RadioButton", "CheckBox", "ComboBox"]);

export interface CdpDriverOptions {
  /** Where DevTools endpoints come from; default: the command lines of the program's running processes (cdp-launch.ts). */
  endpoints?: (target: { exe?: string; pids?: number[] }) => Promise<DebugEndpoint[]>;
  /** The process chain above a pid; default: read from the process list. */
  ancestors?: (pid: number) => Promise<Array<{ pid: number; exe: string }>>;
  /** Ports the launcher started (exe base name -> port), tried even before the process list shows them. */
  known?: Map<string, DebugEndpoint>;
}

export class CdpDriver implements DesktopDriver {
  private readonly sessions = new Map<string, CdpSession>();
  private readonly hwnds = new Map<number, { session: CdpSession; endpoint: DebugEndpoint; target: TargetInfo }>();
  private readonly hwndOf = new Map<string, number>();
  private nextHwnd = 1;
  private nextSeq = 1;
  private readonly known: Map<string, DebugEndpoint>;

  constructor(private readonly opts: CdpDriverOptions = {}) {
    this.known = opts.known ?? new Map();
  }

  supported(): DriverSupport {
    return typeof WebSocket === "function" ? { ok: true } : { ok: false, reason: "this Node has no WebSocket client (Node 22 or newer is needed for the DevTools transport)" };
  }

  /** Remembers a port a launcher started, so the next listWindows finds it at once. */
  remember(exe: string, endpoint: DebugEndpoint): void {
    this.known.set(exe.replace(/^.*[\\/]/, "").replace(/\.exe$/i, "").toLowerCase(), endpoint);
  }

  /** Drops a remembered port once the program that was started with it is gone, so a later owner of that port is never attached to. */
  forget(exe: string, port: number): void {
    const key = exe.replace(/^.*[\\/]/, "").replace(/\.exe$/i, "").toLowerCase();
    if (this.known.get(key)?.port === port) this.known.delete(key);
  }

  private async endpointsFor(target: { exe?: string; pids?: number[] }): Promise<DebugEndpoint[]> {
    const found = await (this.opts.endpoints ?? discoverDebugEndpoints)(target);
    const k = target.exe !== undefined ? this.known.get(target.exe.replace(/^.*[\\/]/, "").replace(/\.exe$/i, "").toLowerCase()) : undefined;
    return k !== undefined && !found.some((f) => f.port === k.port) ? [...found, k] : found;
  }

  /** Whether the program has a DevTools endpoint that answers (nothing is changed). */
  async attachable(target: { exe?: string; pids?: number[] }): Promise<boolean> {
    for (const e of await this.endpointsFor(target)) if ((await this.targets(e)).length > 0) return true;
    return false;
  }

  private async targets(e: DebugEndpoint): Promise<TargetInfo[]> {
    try {
      const r = await fetch("http://127.0.0.1:" + e.port + "/json/list", { signal: AbortSignal.timeout(2500) });
      if (!r.ok) return [];
      return ((await r.json()) as TargetInfo[]).filter((t) => t.type === "page" && t.webSocketDebuggerUrl !== undefined && !t.url.startsWith("devtools://") && !t.url.startsWith("chrome-extension://"));
    } catch { return []; }
  }

  private async version(e: DebugEndpoint): Promise<string> {
    try {
      const r = await fetch("http://127.0.0.1:" + e.port + "/json/version", { signal: AbortSignal.timeout(2000) });
      return String(((await r.json()) as { Browser?: string }).Browser ?? "");
    } catch { return ""; }
  }

  private async session(t: TargetInfo): Promise<CdpSession> {
    const cur = this.sessions.get(t.id);
    if (cur !== undefined && !cur.closed) return cur;
    const s = new CdpSession(t.webSocketDebuggerUrl!, t.id);
    await s.open();
    this.sessions.set(t.id, s);
    return s;
  }

  async listWindows(target: { exe?: string; pids?: number[] }): Promise<DesktopWindow[]> {
    const out: DesktopWindow[] = [];
    for (const e of await this.endpointsFor(target)) {
      const version = await this.version(e);
      // Some apps show a loading picture or an empty backdrop in a page of its own, beside the real one or before it is there.
      const pages = await this.targets(e);
      const real = pages.filter((t) => !isFiller(t.url, t.title));
      if (real.length === 0) {
        if (pages.length > 0) out.push({ hwnd: 0, pid: e.pid, title: "", className: LOADING_PAGE, rect: [0, 0, 0, 0], visible: false, exePath: e.exe, version, guardPids: [e.pid] });
        continue;
      }
      for (const t of real) {
        let hwnd = this.hwndOf.get(t.id);
        if (hwnd === undefined) { hwnd = CDP_HWND_BASE + this.nextHwnd++; this.hwndOf.set(t.id, hwnd); }
        let rect: [number, number, number, number] = [0, 0, 0, 0];
        let title = t.title;
        let visible = true;
        try {
          const s = await this.session(t);
          this.hwnds.set(hwnd, { session: s, endpoint: e, target: t });
          const v = await s.send<{ result: { value?: string } }>("Runtime.evaluate", { expression: "JSON.stringify({w:innerWidth,h:innerHeight,t:document.title,v:document.visibilityState})", returnByValue: true }, 6000);
          const info = JSON.parse(v.result.value ?? "{}") as { w?: number; h?: number; t?: string; v?: string };
          rect = [0, 0, info.w ?? 0, info.h ?? 0];
          title = info.t ?? title;
          // A hidden page (a window in the tray) is still driveable over CDP, so it counts as visible when it has a size.
          visible = (info.w ?? 0) > 0 && (info.h ?? 0) > 0;
        } catch { visible = false; }
        out.push({ hwnd, pid: e.pid, title, className: "Chrome_CDP", rect, visible, exePath: e.exe, version, guardPids: [e.pid] });
      }
    }
    return out;
  }

  ancestors(pid: number): Promise<Array<{ pid: number; exe: string }>> {
    return (this.opts.ancestors ?? processChain)(pid);
  }

  async foregroundInfo(): Promise<ForegroundInfo> {
    return { hwnd: 0, pid: 0, exe: "" };
  }

  /** Nothing to bring forward: typing goes straight into the page over DevTools, so no other window can receive it. */
  async foreground(window: DesktopWindow): Promise<{ ok: boolean; foreground: ForegroundInfo }> {
    const h = this.hwnds.get(window.hwnd);
    return { ok: h !== undefined && !h.session.closed, foreground: { hwnd: window.hwnd, pid: window.pid, exe: window.exePath } };
  }

  private live(window: DesktopWindow): { session: CdpSession; endpoint: DebugEndpoint; target: TargetInfo } {
    const h = this.hwnds.get(window.hwnd);
    if (h === undefined || h.session.closed) throw new DesktopDriverError("GUARD", "the DevTools page is gone (the window was closed): nothing was done");
    return h;
  }

  async snapshot(window: DesktopWindow, limits: SnapshotLimits = {}): Promise<WindowSnapshot> {
    const { session } = this.live(window);
    const seq = CDP_SEQ_BASE + this.nextSeq++;
    const r = await session.send<{ result: { value?: string }; exceptionDetails?: unknown }>("Runtime.evaluate", { expression: SNAPSHOT_SCRIPT(limits.maxNodes ?? 4000, limits.maxChars ?? 400_000, seq), returnByValue: true }, 30_000);
    if (r.exceptionDetails !== undefined || typeof r.result.value !== "string") throw new DesktopDriverError("CDP", "the page could not be read");
    const body = JSON.parse(r.result.value) as { title: string; rect: [number, number, number, number]; nodes: UiaNode[]; truncated: boolean; walked: number; passwordField?: boolean };
    session.seq = seq;
    return { seq, hwnd: window.hwnd, title: body.title, rect: body.rect, nodes: body.nodes, truncated: body.truncated, walked: body.walked, ...(body.passwordField === true ? { passwordField: true } : {}) };
  }

  private sessionOfSeq(seq: number): CdpSession {
    for (const h of this.hwnds.values()) if (h.session.seq === seq && !h.session.closed) return h.session;
    throw new DesktopDriverError("STALE", "that snapshot was replaced by a newer one");
  }

  /** The page object of a node of the snapshot `seq`, as a remote object id. */
  private async element(session: CdpSession, seq: number, id: string): Promise<string> {
    if (session.seq !== seq) throw new DesktopDriverError("STALE", "that snapshot was replaced by a newer one");
    const idx = Number(/^e(\d+)$/.exec(id)?.[1] ?? NaN);
    if (!Number.isInteger(idx)) throw new DesktopDriverError("STALE", "unknown control " + id);
    const r = await session.send<{ result: { objectId?: string; subtype?: string } }>("Runtime.evaluate", { expression: "window.__hv && window.__hv.seq === " + seq + " ? window.__hv.els[" + idx + "] : null", returnByValue: false }, 10_000);
    if (r.result.objectId === undefined || r.result.subtype === "null") throw new DesktopDriverError("STALE", "the control is no longer on the page");
    return r.result.objectId;
  }

  private async call<T>(session: CdpSession, objectId: string, fn: string, args: unknown[] = []): Promise<T> {
    const r = await session.send<{ result: { value?: T }; exceptionDetails?: { exception?: { description?: string } } }>("Runtime.callFunctionOn", { objectId, functionDeclaration: fn, arguments: args.map((value) => ({ value })), returnByValue: true, userGesture: true }, 20_000);
    if (r.exceptionDetails !== undefined) throw new DesktopDriverError("CDP", r.exceptionDetails.exception?.description?.split("\n")[0] ?? "the page raised an error");
    return r.result.value as T;
  }

  async readValue(snapshot: number, id: string): Promise<string | null> {
    const session = this.sessionOfSeq(snapshot);
    const oid = await this.element(session, snapshot, id);
    const v = await this.call<string | null>(session, oid, `function(){ if (this.tagName==='INPUT' && (this.type||'').toLowerCase()==='password') return null; return (this.tagName==='INPUT'||this.tagName==='TEXTAREA') ? this.value : (this.isContentEditable ? ${BOX_TEXT}(this) : null); }`);
    return v;
  }

  async insert(window: DesktopWindow, snapshot: number, id: string, text: string, mode: InsertMode): Promise<InsertResult> {
    const { session } = this.live(window);
    const oid = await this.element(session, snapshot, id);
    const prep = await this.call<{ err?: string; cur?: string }>(session, oid, `function(){ const e=this, tag=e.tagName; if (tag==='INPUT' && (e.type||'').toLowerCase()==='password') return {err:'PASSWORD'}; if (e.readOnly||e.disabled||e.getAttribute('aria-disabled')==='true') return {err:'READONLY'}; const native = tag==='INPUT'||tag==='TEXTAREA'; const cur = native ? e.value : ${BOX_TEXT}(e); e.focus(); return {cur: cur}; }`);
    if (prep.err === "PASSWORD") throw new DesktopDriverError("PASSWORD", "a password field is never typed into");
    if (prep.err === "READONLY") throw new DesktopDriverError("INSERT", "the control is read-only or disabled");
    if ((prep.cur ?? "").trim() !== "") throw new DesktopDriverError("NOT_EMPTY", "the message box already holds text; it was not overwritten");
    const useMode: "value" | "paste" = mode === "paste" ? "paste" : "value";
    // An editor that keeps its own copy of the text (Slate, Lexical) only takes typing once it was clicked into: otherwise the text shows and is dropped
    // again. The click goes to the page alone; the mouse pointer and the window in front stay where they are.
    const spot = await this.call<[number, number] | null>(session, oid, `function(){ if (!this.isContentEditable) return null; this.scrollIntoView({block:'nearest'}); const r=this.getBoundingClientRect(); const x=r.left+Math.min(30,r.width/2), y=r.top+Math.min(12,r.height/2); const at=document.elementFromPoint(x,y); return at!==null && (at===this || this.contains(at)) ? [x,y] : null; }`);
    const placed = spot !== null;
    if (spot !== null) {
      for (const type of ["mousePressed", "mouseReleased"]) await session.send("Input.dispatchMouseEvent", { type, x: spot[0], y: spot[1], button: "left", clickCount: 1 });
      await new Promise((r) => setTimeout(r, 180));
    }
    if (useMode === "value") {
      // Trusted input: the page sees beforeinput/input events exactly as if typed or pasted by the user.
      await session.send("Input.insertText", { text }, 30_000);
    } else {
      // Second way: set the value through the native setter (frameworks that track the value need this) or execCommand, then fire input.
      await this.call(session, oid, `function(t){ const e=this, tag=e.tagName; if (tag==='INPUT'||tag==='TEXTAREA') { const proto = tag==='INPUT' ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype; Object.getOwnPropertyDescriptor(proto,'value').set.call(e,t); e.dispatchEvent(new InputEvent('input',{bubbles:true,inputType:'insertText',data:t})); } else { e.focus(); document.execCommand('selectAll'); document.execCommand('insertText', false, t); } }`, [text]);
    }
    const key = text.replace(/\s+/g, " ").trim().slice(0, 30);
    // An app that redraws its box while it opens a chat puts another one in its place: the one with the cursor is read then.
    // An editor draws a long text a moment after it was typed: looked at after its next redraw, and for a while longer when it is not there yet.
    const arrived = async (): Promise<boolean> => (await this.call<string>(session, oid, `function(){ const e = this.isConnected ? this : document.activeElement; if (e===null) return ''; return (e.tagName==='INPUT'||e.tagName==='TEXTAREA') ? e.value : ${BOX_TEXT}(e); }`)).replace(/\s+/g, " ").trim().startsWith(key);
    if (placed) await new Promise((r) => setTimeout(r, 120));
    let there = await arrived();
    for (const until = Date.now() + 3000; !there && Date.now() < until; there = await arrived()) await new Promise((r) => setTimeout(r, 150));
    if (!there) throw new DesktopDriverError("INSERT", "the text did not arrive in the message box (" + useMode + ")");
    return { method: useMode, clipboardRestored: true };
  }

  async clear(snapshot: number, id: string): Promise<boolean> {
    const session = this.sessionOfSeq(snapshot);
    const oid = await this.element(session, snapshot, id);
    return this.call<boolean>(session, oid, `function(){ const e=this, tag=e.tagName; if (tag==='INPUT' && (e.type||'').toLowerCase()==='password') return false; e.focus(); if (tag==='INPUT'||tag==='TEXTAREA') { const proto = tag==='INPUT' ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype; Object.getOwnPropertyDescriptor(proto,'value').set.call(e,''); e.dispatchEvent(new InputEvent('input',{bubbles:true,inputType:'deleteContent'})); return true; } if (e.isContentEditable) { document.execCommand('selectAll'); document.execCommand('delete'); return true; } return false; }`);
  }

  async press(window: DesktopWindow, keys: string, focus?: { snapshot: number; id: string }): Promise<void> {
    const { session } = this.live(window);
    const chord = parseChord(keys);
    if (focus !== undefined) {
      const oid = await this.element(session, focus.snapshot, focus.id);
      await this.call(session, oid, `function(){ this.focus(); }`);
    }
    const plain = (chord.mods & ~8) === 0;
    const base = { modifiers: chord.mods, key: chord.key.key, code: chord.key.code, windowsVirtualKeyCode: chord.key.vk, nativeVirtualKeyCode: chord.key.vk };
    await session.send("Input.dispatchKeyEvent", { type: chord.key.text !== undefined && plain ? "keyDown" : "rawKeyDown", ...base, ...(chord.key.text !== undefined && plain ? { text: chord.key.text, unmodifiedText: chord.key.text } : {}) });
    await session.send("Input.dispatchKeyEvent", { type: "keyUp", ...base });
  }

  private async elementPoint(session: CdpSession, oid: string): Promise<{ x: number; y: number; name: string; type: string; enabled: boolean; sized: boolean; outside: boolean }> {
    return this.call(session, oid, `function(){ this.scrollIntoView({block:'center',inline:'center'}); const r=this.getBoundingClientRect(); const dis = !!this.disabled || this.getAttribute('aria-disabled')==='true'; const name = (this.getAttribute('aria-label')||this.innerText||this.value||this.getAttribute('title')||'').replace(/\\s+/g,' ').trim(); const x = Math.round(r.left+r.width/2), y = Math.round(r.top+r.height/2); return {x, y, name, type: this.tagName, enabled: !dis, sized: r.width>0 && r.height>0, outside: x < 0 || y < 0 || x > innerWidth || y > innerHeight}; }`);
  }

  private async click(session: CdpSession, x: number, y: number): Promise<void> {
    await session.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
    await session.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
    await session.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
  }

  async invoke(window: DesktopWindow, snapshot: number, id: string): Promise<string> {
    const { session } = this.live(window);
    const oid = await this.element(session, snapshot, id);
    const p = await this.elementPoint(session, oid);
    if (!p.enabled) throw new DesktopDriverError("REFUSED", "the control is disabled");
    if (NEVER_CLICK.test(p.name)) throw new DesktopDriverError("REFUSED", JSON.stringify(p.name) + " is never clicked");
    // Slid out of the window (a collapsed side bar) or drawn only on hover: the pointer cannot reach it, so the control itself is asked to act.
    if (p.outside || !p.sized) await this.call(session, oid, `function(){ this.click(); }`);
    else await this.click(session, p.x, p.y);
    return p.name;
  }

  async scroll(window: DesktopWindow, snapshot: number, id: string | undefined, direction: "up" | "down"): Promise<boolean> {
    const { session } = this.live(window);
    const move = `(e)=>{ const can=(x)=>x.scrollHeight>x.clientHeight+4 && /auto|scroll|overlay/.test(getComputedStyle(x).overflowY); while(e && !can(e)) e=e.parentElement;
      if(!e){ const all=[document.scrollingElement,...document.querySelectorAll('*')].filter((x)=>x && (x===document.scrollingElement ? x.scrollHeight>x.clientHeight+4 : can(x))); e=all.sort((a,b)=>b.clientWidth*b.clientHeight-a.clientWidth*a.clientHeight)[0]; }
      if(!e) return false; const at=e.scrollTop; e.scrollTop = at + ${direction === "up" ? "-" : ""}0.85*e.clientHeight; return e.scrollTop!==at; }`;
    if (id !== undefined) return this.call<boolean>(session, await this.element(session, snapshot, id), "function(){ return (" + move + ")(this); }");
    return (await session.send<{ result: { value?: boolean } }>("Runtime.evaluate", { expression: "(" + move + ")(null)", returnByValue: true }, 6000)).result.value === true;
  }

  async expand(window: DesktopWindow, snapshot: number, id: string): Promise<string> {
    const { session } = this.live(window);
    const oid = await this.element(session, snapshot, id);
    const p = await this.elementPoint(session, oid);
    if (!p.enabled || !p.sized) throw new DesktopDriverError("REFUSED", "the control cannot be opened");
    if (NEVER_OPEN.test(p.name)) throw new DesktopDriverError("REFUSED", JSON.stringify(p.name) + " is never opened");
    await this.click(session, p.x, p.y);
    return p.name;
  }

  /** In a page, a click is already the native way to press anything, so this is `invoke` by another name. */
  clickPoint(window: DesktopWindow, snapshot: number, id: string): Promise<string> {
    return this.invoke(window, snapshot, id);
  }

  /** A point inside the page (CSS pixels of the viewport). Refused outside the page. */
  async clickAt(window: DesktopWindow, point: [number, number]): Promise<void> {
    const { session } = this.live(window);
    const [x, y] = [Math.round(point[0]), Math.round(point[1])];
    const r = await session.send<{ result: { value?: boolean } }>("Runtime.evaluate", {
      expression: `(${x} >= 0 && ${y} >= 0 && ${x} <= innerWidth && ${y} <= innerHeight)`,
      returnByValue: true,
    }, 6000);
    if (r.result.value !== true) throw new DesktopDriverError("REFUSED", "the point is outside the page");
    await this.click(session, x, y);
  }

  abort(): void {
    // Pending requests are cancelled; the page connections stay (they are cheap and the next call needs them).
    for (const s of this.sessions.values()) {
      const pend = (s as unknown as { pending: Map<number, Pending> }).pending;
      for (const [, p] of pend) { clearTimeout(p.timer); p.reject(new DesktopDriverError("STOPPED", "stopped")); }
      pend.clear();
    }
  }

  close(): void {
    for (const s of this.sessions.values()) s.close();
    this.sessions.clear();
    this.hwnds.clear();
  }

  /** Test aid: the click set the transport allows. */
  static readonly clickable = CLICKABLE;
}
