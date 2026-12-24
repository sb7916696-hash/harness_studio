/**
 * A read-only look at one desktop app's window: is it there, can its accessibility tree be read, does it have a message box, a send
 * control, a model picker, is it asking for a sign-in, could it take a prompt and could its answer be read back. Nothing is typed,
 * clicked, focused or invoked: it only reads the window list and one UI-Automation snapshot. DesktopManager.inspect (desktop-agent.ts)
 * is the only caller and applies the user's consent and every refusal first.
 *
 * Everything here is generic (control types and names, never an app's id): an app whose tree shows no message box and no readable text
 * is "UNCONNECTABLE" for this transport, with the reason; one that shows a sign-in prompt instead of a message box needs the user.
 */
import type { DesktopWindow, WindowSnapshot, UiaNode } from "./driver.js";
import { findPicker } from "./desktop-control.js";
import { contentLines, findInput, norm, sendButtons } from "./heuristics.js";

export type DesktopAuthState = "signed-in" | "sign-in-required" | "unknown";

export interface DesktopInspection {
  appId: string;
  at: number;
  windowPresent: boolean;
  identity: { exe: string; title: string; version: string; pid: number } | null;
  /** The accessibility tree had readable text or a message box (Chromium builds it lazily; an app that draws its own UI shows none). */
  inspectable: boolean;
  controlCount: number;
  truncated: boolean;
  controls: { messageBox: boolean; sendControl: boolean; modelPicker: boolean; effortControl: boolean };
  authState: DesktopAuthState;
  /** A message box is there, so a prompt could be typed into it (not tried). */
  canReceivePrompt: boolean;
  /** Conversation text is readable from the tree, so a reply could be read back (not tried). */
  canReturnOutput: boolean;
  connectability: "CONNECTABLE" | "NEEDS_ATTENTION" | "UNCONNECTABLE";
  /** One plain sentence. */
  reason: string;
}

const SIGN_IN = /^(sign ?in|log ?in|sign ?up|create (an )?account|get started|continue with (google|apple|microsoft|email)|welcome back)\b/i;

export function authStateOf(nodes: UiaNode[], hasMessageBox: boolean): DesktopAuthState {
  const prompts = nodes.some((n) => (n.type === "Button" || n.type === "Hyperlink" || n.type === "Text") && !n.offscreen && SIGN_IN.test(norm(n.name)));
  if (prompts && !hasMessageBox) return "sign-in-required";
  if (hasMessageBox) return "signed-in";
  return "unknown";
}

/** Pure: judges one snapshot. No driver, no clock but the one given. */
export function inspectSnapshot(appId: string, win: DesktopWindow, snap: WindowSnapshot, now: number): DesktopInspection {
  const input = findInput(snap.nodes);
  const lines = contentLines(snap.nodes).filter((l) => norm(l) !== norm(snap.title));
  const messageBox = input !== null;
  const sendControl = input !== null && sendButtons(snap.nodes, input.node).length > 0;
  const modelPicker = findPicker(snap.nodes, undefined, win, "model") !== null;
  const effortControl = findPicker(snap.nodes, undefined, win, "effort") !== null;
  const inspectable = messageBox || lines.length > 0;
  const authState = authStateOf(snap.nodes, messageBox);
  const base = {
    appId, at: now, windowPresent: true,
    identity: { exe: win.exePath.replace(/^.*[\\/]/, ""), title: win.title, version: win.version, pid: win.pid },
    inspectable, controlCount: snap.nodes.length, truncated: snap.truncated,
    controls: { messageBox, sendControl, modelPicker, effortControl },
    authState, canReceivePrompt: messageBox, canReturnOutput: lines.length > 0,
  };
  if (!inspectable) return { ...base, connectability: "UNCONNECTABLE", reason: (win.className === "Chrome_CDP" ? "The DevTools page" : "UI Automation") + " shows no text and no message box in this window (" + snap.nodes.length + " controls): it draws its own interface or hides it from accessibility tools, so nothing could be typed or read." };
  if (authState === "sign-in-required") return { ...base, connectability: "NEEDS_ATTENTION", reason: "The window asks for a sign-in instead of showing a message box; Harness-Studio does not sign in for you." };
  if (!messageBox) return { ...base, connectability: "UNCONNECTABLE", reason: "The window is readable but no writable message box was found, so no prompt could be typed into it." };
  return { ...base, connectability: "CONNECTABLE", reason: "A message box" + (sendControl ? " and a send control are" : " is") + " visible and the window text is readable; press Connect to prove it with one test message." };
}

export function notRunningInspection(appId: string, now: number, reason: string): DesktopInspection {
  return { appId, at: now, windowPresent: false, identity: null, inspectable: false, controlCount: 0, truncated: false, controls: { messageBox: false, sendControl: false, modelPicker: false, effortControl: false }, authState: "unknown", canReceivePrompt: false, canReturnOutput: false, connectability: "NEEDS_ATTENTION", reason };
}
