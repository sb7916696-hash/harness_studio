import { describe, expect, it } from "vitest";
import { buildRepairPrompt, buildToolExtractionSystemPrompt, parseToolCalls } from "../src/json-tool-fallback.js";

const ALLOWED = ["get_weather", "read_file"];

describe("buildToolExtractionSystemPrompt", () => {
  it("advertises each tool with name, description, and schema", () => {
    const prompt = buildToolExtractionSystemPrompt([
      { name: "get_weather", description: "Query weather", parameters: { type: "object" } },
    ]);
    expect(prompt).toContain('{"tool":"<tool-name-from-the-list>","arguments":{ ... }}');
    expect(prompt).toContain("get_weather");
    expect(prompt).toContain("Query weather");
  });

  it("appends repair feedback when provided", () => {
    const prompt = buildToolExtractionSystemPrompt([], ["bad block"]);
    expect(prompt).toContain("bad block");
    expect(prompt).toContain("not parsable");
  });
});

describe("parseToolCalls", () => {
  it("extracts a valid fenced json tool call and keeps prose", () => {
    const text = 'Let me check.\n```json\n{"tool":"get_weather","arguments":{"city":"Paris"}}\n```\nDone.';
    const result = parseToolCalls(text, ALLOWED);
    expect(result.parseErrors).toEqual([]);
    expect(result.toolCalls).toHaveLength(1);
    expect(result.toolCalls[0]?.name).toBe("get_weather");
    expect(result.toolCalls[0]?.input).toEqual({ city: "Paris" });
    expect(result.remainingText).toContain("Let me check.");
    expect(result.remainingText).not.toContain('"tool":"get_weather"');
  });

  it("parses arguments containing nested braces", () => {
    const text = '```json\n{"tool":"get_weather","arguments":{"where":{"city":"Paris","meta":{"a":1}}}}\n```';
    const result = parseToolCalls(text, ALLOWED);
    expect(result.toolCalls[0]?.input).toEqual({ where: { city: "Paris", meta: { a: 1 } } });
  });

  it("rejects unknown tool names instead of executing them", () => {
    const result = parseToolCalls('```json\n{"tool":"delete_everything","arguments":{}}\n```', ALLOWED);
    expect(result.toolCalls).toHaveLength(0);
    expect(result.parseErrors.join(" ")).toContain("unknown or missing tool name");
  });

  it("reports invalid JSON", () => {
    const result = parseToolCalls('```json\n{"tool":"get_weather","arguments":\n```', ALLOWED);
    expect(result.toolCalls).toHaveLength(0);
    expect(result.parseErrors.join(" ")).toContain("invalid JSON");
  });

  it("rejects non-object arguments", () => {
    const result = parseToolCalls('```json\n{"tool":"get_weather","arguments":"Paris"}\n```', ALLOWED);
    expect(result.parseErrors.join(" ")).toContain("arguments must be a JSON object");
  });

  it("returns zero calls and no errors for plain prose", () => {
    const result = parseToolCalls("Just a plain answer.", ALLOWED);
    expect(result.toolCalls).toHaveLength(0);
    expect(result.parseErrors).toEqual([]);
  });
});

describe("buildRepairPrompt", () => {
  it("lists the structured errors", () => {
    const prompt = buildRepairPrompt(["unknown or missing tool name: \"x\""]);
    expect(prompt).toContain("unknown or missing tool name");
    expect(prompt).toContain("Re-emit correct");
  });
});
