/**
 * Why a desktop program cannot be driven, with a distinct and honest reason per common case. Pure: input is what a read-only probe already
 * found (the install-folder frameworks, the file names seen, the program's name, an optional window class); nothing is started or touched.
 * Static evidence cannot prove a window is DRM-protected or that a game really draws everything itself, so those sentences say "shows" or
 * "looks like", never "is".
 */
import path from "node:path";
import type { FrameworkEvidence } from "../../connectors/probes/desktop.js";

export type UnconnectableCode = "remote-desktop" | "drm" | "game-engine" | "java-no-access-bridge" | "flutter-no-semantics" | "none";

export interface UnconnectableInput {
  exePath: string;
  frameworks: FrameworkEvidence[];
  /** File names seen in the install folder (any case). */
  files?: Iterable<string>;
  windowClass?: string;
  /** Whether the Java Access Bridge is installed and enabled; undefined = not checked (reported as not checked, never as absent). */
  javaAccessBridge?: boolean;
}

export interface UnconnectableFinding {
  code: UnconnectableCode;
  reason: string;
}

const REMOTE_EXES = /^(mstsc|msrdc|msrdcw|vmconnect|vmplayer|vmware|vmware-view|virtualboxvm|virtualbox|parsec|parsecd|anydesk|teamviewer|rustdesk|moonlight|wfica32|cdviewer|vncviewer|tightvnc|realvnc|xfreerdp|sunshine|nomachine|nxplayer)\.exe$/i;
const REMOTE_CLASSES = /^(TscShellContainerClass|VMWindow|VMconnect)/i;
const DRM_FILES = ["easyanticheat", "easyanticheat_eos", "beservice.exe", "beclient_x64.dll", "battleye", "vgc.exe", "playready", "wvcdm.dll"];

export function classifyUnconnectable(input: UnconnectableInput): UnconnectableFinding {
  const exe = path.basename(input.exePath);
  const files = new Set([...(input.files ?? [])].map((f) => f.toLowerCase()));
  const has = (id: string) => input.frameworks.some((f) => f.framework === id);

  // 1. Remote desktop / VM windows: what is on screen is a picture of another computer, so the local accessibility tree holds only the viewer's frame.
  if (REMOTE_EXES.test(exe) || (input.windowClass !== undefined && REMOTE_CLASSES.test(input.windowClass))) {
    return { code: "remote-desktop", reason: exe + " looks like a remote-desktop or virtual-machine viewer: its window shows another computer's screen as pixels, so UI Automation sees only the viewer's own frame and typing would go to the remote machine. Drive the program inside the remote machine instead (run Harness-Studio there), not this window." };
  }
  // 2. DRM / anti-cheat protected windows: capture and automation are deliberately blocked; trying would be an attempt to defeat the protection.
  const drm = DRM_FILES.filter((f) => files.has(f));
  if (drm.length > 0) {
    return { code: "drm", reason: "its install folder shows copy-protection or anti-cheat parts (" + drm.join(", ") + "). Such windows may hide their content from screen capture and automation on purpose, and Harness-Studio does not try to get around that. This is read from file names only; it was not tested on a live window." };
  }
  // 3. Games / engines: the whole window is drawn by the engine.
  if (has("game-engine")) {
    return { code: "game-engine", reason: "its install folder shows a game engine or graphics runtime (" + (input.frameworks.find((f) => f.framework === "game-engine")?.evidence.join(", ") ?? "") + "): the interface is drawn by the engine itself, so there is no accessibility tree to read or type into, and no DevTools port. Only screen capture plus OCR could read it, which is unreliable and not a way Harness-Studio drives." };
  }
  // 4. Java without the Access Bridge.
  if (has("java") && !has("electron") && !has("chromium")) {
    if (input.javaAccessBridge === true) return { code: "none", reason: "" };
    const state = input.javaAccessBridge === false ? "not installed or not enabled here (enable it with jabswitch -enable, then restart the program)" : "not checked here (enable it with jabswitch -enable and restart the program)";
    return { code: "java-no-access-bridge", reason: "it is a Java program (Swing/AWT/JavaFX). Windows UI Automation shows such windows only through the Java Access Bridge, which is " + state + ". Harness-Studio has no Java Access Bridge driver yet, so this window is not driven." };
  }
  // 5. Flutter: a UIA tree exists only when the app turns semantics on.
  if (has("flutter") && !has("electron") && !has("webview2")) {
    return { code: "flutter-no-semantics", reason: "it is a Flutter program (flutter_windows.dll). Flutter draws its own widgets and exposes a UI Automation tree only when its semantics are switched on, which the app decides. The install folder cannot tell whether they are on, so it is not proven and not driven until a live window shows a real tree." };
  }
  return { code: "none", reason: "" };
}
