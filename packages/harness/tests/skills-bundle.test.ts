import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  scanSkillCatalog,
  skillCatalogFromBodies,
  skillPackOf,
  skillRoots,
} from "../src/skills/skills.js";
import { createBuiltinTools } from "../src/tools/index.js";

let tmp: string;
let home: string;

function writeSkill(dir: string, name: string, description: string, body: string): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "SKILL.md"),
    `---\nname: ${name}\ndescription: ${description}\n---\n${body}`,
    "utf-8",
  );
}

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "harness-skills-"));
  home = fs.mkdtempSync(path.join(os.tmpdir(), "harness-home-"));
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
  fs.rmSync(home, { recursive: true, force: true });
});

describe("nested skill bundles", () => {
  it("discovers <pack>/skills/<name>/SKILL.md and keeps ids relative to the root", () => {
    writeSkill(
      path.join(tmp, ".harness", "skills", "pack-a", "skills", "alpha"),
      "Alpha",
      "alpha skill",
      "ALPHA BODY",
    );
    writeSkill(path.join(tmp, ".harness", "skills", "loose"), "Loose", "loose skill", "LOOSE");

    const { bodies, warnings } = scanSkillCatalog(skillRoots(tmp, home));
    expect(warnings).toEqual([]);
    expect([...bodies.keys()].sort()).toEqual(["loose", "pack-a/skills/alpha"]);
    expect(skillPackOf("pack-a/skills/alpha")).toBe("pack-a");
    expect(skillPackOf("loose")).toBeNull();
  });

  it("collapses a bundle into one <skill-pack> row in the system-prompt catalog", () => {
    for (let i = 0; i < 5; i += 1) {
      writeSkill(
        path.join(tmp, ".harness", "skills", "pack-a", "skills", `skill-${i}`),
        `Skill ${i}`,
        `description number ${i}`,
        "body",
      );
    }
    writeSkill(path.join(tmp, ".harness", "skills", "loose"), "Loose", "loose skill", "LOOSE");

    const { bodies } = scanSkillCatalog(skillRoots(tmp, home));
    const catalog = skillCatalogFromBodies(bodies.values());

    expect(catalog).toContain('id="loose"');
    expect(catalog).toContain('<skill-pack id="pack-a" count="5">');
    expect(catalog).toContain("Skill 0");
    // individual bundle entries are not advertised one by one
    expect(catalog).not.toContain('id="pack-a/skills/skill-0"');
  });

  it("expands a pack on demand via Skill(id: \"pack/*\")", async () => {
    writeSkill(
      path.join(tmp, ".harness", "skills", "pack-a", "skills", "alpha"),
      "Alpha",
      "alpha skill",
      "ALPHA BODY",
    );
    const { bodies } = scanSkillCatalog(skillRoots(tmp, home));
    const tools = createBuiltinTools({ skillBodies: bodies });
    const skill = tools.find((t) => t.name === "Skill")!;

    const listing = await skill.execute({ id: "pack-a/*" }, {} as never);
    expect(listing.isError).toBe(false);
    expect(listing.text).toContain("pack-a/skills/alpha");
    expect(listing.text).toContain("alpha skill");

    const loaded = await skill.execute({ id: "pack-a/skills/alpha" }, {} as never);
    expect(loaded.isError).toBe(false);
    expect(loaded.text).toContain("ALPHA BODY");
  });

  it("drops duplicate installs of the same skill inside one root", () => {
    writeSkill(
      path.join(tmp, ".harness", "skills", "pack-a", "skills", "alpha"),
      "Alpha",
      "alpha skill",
      "FIRST",
    );
    writeSkill(
      path.join(tmp, ".harness", "skills", "pack-a", "nested", "cli", "alpha"),
      "Alpha",
      "alpha skill",
      "SECOND",
    );
    const { headers } = scanSkillCatalog(skillRoots(tmp, home));
    expect(headers.filter((h) => h.name === "Alpha")).toHaveLength(1);
  });
});
