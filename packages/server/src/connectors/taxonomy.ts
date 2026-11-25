/**
 * The taxonomy: every mechanism by which an AI coding CLI or a desktop app can be connected and
 * used, with an ease rank (lower = easier and more reliable), the name of the existing router
 * Transport/badge it aligns with, and the probe that tells whether it applies. Data only.
 */
import type { MechanismId } from "./types.js";

export type Subject = "cli" | "desktop" | "web";

export interface Mechanism {
  id: MechanismId;
  subject: Subject[];
  /** Lower = easier. Stable gaps leave room for new mechanisms. */
  ease: number;
  title: string;
  /** Existing router/connect.ts TransportBadge this maps to, or null when the router has none yet. */
  badge: "CLI-ACP" | "LOCAL-HTTP" | "CLI-HEADLESS" | "MCP-WORKER" | "PTY" | "DESKTOP" | "BROWSER" | null;
  /** Existing router/transports.ts Transport name, or null. */
  transport: "acp" | "headless" | "worker" | null;
  /** True when the router/controls code can drive it today; false = detected and reported only. */
  implementedInProduct: boolean;
  /** Whether the mechanism answers a prompt itself (false: it only provides tools). */
  answersPrompts: boolean;
  /** Probe ids (src/connectors/probes) that decide applicability. */
  probes: string[];
  reliability: "high" | "medium" | "low";
  speed: "fast" | "medium" | "slow";
  needs: string[];
  failureModes: string[];
}

