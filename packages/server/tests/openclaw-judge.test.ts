/** The model's smaller judgments go through the OpenClaw Gateway, and straight to the model server when it cannot be asked. Stand-in Gateway. */
import { describe, expect, it } from "vitest";
import { judgedNumber, OpenClawService } from "../src/openclaw/service.js";
import { brainPick } from "../src/router/desktop/brain-choice.js";

function service(answer: () => { status: number; body: unknown }, on = true) {
  const asked: Array<{ tool: string; agentId?: string; args: Record<string, unknown> }> = [];
  const s = new OpenClawService({
    readUser: () => ({ openclaw: { enabled: on, useBrain: on, baseUrl: "http://127.0.0.1:18890", brainAgentId: "brain" } }),
    writeUser: () => undefined,
    vault: { read: async () => "t0ken-for-tests", write: async () => undefined, delete: async () => true },
    warmUpOnStart: false,
    fetchImpl: (async (_url: string, init: { body: string }) => {
      asked.push(JSON.parse(init.body) as (typeof asked)[number]);
      const a = answer();
      return new Response(JSON.stringify(a.body), { status: a.status });
    }) as unknown as typeof fetch,
  });
  return { s, asked };
}
const chose = (n: number) => () => ({ status: 200, body: { ok: true, result: { content: [{ type: "text", text: JSON.stringify({ choice: n }) }], details: { json: { choice: n } } } } });
const direct = (content: string) => ({ sources: { env: { HARNESS_LOCAL_ENDPOINT: "http://127.0.0.1:1/v1" }, fetchFn: async () => ({ ok: true, status: 200, text: async () => "{}" }) }, fetchFn: (async () => ({ ok: true, json: async () => ({ choices: [{ message: { content } }] }) })) as unknown as typeof fetch });

describe("a judgment through OpenClaw", () => {
  it("is one llm-task call for the brain agent, answered with a listed number", async () => {
    const { s, asked } = service(chose(2));
    expect(await s.judge("Answer with a number.", "Which?", ["Build", "Ask"])).toBe(1);
    expect(asked[0]).toMatchObject({ tool: "llm-task", agentId: "brain" });
    expect(String(asked[0]!.args.prompt)).toContain("2. Ask");
    expect(s.judged).toBe(1);
  });

  it("is not trusted outside the list, and a Gateway that cannot answer is left alone for a while", async () => {
    const { s, asked } = service(chose(9));
    expect(await s.judge("s", "q", ["a", "b"])).toBeUndefined();
    expect(await s.judge("s", "q", ["a", "b"])).toBeUndefined();
    expect(asked).toHaveLength(1);
  });

  it("is never asked while OpenClaw is off", async () => {
    const { s, asked } = service(chose(1), false);
    expect(await s.judge("s", "q", ["a", "b"])).toBeUndefined();
    expect(asked).toEqual([]);
  });

  it("reads the number from the text when there is no parsed copy", () => {
    expect(judgedNumber({ content: [{ type: "text", text: '{"choice":3}' }] })).toBe(3);
    expect(judgedNumber({ content: [{ type: "text", text: "three" }] })).toBeNull();
    expect(judgedNumber(null)).toBeNull();
  });
});

describe("the model's pick", () => {
  it("takes the Gateway's answer first, and asks the model server when there is none", async () => {
    expect(await brainPick("s", "q", ["a", "b"], { ...direct("1"), gateway: async () => 1 })).toBe(1);
    expect(await brainPick("s", "q", ["a", "b"], { ...direct("1"), gateway: async () => undefined })).toBe(0);
    expect(await brainPick("s", "q", ["a", "b"], { ...direct("2"), gateway: async () => { throw new Error("down"); } })).toBe(1);
  });
});
