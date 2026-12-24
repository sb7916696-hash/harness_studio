import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildVlmWorkerEnv, groundInstruction, parseDirectVlmAction } from "../src/desktop/vlm.js";
import { categoryOf, modeDefaultEffect } from "../src/permissions/modes.js";
import { scanMachine } from "../src/scanner/machine-scanner.js";
import { scanSkillCatalog, skillRoots } from "../src/skills/skills.js";

const dirs: string[] = [];

afterEach(() => {
  while (dirs.length > 0) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("VLM grounding and machine scanner", () => {
  it("grounds click instructions onto Mirage OCR bounding boxes scaled to screen size", () => {
    const action = groundInstruction(
      'click "Send message"',
      {
        text: [
          { string: "Cancel", bbox: [100, 500, 180, 540], score: 0.9 },
          { string: "Send message", bbox: [800, 500, 900, 540], score: 0.95 },
        ],
        objects: [],
        ms: 1200,
      },
      { filePath: "x.jpg", imageW: 1000, imageH: 600, screenW: 2000, screenH: 1200 },
    );
    expect(action.action).toBe("click");
    expect(action.sx).toBe(1700);
    expect(action.sy).toBe(1040);
  });

  it("falls back to Mirage object detections when text does not match", () => {
    const action = groundInstruction(
      "click submit button",
      {
        text: [],
        objects: [{ name: "submit button", bbox: [400, 200, 600, 300], score: 0.9 }],
        ms: 900,
      },
      { filePath: "x.jpg", imageW: 1000, imageH: 500, screenW: 1000, screenH: 500 },
    );
    expect(action.action).toBe("click");
    expect(action.sx).toBe(500);
    expect(action.sy).toBe(250);
  });

  it("treats DesktopVlm as a desktop tool requiring user consent in permission modes", () => {
    expect(categoryOf("DesktopVlm", false)).toBe("desktop");
    expect(modeDefaultEffect("bypass", "desktop")).toBe("ask");
    expect(modeDefaultEffect("plan", "desktop")).toBe("deny");
    expect(modeDefaultEffect("dontAsk", "desktop")).toBe("deny");
  });

  it("writes machine-scan.json without touching cli-connections.json", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "harness-scan-"));
    dirs.push(dir);
    const outFile = path.join(dir, "machine-scan.json");
    const res = scanMachine({ outFile, force: true });
    expect(res.fromCache).toBe(false);
    expect(fs.existsSync(outFile)).toBe(true);
    expect(fs.existsSync(path.join(dir, "cli-connections.json"))).toBe(false);
    const cached = scanMachine({ outFile });
    expect(cached.fromCache).toBe(true);
  });

  it("parses direct wait/key/scroll/type instructions without needing a screenshot", () => {
    expect(parseDirectVlmAction("wait 250ms", { width: 1920, height: 1080 })).toMatchObject({ action: "wait", ms: 250 });
    expect(parseDirectVlmAction("press ctrl+s", { width: 1920, height: 1080 })).toMatchObject({ action: "key", keys: "ctrl+s" });
    expect(parseDirectVlmAction("scroll up", { width: 1920, height: 1080 })).toMatchObject({ action: "scroll", amount: 3, sx: 960, sy: 540 });
    expect(parseDirectVlmAction('type "hello"', { width: 1920, height: 1080 })).toMatchObject({ action: "type", text: "hello" });
    expect(parseDirectVlmAction('type "hello" into Box', { width: 1920, height: 1080 })).toBeNull();
    expect(parseDirectVlmAction('click "Send"', { width: 1920, height: 1080 })).toBeNull();
  });

  it("pins cached cactus engine and mirage weights when present in XDG_CACHE_HOME", () => {
    const cacheRoot = fs.mkdtempSync(path.join(os.tmpdir(), "harness-cactus-"));
    dirs.push(cacheRoot);
    const libName = process.platform === "darwin" ? "libcactus.dylib" : process.platform === "win32" ? "libcactus.dll" : "libcactus.so";
    const libDir = path.join(cacheRoot, "cactus", "engine", "4.2.2", "rev1");
    const weightsDir = path.join(cacheRoot, "cactus", "models", "mirage", "rev1");
    fs.mkdirSync(libDir, { recursive: true });
    fs.mkdirSync(weightsDir, { recursive: true });
    const libPath = path.join(libDir, libName);
    const weightsPath = path.join(weightsDir, "mirage.cact");
    fs.writeFileSync(libPath, "stub");
    fs.writeFileSync(weightsPath, "stub");

    const env = buildVlmWorkerEnv({ XDG_CACHE_HOME: cacheRoot });
    expect(env.CACTUS_LIB_PATH).toBe(libPath);
    expect(env.CACTUS_MIRAGE_WEIGHTS).toBe(weightsPath);
    expect(env.HF_HUB_OFFLINE).toBe("1");
    expect(env.TRANSFORMERS_OFFLINE).toBe("1");
  });

  it("omits .claude/skills when compatSkills is false in settings.json", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "harness-home-"));
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), "harness-ws-"));
    dirs.push(home, ws);
    fs.mkdirSync(path.join(home, ".claude", "skills", "extra"), { recursive: true });
    fs.writeFileSync(path.join(home, ".claude", "skills", "extra", "SKILL.md"), "---\nname: extra\ndescription: x\n---\nbody\n");
    fs.mkdirSync(path.join(home, ".harness"), { recursive: true });
    fs.writeFileSync(path.join(home, ".harness", "settings.json"), JSON.stringify({ compatSkills: false }));

    const off = scanSkillCatalog(skillRoots(ws, home));
    expect(off.bodies.size).toBe(0);

    const on = scanSkillCatalog(skillRoots(ws, home, { compat: true }));
    expect(on.bodies.has("extra")).toBe(true);
  });
});
