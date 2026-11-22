import { describe, expect, it } from "vitest";
import { z } from "zod";
import { toAnthropicTools, toDraft07Tools, toGeminiTools, toOpenAITools, zodToDraft07 } from "../src/normalize-tools.js";
import type { ToolSchema } from "../src/types.js";

const WEATHER: ToolSchema = {
  name: "get_weather",
  description: "Query weather",
  parameters: zodToDraft07(z.object({ city: z.string(), days: z.number() }).describe("params")),
};

describe("zodToDraft07", () => {
  it("emits a draft-07 object schema from zod", () => {
    const schema = zodToDraft07(z.object({ city: z.string() }));
    expect(schema.type).toBe("object");
    const props = schema.properties as Record<string, { type: string }>;
    expect(props["city"]?.type).toBe("string");
  });

  it("attaches the requested title", () => {
    expect(zodToDraft07(z.object({ a: z.string() }), "Args").title).toBe("Args");
  });
});

describe("toOpenAITools", () => {
  it("wraps tools in type:function envelopes", () => {
    const [tool] = toOpenAITools([WEATHER]);
    expect(tool?.type).toBe("function");
    expect(tool?.function.name).toBe("get_weather");
    expect(tool?.function.description).toBe("Query weather");
    expect((tool?.function.parameters as { type: string }).type).toBe("object");
  });

  it("wraps non-object parameter roots into an object", () => {
    const [tool] = toOpenAITools([{ name: "t", description: "", parameters: { type: "string" } }]);
    const params = tool?.function.parameters as { type: string };
    expect(params.type).toBe("object");
  });
});

describe("toAnthropicTools", () => {
  it("uses input_schema with object root", () => {
    const [tool] = toAnthropicTools([WEATHER]);
    expect(tool?.name).toBe("get_weather");
    expect((tool?.input_schema as { type: string }).type).toBe("object");
  });
});

describe("toGeminiTools", () => {
  it("strips json-schema keys gemini rejects ($schema, additionalProperties, $ref)", () => {
    const params = zodToDraft07(z.object({ city: z.string() }));
    // force known-rejected keys into the payload
    params["$schema"] = "http://json-schema.org/draft-07/schema#";
    params["additionalProperties"] = false;
    const [group] = toGeminiTools([
      { name: "get_weather", description: "", parameters: params },
    ]);
    const decl = group?.functionDeclarations[0]?.parameters as Record<string, unknown>;
    expect(decl?.["$schema"]).toBeUndefined();
    expect(decl?.["additionalProperties"]).toBeUndefined();
    expect(decl?.["properties"]).toBeDefined();
  });
});

describe("toDraft07Tools", () => {
  it("returns passthrough draft-07 without $schema at the root", () => {
    const [tool] = toDraft07Tools([WEATHER]);
    expect(tool?.parameters["$schema"]).toBeUndefined();
    expect(tool?.parameters["type"]).toBe("object");
  });
});
