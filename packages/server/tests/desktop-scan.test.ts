/**
 * The scan finds apps from files alone (install folders, config folders, PATH), so these run
 * without the registry or process probes: a fake machine in a temp folder.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { APP_REGISTRY, looksLikeAi, matchApp, powershellJson, rowsOf, scanDesktopApps, widerPath } from "../src/desktop-scan.js";

function fakeMachine(): { env: NodeJS.ProcessEnv; home: string; local: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "thevel-scan-"));
  const home = path.join(root, "home");
  const local = path.join(home, "AppData", "Local");
  const roaming = path.join(home, "AppData", "Roaming");
  for (const dir of [path.join(local, "Programs"), roaming, path.join(root, "pf"), path.join(root, "pf86"), path.join(root, "bin")]) fs.mkdirSync(dir, { recursive: true });
  return { env: { LOCALAPPDATA: local, APPDATA: roaming, ProgramFiles: path.join(root, "pf"), "ProgramFiles(x86)": path.join(root, "pf86"), PATH: path.join(root, "bin") }, home, local };
}

const exe = (file: string) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "stub");
};

describe("desktop scan", () => {
  it("finds Freebuff and both Antigravity apps by the folders their installers use", async () => {
    const m = fakeMachine();
    exe(path.join(m.local, "Programs", "@codebufffreebuff-desktop", "Freebuff.exe"));
    exe(path.join(m.local, "Programs", "antigravity", "Antigravity.exe"));
    exe(path.join(m.local, "Programs", "Antigravity IDE", "Antigravity IDE.exe"));
    exe(path.join(m.local, "antigravity-updater", "x.exe"));
    const apps = await scanDesktopApps(undefined, { env: m.env, home: m.home, filesOnly: true });
    const ids = apps.map((a) => a.id);
    expect(ids).toEqual(expect.arrayContaining(["freebuff", "antigravity", "antigravity-ide"]));
    // Two different apps, not folded into one.
    expect(apps.find((a) => a.id === "antigravity")!.path).toMatch(/Antigravity\.exe$/);
    expect(apps.find((a) => a.id === "antigravity-ide")!.path).toMatch(/Antigravity IDE\.exe$/);
    const freebuff = apps.find((a) => a.id === "freebuff")!;
    expect(freebuff.reasonCode).toBe("GUI_ONLY_NO_PROGRAMMATIC_INTERFACE");
    expect(freebuff.fixHint).not.toBe("");
    expect(freebuff.evidence.length).toBeGreaterThan(0);
  });

  it("lists an AI app the registry has never heard of, as a candidate (no vendor list needed)", async () => {
    const m = fakeMachine();
    exe(path.join(m.local, "Programs", "Zorblax Copilot", "Zorblax.exe"));
    const apps = await scanDesktopApps(undefined, { env: m.env, home: m.home, filesOnly: true });
    const found = apps.find((a) => a.name.toLowerCase().includes("zorblax"));
    expect(found?.reasonCode).toBe("UNRECOGNIZED_CANDIDATE");
    expect(found?.status).toBe("candidate");
  });

  it("an app added by path is scanned too", async () => {
    const m = fakeMachine();
    const elsewhere = path.join(m.home, "tools", "MyDeepseek Studio", "studio.exe");
    exe(elsewhere);
    const apps = await scanDesktopApps(undefined, { env: m.env, home: m.home, filesOnly: true, extraPaths: [path.dirname(elsewhere)] });
    expect(apps.some((a) => a.sources.includes("added by you"))).toBe(true);
  });

  it("a program the user added by path is a desktop candidate even when its name says nothing about AI", async () => {
    const m = fakeMachine();
    const folder = path.join(m.local, "Programs", "freecode");
    exe(path.join(folder, "freecode.exe"));
    const apps = await scanDesktopApps(undefined, { env: m.env, home: m.home, filesOnly: true, extraPaths: [folder] });
    const found = apps.find((a) => a.name === "freecode");
    expect(found?.status).toBe("candidate");
    // Its folder is looked into for the program itself.
    expect(found?.path).toBe(path.join(folder, "freecode.exe"));
    expect(found?.sources).toContain("added by you");
  });

  it("a settings folder without the app says the app is missing", async () => {
    const m = fakeMachine();
    fs.mkdirSync(path.join(m.env.APPDATA!, "Freebuff"), { recursive: true });
    const apps = await scanDesktopApps(undefined, { env: m.env, home: m.home, filesOnly: true });
    expect(apps.find((a) => a.id === "freebuff")?.reasonCode).toBe("NOT_INSTALLED_BUT_REFERENCED");
  });

  it("a cache folder under a window app's name is not the app", async () => {
    const m = fakeMachine();
    exe(path.join(m.local, "copilot", "pkg", "win32-x64", "1.0.0", "tools", "helper.exe"));
    const cache = await scanDesktopApps(undefined, { env: m.env, home: m.home, filesOnly: true });
    expect(cache.find((a) => a.id === "copilot")?.reasonCode).toBe("NOT_INSTALLED_BUT_REFERENCED");
    exe(path.join(m.local, "Programs", "Copilot", "app-2.0", "Copilot.exe"));
    const real = await scanDesktopApps(undefined, { env: m.env, home: m.home, filesOnly: true });
    expect(real.find((a) => a.id === "copilot")?.reasonCode).toBe("GUI_ONLY_NO_PROGRAMMATIC_INTERFACE");
  });

  it("a command of the same name on PATH is not the app, and an empty folder is no app at all", async () => {
    const m = fakeMachine();
    // The smallest header Windows would read, saying "console program" (subsystem 3).
    const console3 = Buffer.alloc(400);
    console3.write("MZ", 0, "latin1");
    console3.writeUInt32LE(64, 0x3c);
    console3.write("PE\0\0", 64, "latin1");
    console3.writeUInt16LE(3, 64 + 24 + 68);
    fs.writeFileSync(path.join(m.env.PATH!, "copilot.exe"), console3);
    fs.writeFileSync(path.join(m.env.PATH!, "opencode.cmd"), "@echo off");
    fs.mkdirSync(path.join(m.local, "Zorblax AI Chat", "Cache"), { recursive: true });
    const apps = await scanDesktopApps(undefined, { env: m.env, home: m.home, filesOnly: true });
    expect(apps.filter((a) => ["copilot", "opencode-desktop"].includes(a.id) || /zorblax/i.test(a.name)).map((a) => a.id + " " + a.reasonCode)).toEqual([]);
  });

  it("a local runtime's test result changes its reason", async () => {
    const m = fakeMachine();
    exe(path.join(m.local, "Programs", "Ollama", "ollama app.exe"));
    const before = await scanDesktopApps(undefined, { env: m.env, home: m.home, filesOnly: true });
    expect(before.find((a) => a.id === "ollama")?.reasonCode).toBe("READY_NOT_TESTED");
    const failed = new Map([["ollama", { ok: false, at: 1, ms: 5, pid: null, model: null, excerpt: "", error: "ECONNREFUSED" }]]);
    const after = await scanDesktopApps(undefined, { env: m.env, home: m.home, filesOnly: true, handshakes: failed });
    const ollama = after.find((a) => a.id === "ollama")!;
    expect(ollama.reasonCode).toBe("PORT_UNREACHABLE");
    expect(ollama.fixHint).toMatch(/ollama serve/);
  });

  it("matching keeps helpers and look-alikes apart", () => {
    expect(matchApp("C:\\x\\Programs\\Antigravity IDE\\Antigravity IDE.exe")?.id).toBe("antigravity-ide");
    expect(matchApp("C:\\x\\Programs\\antigravity\\Antigravity.exe")?.id).toBe("antigravity");
    expect(matchApp("C:\\x\\.local\\bin\\claude.exe")?.id).not.toBe("claude");
    // "code.exe" is inside "opencode.exe": OpenCode Desktop must not be taken for Visual Studio Code.
    expect(matchApp("C:\\x\\Programs\\@opencode-aidesktop\\OpenCode.exe")?.id).toBe("opencode-desktop");
    expect(matchApp("C:\\x\\Programs\\Microsoft VS Code\\Code.exe")?.id).toBe("vscode");
    expect(matchApp("C:\\x\\Programs\\Something\\opencode.exe")?.id).not.toBe("vscode");
    expect(looksLikeAi("C:\\Dell\\SubAgent")).toBeNull();
    expect(looksLikeAi("C:\\x\\FooGPT\\foo.exe")).toBeNull();
    expect(looksLikeAi("C:\\x\\My Ollama Panel")).toBe("ollama");
    expect(new Set(APP_REGISTRY.map((a) => a.id)).size).toBe(APP_REGISTRY.length);
  });
});

describe("the scan on a computer unlike this one", () => {
  it.runIf(process.platform === "win32")("keeps the programs it read when one registry place does not exist there", async () => {
    // Windows' own programs folder is always there; the second key never is. PowerShell ends with code 1.
    const rows = await powershellJson<{ PSChildName: string }>("Get-ItemProperty 'HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\*','HKCU:\\Software\\NoSuchKeyOfHarnessStudio\\*' -ErrorAction SilentlyContinue | Select-Object PSChildName");
    expect(rows.length).toBeGreaterThan(0);
  }, 60_000);

  it("reads one row, many rows, and nothing from a broken list", () => {
    expect(rowsOf('{"a":1}')).toEqual([{ a: 1 }]);
    expect(rowsOf(' [{"a":1},{"a":2}]\r\n')).toHaveLength(2);
    expect(rowsOf("")).toEqual([]);
    expect(rowsOf('[{"a":1},{"a"')).toEqual([]);
  });

  it("adds the folders a command line was installed into since the start, once, behind the others", () => {
    expect(widerPath("C:\\a;C:\\b\\", ["c:\\B", "C:\\new", " C:\\new\\ ", ""], ";")).toBe("C:\\a;C:\\b\\;C:\\new");
    expect(widerPath("", ["C:\\new"], ";")).toBe("C:\\new");
  });

  it("knows the Store versions by package name and program", () => {
    const store = (name: string, file: string) => matchApp(name + " | C:\\Program Files\\WindowsApps\\" + file)?.id;
    expect(store("Claude", "Claude_1.0_x64__pzs8sxrjxfjjc\\app\\Claude.exe")).toBe("claude");
    expect(store("OpenAI.ChatGPT-Desktop", "OpenAI.ChatGPT-Desktop_1.0_x64__2p2nqsd0c76g0\\app\\ChatGPT.exe")).toBe("chatgpt");
    expect(store("OpenAI.Codex", "OpenAI.Codex_1.0_x64__2p2nqsd0c76g0\\app\\Codex.exe")).toBe("codex-desktop");
    expect(store("Microsoft.Copilot", "Microsoft.Copilot_1.0_x64__8wekyb3d8bbwe\\Copilot.exe")).toBe("copilot");
  });
});
