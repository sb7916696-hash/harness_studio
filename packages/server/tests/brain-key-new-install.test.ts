/**
 * The brain key on a new installation, whose settings list no provider yet: every hosted provider the
 * app knows must accept its own key, be added, and unlock routing. The key goes to that provider only.
 * No network: fetch is a stand-in that knows one valid key.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDefaultRegistry } from "@harness-studio/providers";
import { makeTestApp } from "./helpers.js";

const GOOD = "valid-key-0123456789";
afterEach(() => vi.unstubAllGlobals());

/** A provider that knows one key. With publicList it shows its models to anyone, as NVIDIA and AI21 do. */
function internet(goodKey: string, opts: { publicList?: boolean } = {}): string[] {
  const hosts: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: unknown, init?: RequestInit) => {
    const url = new URL(String(input));
    hosts.push(url.host);
    const sent = JSON.stringify(Object.fromEntries(new Headers(init?.headers).entries())) + url.search;
    const list = init?.method !== "POST";
    if (!sent.includes(goodKey) && !(list && opts.publicList === true)) return new Response("{}", { status: 401 });
    return new Response(JSON.stringify(list ? { data: [{ id: "small-8b" }] } : { choices: [] }), { status: 200 });
  }));
  return hosts;
}

type App = ReturnType<typeof makeTestApp>["app"];
const post = (app: App, url: string, payload: object) => app.inject({ method: "POST", url, payload });

describe("a brain key on a new installation", () => {
  it("finds Groq from the key alone, adds it, and unlocks routing", async () => {
    const key = "gsk_0123456789abcdef";
    const hosts = internet(key);
    const test = makeTestApp({ registry: createDefaultRegistry() });
    try {
      const saved = await post(test.app, "/api/router/brain", { key: "  " + key + "\n" });
      expect(saved.statusCode).toBe(200);
      expect(saved.json()).toMatchObject({ brainProvider: "groq", brainLocked: false });
      expect(new Set(hosts)).toEqual(new Set(["api.groq.com"]));
      const directory = (await test.app.inject({ method: "GET", url: "/api/providers/directory" })).json() as { providers: { id: string; added: boolean }[] };
      expect(directory.providers.find((p) => p.id === "groq")?.added).toBe(true);
    } finally {
      await test.app.close();
    }
  });

  it("works for every provider in the list, and refuses a wrong key for each", async () => {
    const test = makeTestApp({ registry: createDefaultRegistry() });
    try {
      const { providers } = (await test.app.inject({ method: "GET", url: "/api/router/brain/providers" })).json() as { providers: { id: string; name: string }[] };
      expect(providers.length).toBeGreaterThan(40);
      expect(providers.map((p) => p.id)).not.toContain("ollama");
      const problems: string[] = [];
      for (const { id, name } of providers) {
        for (const publicList of [false, true]) {
          internet(GOOD, { publicList });
          const bad = await post(test.app, "/api/router/brain", { key: "wrong-key-0123456789", provider: id });
          // The built-in adapters ask addresses that are never public, so only the listed ones are tried that way.
          const nativeOnly = ["anthropic", "openai", "gemini", "openrouter", "zai"].includes(id);
          if (!(publicList && nativeOnly) && (bad.statusCode !== 400 || !bad.body.includes("refused the key"))) problems.push(id + ": wrong key -> " + bad.statusCode + " " + bad.body.slice(0, 120));
          const good = await post(test.app, "/api/router/brain", { key: GOOD, provider: id });
          if (good.statusCode !== 200 || (good.json() as { brainProvider: string }).brainProvider !== id) problems.push(name + ": right key -> " + good.statusCode + " " + good.body.slice(0, 120));
        }
      }
      expect(problems).toEqual([]);
    } finally {
      await test.app.close();
    }
  }, 60_000);

  it("sends a key of unknown shape to nobody and asks for its provider", async () => {
    const hosts = internet(GOOD);
    const test = makeTestApp({ registry: createDefaultRegistry() });
    try {
      const answer = (await post(test.app, "/api/router/brain/test", { key: GOOD })).json() as { ok: boolean; error: string };
      expect(answer.ok).toBe(false);
      expect(answer.error).toMatch(/Choose the provider/);
      expect(hosts).toEqual([]);
    } finally {
      await test.app.close();
    }
  });
});