export const MECHANISMS: readonly Mechanism[] = [
  {
    id: "acp", subject: ["cli"], ease: 10, title: "Agent Client Protocol over stdio (JSON-RPC)", badge: "CLI-ACP", transport: "acp",
    implementedInProduct: true, answersPrompts: true, probes: ["help", "acp-handshake"], reliability: "high", speed: "fast",
    needs: ["the CLI's acp subcommand or flag", "the CLI signed in or an API key"],
    failureModes: ["handshake ok but session/prompt needs auth (authMethods)", "protocolVersion mismatch", "stdout polluted by banner text"],
  },
  {
    id: "http-api", subject: ["cli"], ease: 12, title: "Local HTTP server (OpenAI-compatible /v1, Ollama, OpenCode-style)", badge: "LOCAL-HTTP", transport: null,
    implementedInProduct: true, answersPrompts: true, probes: ["help", "http-identify"], reliability: "high", speed: "fast",
    needs: ["a serve subcommand or --server flag", "a free local port"],
    failureModes: ["port clash", "server binds a random port not printed", "auth token required"],
  },
  {
    id: "headless-structured", subject: ["cli"], ease: 20, title: "Headless one-shot with structured output (json / stream-json / ndjson)", badge: "CLI-HEADLESS", transport: "headless",
    implementedInProduct: true, answersPrompts: true, probes: ["help", "subcommand-help"], reliability: "high", speed: "medium",
    needs: ["a prompt flag or exec/run subcommand", "an output-format flag"],
    failureModes: ["stdin left open (hang)", "approval prompt blocks", "events without a final result", "login required"],
  },
  {
    id: "headless-text", subject: ["cli"], ease: 25, title: "Headless one-shot with plain text output (-p / --message / exec / run)", badge: "CLI-HEADLESS", transport: "headless",
    implementedInProduct: true, answersPrompts: true, probes: ["help"], reliability: "medium", speed: "medium",
    needs: ["a prompt flag or exec/run subcommand"],
    failureModes: ["decoration mixed into the answer", "no way to tell the end of the answer from a crash", "approval prompt"],
  },
  {
    id: "mcp-worker", subject: ["cli"], ease: 30, title: "MCP: the CLI is an MCP server (tools for us) or an MCP client (pulls our tasks)", badge: "MCP-WORKER", transport: "worker",
    implementedInProduct: true, answersPrompts: false, probes: ["help", "mcp-initialize"], reliability: "medium", speed: "medium",
    needs: ["an mcp subcommand/flag", "for the client direction: the user adds our MCP server to the CLI"],
    failureModes: ["server mode exposes tools but does not answer prompts", "client must be told to poll"],
  },
  {
    id: "pty", subject: ["cli"], ease: 40, title: "PTY driving of a REPL/TUI (prompt detection, bracketed paste, ANSI stripping, idle detection)", badge: "PTY", transport: null,
    implementedInProduct: true, answersPrompts: true, probes: ["pty-sniff"], reliability: "medium", speed: "slow",
    needs: ["a pseudo-terminal (node-pty / ConPTY)"],
    failureModes: ["prompt regex mismatch", "full-screen TUI redraws", "update/trust dialogs at start", "spinner mistaken for output"],
  },
  {
    id: "electron-cdp", subject: ["desktop"], ease: 50, title: "Electron/Chromium app over CDP (--remote-debugging-port)", badge: "DESKTOP", transport: null,
    implementedInProduct: false, answersPrompts: true, probes: ["desktop-files", "cdp-live"], reliability: "medium", speed: "fast",
    needs: ["relaunch of the app with --remote-debugging-port=N (or it already has one)"],
    failureModes: ["app blocks the switch (fuse EnableNodeCliInspectArguments off does not stop the port, but some apps refuse relaunch)", "single-instance lock hands over to the running copy", "--remote-allow-origins needed for raw WebSocket clients"],
  },
  {
    id: "webview2-cdp", subject: ["desktop"], ease: 52, title: "WebView2/Tauri app over CDP (WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS)", badge: "DESKTOP", transport: null,
    implementedInProduct: false, answersPrompts: true, probes: ["desktop-files", "cdp-live"], reliability: "medium", speed: "fast",
    needs: ["relaunch with the environment variable set", "one port per all WebView2 controls of the process"],
    failureModes: ["app sets AdditionalBrowserArguments itself (overrides the variable)", "policy blocks the flag"],
  },
  {
    id: "browser-cdp", subject: ["web"], ease: 45, title: "Web app / PWA in our own browser over CDP", badge: "BROWSER", transport: null,
    implementedInProduct: true, answersPrompts: true, probes: ["cdp-live"], reliability: "high", speed: "fast",
    needs: ["the page reachable in a browser we control"], failureModes: ["login wall", "bot detection (never bypassed)"],
  },
  {
    id: "uia", subject: ["desktop"], ease: 60, title: "UI Automation (Value/Invoke/Text patterns; MSAA fallback)", badge: "DESKTOP", transport: null,
    implementedInProduct: true, answersPrompts: true, probes: ["uia-sniff"], reliability: "medium", speed: "medium",
    needs: ["Windows accessibility consent", "an accessible control tree"],
    failureModes: ["empty tree (Chromium without accessibility, custom-drawn UI)", "focus stolen", "ValuePattern read-only: falls back to paste"],
  },
  {
    id: "java-access-bridge", subject: ["desktop"], ease: 65, title: "Java Access Bridge (Swing/AWT)", badge: "DESKTOP", transport: null,
    implementedInProduct: false, answersPrompts: true, probes: ["desktop-files", "uia-sniff"], reliability: "low", speed: "slow",
    needs: ["the Java Access Bridge enabled (jabswitch -enable)", "WindowsAccessBridge-64.dll"],
    failureModes: ["bridge disabled", "bitness mismatch"],
  },
  {
    id: "deeplink", subject: ["desktop"], ease: 70, title: "Vendor deep link / URL scheme (one-way prompt hand-off)", badge: null, transport: null,
    implementedInProduct: false, answersPrompts: false, probes: ["desktop-files"], reliability: "low", speed: "fast",
    needs: ["a registered URL scheme"], failureModes: ["no way to read the answer back"],
  },
  {
    id: "clipboard-sendinput", subject: ["desktop"], ease: 75, title: "Clipboard + SendInput (last resort)", badge: "DESKTOP", transport: null,
    implementedInProduct: true, answersPrompts: true, probes: [], reliability: "low", speed: "slow",
    needs: ["window focus"], failureModes: ["focus loss types into the wrong window", "clipboard clobbered"],
  },
  {
    id: "ocr-vision", subject: ["desktop"], ease: 80, title: "OCR / vision on screenshots", badge: null, transport: null,
    implementedInProduct: false, answersPrompts: true, probes: [], reliability: "low", speed: "slow",
    needs: ["a vision model or OCR engine", "a visible window"], failureModes: ["misreads", "slow", "needs the window unobscured"],
  },
  {
    id: "human-like", subject: ["desktop"], ease: 90, title: "Human-like last resort: launch/find the window, paste or type the prompt, send, wait for the reply to settle, read the new text back", badge: "DESKTOP", transport: null,
    implementedInProduct: true, answersPrompts: true, probes: ["desktop-files", "uia-sniff"], reliability: "low", speed: "slow",
    needs: ["a visible window", "desktop control allowed (single switch)", "for background mode: UIA value + invoke patterns; otherwise the window comes forward briefly"],
    failureModes: ["no-input-found", "send-not-confirmed", "no-reply", "unreadable (empty accessibility tree)", "foreground could not be restored", "clipboard held by another program"],
  },
];

export const mechanismById = (id: MechanismId): Mechanism => {
  const m = MECHANISMS.find((x) => x.id === id);
  if (m === undefined) throw new Error("unknown mechanism " + id);
  return m;
};

/** The ease ordering required by the owner: official API/ACP > structured headless > PTY > CDP > UIA > OCR. */
export const EASE_ORDER: readonly MechanismId[] = [...MECHANISMS].sort((a, b) => a.ease - b.ease).map((m) => m.id);
