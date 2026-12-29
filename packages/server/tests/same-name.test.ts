/** Two desktop apps with nearly the same name (ChatGPT and ChatGPT Classic) are two apps: found, listed and driven apart. Nothing is started. */
import { describe, expect, it } from "vitest";
import { APP_REGISTRY, appsFrom, matchApp, storeName, type DiscoveredApp, type Found } from "../src/desktop-scan.js";
import { desktopAppsFrom } from "../src/router/desktop/index.js";
import { HybridDesktopDriver } from "../src/router/desktop/hybrid-driver.js";
import { installsOf, isProgramOf, ownWindows, plainName, programKey } from "../src/same-name.js";

const STORE = "C:\\Program Files\\WindowsApps\\";
const NEW = STORE + "OpenAI.Codex_26.715.8383.0_x64__2p2nqsd0c76g0\\app\\ChatGPT.exe";
const CLASSIC = STORE + "OpenAI.ChatGPT-Desktop_1.2026.100.0_x64__2p2nqsd0c76g0\\app\\ChatGPT.exe";
const store = (name: string, file: string): Found => ({ where: "Microsoft Store", text: name + " | " + file, file });
const running = (file: string): Found => ({ where: "running", text: file, file, running: true });

/** What the scan makes of these finds: matched to the registry, then told apart. */
function scan(found: Found[]): DiscoveredApp[] {
  const by = new Map<string, Found[]>();
  for (const f of found) { const id = matchApp(f.text)?.id; if (id !== undefined) by.set(id, [...(by.get(id) ?? []), f]); }
  return [...by].flatMap(([id, hits]) => appsFrom(APP_REGISTRY.find((a) => a.id === id)!, hits));
}
const listed = (found: Found[]) => desktopAppsFrom(() => scan(found))().filter((a) => a.installed === true).map((a) => [a.name, a.path, a.running]);

describe("ChatGPT and ChatGPT Classic", () => {
  it("are two apps, each with its own program", () => {
    expect(listed([store("ChatGPT", NEW), store("ChatGPT Classic", CLASSIC), running(CLASSIC)]).sort((a, b) => String(a[0]).localeCompare(String(b[0])))).toEqual([["ChatGPT", NEW, false], ["ChatGPT Classic", CLASSIC, true]]);
  });

  it("stay two when both are simply called ChatGPT", () => {
    expect(listed([store("ChatGPT", NEW), store("ChatGPT", CLASSIC)]).map((a) => a[1]).sort()).toEqual([CLASSIC, NEW].sort());
  });

  it("keep their ids whichever is installed, so a switch never moves to the other app", () => {
    expect(scan([store("ChatGPT", NEW)]).map((a) => a.id)).toEqual(["codex-desktop"]);
    expect(scan([store("ChatGPT Classic", CLASSIC)]).map((a) => a.id)).toEqual(["chatgpt"]);
  });

  it("the Codex runtime package is not an app", () => {
    expect(matchApp("codex | " + STORE + "OpenAI.CodexPrimaryRuntime.v26_26.1_x64__a\\codex.exe")?.id).not.toBe("codex-desktop");
  });

  it("their windows are told apart by path, whichever way finds them", async () => {
    const win = (hwnd: number, exePath: string) => ({ hwnd, pid: hwnd, title: "ChatGPT", className: "X", rect: [0, 0, 900, 700], visible: true, exePath, version: "" });
    const none = { supported: () => ({ ok: true }) };
    // DevTools only sees the other app: Windows' own list still finds this one.
    const hybrid = new HybridDesktopDriver({ ...none, listWindows: async () => [win(1, NEW), win(2, CLASSIC)] } as never, { ...none, listWindows: async () => [win(1, NEW)] } as never);
    expect((await hybrid.listWindows({ exe: "ChatGPT.exe", path: CLASSIC })).map((w) => w.hwnd)).toEqual([2]);
    expect((await hybrid.listWindows({ exe: "ChatGPT.exe", path: NEW })).map((w) => w.hwnd)).toEqual([1]);
  });
});

describe("another program that only shares a known app's name", () => {
  const app = "D:\\apps\\Msty\\Msty.exe";
  const beta = "D:\\apps\\Msty Studio\\MstyStudio.exe";
  const shortcut = (name: string, file: string): Found => ({ where: "Start Menu", text: "C:\\menu\\" + name + ".lnk | " + file, file });

  it("is listed on its own, and the known app keeps its id", () => {
    const got = scan([shortcut("Msty Studio", beta), shortcut("Msty", app)]);
    expect(got.map((a) => [a.id, a.path, a.alike])).toEqual([["msty", app, undefined], ["candidate:msty studio", beta, "msty"]]);
    expect(desktopAppsFrom(() => got)().filter((a) => a.installed === true).map((a) => a.id)).toEqual(["msty", "found-msty-studio"]);
  });

  it("one app found several ways stays one", () => {
    const uninstall: Found = { where: "uninstall entry", text: "Msty 1.9.2 (User) | " + app, file: app };
    expect(scan([shortcut("Msty", app), uninstall, running(app)]).map((a) => a.id)).toEqual(["msty"]);
  });
});

describe("names and paths", () => {
  it("a Store app is called what Windows shows, not its package", () => {
    expect(storeName("ChatGPT Classic", "OpenAI.ChatGPT-Desktop")).toBe("ChatGPT Classic");
    expect(storeName("ms-resource:AppName", "OpenAI.ChatGPT-Desktop")).toBe("ChatGPT-Desktop");
    expect(storeName(null, "Claude")).toBe("Claude");
  });
  it("an update does not make it another program", () => {
    expect(programKey(NEW)).toBe(programKey(NEW.replace("26.715.8383.0", "27.1.0.0")));
    expect(programKey("C:\\x\\Foo\\app-1.2.3\\foo.exe")).toBe(programKey("C:/x/Foo/app-1.3.0/Foo.exe"));
    expect(isProgramOf("ChatGPT.exe", NEW)).toBe(true);
    expect(isProgramOf("", NEW)).toBe(false);
    expect(ownWindows([{ exePath: "" }], undefined)).toHaveLength(1);
  });
  it("versions and words like Desktop are not part of the name", () => {
    expect(plainName("Microsoft Copilot (User) 1.2.3")).toBe("copilot");
    expect(plainName("ChatGPT Desktop")).toBe("chatgpt");
    expect(plainName("ChatGPT Classic")).toBe("chatgpt classic");
  });
  it("a Store copy and an installer's copy of the same name are one app", () => {
    expect(installsOf([{ name: "Claude", file: STORE + "Claude_1_x64__p\\app\\Claude.exe", from: 1 }, { name: "Claude", file: "C:\\u\\AnthropicClaude\\claude.exe", from: 2 }])).toHaveLength(1);
  });
});
