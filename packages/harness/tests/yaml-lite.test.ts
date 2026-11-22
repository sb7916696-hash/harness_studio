/**
 * The YAML subset behind `plugin eval`: it has to read the documented case and
 * grader files exactly, and refuse anything it cannot read instead of guessing.
 */
import { describe, expect, it } from "vitest";
import { parseYamlLite, splitFrontmatter, YamlError } from "../src/plugins/yaml-lite.js";

describe("parseYamlLite", () => {
  it("reads flat keys, numbers, booleans, null and quoted strings", () => {
    const parsed = parseYamlLite(
      [
        "name: basic",
        "runs: 2",
        "temperature: 0.5",
        "enabled: true",
        "disabled: false",
        "missing: null",
        "tilde: ~",
        'double: "a: b # not a comment"',
        "single: 'it''s here'",
      ].join("\n"),
    );
    expect(parsed).toEqual({
      name: "basic",
      runs: 2,
      temperature: 0.5,
      enabled: true,
      disabled: false,
      missing: null,
      tilde: null,
      double: "a: b # not a comment",
      single: "it's here",
    });
  });

  it("reads nested maps and block lists", () => {
    const parsed = parseYamlLite(
      [
        "execution:",
        "  model: sonnet",
        "  max_turns: 12",
        "graders:",
        "  - regex",
        "  - tool_used",
        "empty:",
      ].join("\n"),
    );
    expect(parsed).toEqual({
      execution: { model: "sonnet", max_turns: 12 },
      graders: ["regex", "tool_used"],
      empty: null,
    });
  });

  it("reads `- key: value` list items with their deeper keys", () => {
    const parsed = parseYamlLite(
      [
        "steps:",
        "  - tool: Read",
        "    path: a.txt",
        "  - tool: Write",
        "    path: b.txt",
      ].join("\n"),
    );
    expect(parsed).toEqual({
      steps: [
        { tool: "Read", path: "a.txt" },
        { tool: "Write", path: "b.txt" },
      ],
    });
  });

  it("reads inline lists and maps", () => {
    const parsed = parseYamlLite(
      ['tags: [smoke, "two words", 3]', "expect: {exit: 0, name: ok}"].join("\n"),
    );
    expect(parsed).toEqual({
      tags: ["smoke", "two words", 3],
      expect: { exit: 0, name: "ok" },
    });
  });

  it("keeps block scalar line breaks with | and joins them with >", () => {
    const parsed = parseYamlLite(
      ["literal: |", "  first", "  second", "folded: >", "  one", "  two"].join("\n"),
    );
    expect(parsed).toEqual({ literal: "first\nsecond", folded: "one two" });
  });

  it("ignores comments and blank lines, but not # inside quotes", () => {
    const parsed = parseYamlLite(["# leading", "name: x # trailing", "", "text: 'a # b'"].join("\n"));
    expect(parsed).toEqual({ name: "x", text: "a # b" });
  });

  it("rejects tab indentation and unexpected indentation with the line number", () => {
    expect(() => parseYamlLite("a:\n\tb: 1")).toThrow(/tabs are not valid YAML indentation/);
    expect(() => parseYamlLite("a: 1\n  b: 2")).toThrow(YamlError);
    expect(() => parseYamlLite("a: 1\n  b: 2")).toThrow(/unexpected indentation \(line 2\)/);
  });

  it("rejects a line that is not key: value", () => {
    expect(() => parseYamlLite("just a line")).toThrow(/expected `key: value`/);
  });
});

describe("splitFrontmatter", () => {
  it("splits YAML frontmatter from the body", () => {
    const { data, body } = splitFrontmatter(
      ["---", "name: basic", "runs: 1", "---", "Say hello.", "", "More."].join("\n"),
    );
    expect(data).toEqual({ name: "basic", runs: 1 });
    expect(body).toBe("Say hello.\n\nMore.");
  });

  it("handles CRLF and returns the whole text when there is no frontmatter", () => {
    const crlf = splitFrontmatter("---\r\nname: crlf\r\n---\r\nhello\r\n");
    expect(crlf.data).toEqual({ name: "crlf" });
    expect(crlf.body).toBe("hello\n");

    const plain = splitFrontmatter("# Title\n\nBody");
    expect(plain).toEqual({ data: {}, body: "# Title\n\nBody" });
  });

  it("treats an unterminated header as body text, not half a case", () => {
    const source = "---\nname: broken\n\nbody";
    expect(splitFrontmatter(source)).toEqual({ data: {}, body: source });
  });

  it("refuses frontmatter that is not a mapping", () => {
    expect(() => splitFrontmatter(["---", "- a", "- b", "---", "body"].join("\n"))).toThrow(
      /frontmatter must be a mapping/,
    );
  });
});
