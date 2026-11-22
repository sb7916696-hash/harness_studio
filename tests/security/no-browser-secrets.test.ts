/**
 * S1 — no provider secret ever reaches browser storage, cookies, the rendered
 * DOM, or any HTTP/SSE response body.
 *
 * The test drives the shipped UI: it seeds one key through the vault API, saves
 * a second one through the Settings drawer, then scans every client-side store
 * plus every captured `/api` response.
 */
import http from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import { repoRoot } from "./_helpers.js";
import {
  getJson,
  launchChromium,
  postJson,
  startDistUi,
  startSecurityServer,
  watchPage,
  type SecurityServer,
} from "./_helpers.js";

const SEEDED = "sk-proj-" + "a".repeat(48);
const TYPED = "sk-ant-api03-" + "b".repeat(48);
const SECRETS = [SEEDED, TYPED];

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

interface Captured {
  url: string;
  body: string;
}

function captureResponses(page: Page): { responses: Captured[]; pending: Array<Promise<void>> } {
  const responses: Captured[] = [];
  const pending: Array<Promise<void>> = [];
  page.on("response", (response) => {
    const url = response.url();
    if (!url.includes("/api/")) return;
    const type = (response.headers()["content-type"] ?? "").toLowerCase();
    if (type.includes("text/event-stream")) return; // streamed separately
    pending.push(
      response
        .text()
        .then((body) => responses.push({ url, body }))
        .catch(() => undefined),
    );
  });
  return { responses, pending };
}

/** Reads the first chunk(s) of an SSE stream, then hangs up. */
function readSse(port: number, pathname: string, ms = 800): Promise<string> {
  return new Promise((resolve) => {
    let data = "";
    const req = http.get({ host: "127.0.0.1", port, path: pathname, headers: { accept: "text/event-stream" } }, (res) => {
      res.setEncoding("utf-8");
      res.on("data", (chunk: string) => {
        data += chunk;
      });
    });
    req.on("error", () => resolve(data));
    const timer = setTimeout(() => {
      req.destroy();
      resolve(data);
    }, ms);
    timer.unref();
  });
}

async function scanStorage(page: Page): Promise<Record<string, unknown>> {
  return page.evaluate(async () => {
    const dump: Record<string, unknown> = {};
    const ls: Record<string, string> = {};
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i);
      if (key !== null) ls[key] = localStorage.getItem(key) ?? "";
    }
    const ss: Record<string, string> = {};
    for (let i = 0; i < sessionStorage.length; i += 1) {
      const key = sessionStorage.key(i);
      if (key !== null) ss[key] = sessionStorage.getItem(key) ?? "";
    }
    dump.localStorage = ls;
    dump.sessionStorage = ss;
    dump.cookie = document.cookie;
    dump.dom = document.documentElement.outerHTML;
    dump.inputs = Array.from(document.querySelectorAll("input,textarea")).map((el) => {
      const field = el as HTMLInputElement | HTMLTextAreaElement;
      return field.value;
    });

    // IndexedDB: enumerate databases, then every object store.
    const idb: Record<string, unknown> = {};
    if (typeof indexedDB.databases === "function") {
      const infos = await indexedDB.databases();
      for (const info of infos) {
        if (info.name === undefined) continue;
        const db = await new Promise<IDBDatabase>((resolve, reject) => {
          const request = indexedDB.open(info.name!);
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
        const stores: Record<string, unknown> = {};
        for (const storeName of Array.from(db.objectStoreNames)) {
          const tx = db.transaction(storeName, "readonly");
          const store = tx.objectStore(storeName);
          stores[storeName] = await new Promise<unknown>((resolve, reject) => {
            const request = store.getAll();
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error);
          });
        }
        db.close();
        idb[info.name!] = stores;
      }
    }
    dump.indexedDB = idb;
    return dump;
  });
}

describe("S1 no browser secrets", () => {
  it("never exposes a vaulted key to storage, DOM or responses", async () => {
    const server = await startSecurityServer();
    cleanups.push(() => server.close());

    // Seed one provider key through the API (the read path).
    const seeded = await postJson(server, "/api/vault/keys", {
      keyId: "provider:openai",
      secret: SEEDED,
    });
    expect(seeded.status).toBe(201);
    expect(seeded.text).not.toContain(SEEDED);

    const listing = await getJson(server, "/api/vault/keys");
    expect(listing.status).toBe(200);
    expect(listing.text).not.toContain(SEEDED);
    const parsed = listing.body as { keys: Array<{ keyId: string; hint: string }> };
    const entry = parsed.keys.find((key) => key.keyId === "provider:openai");
    expect(entry).toBeDefined();
    expect(entry!.hint.length).toBeLessThan(SEEDED.length);

    const ui = await startDistUi(server.port);
    cleanups.push(() => ui.close());

    const browser: Browser = await launchChromium();
    cleanups.push(async () => {
      await browser.close();
    });
    const context = await browser.newContext();
    const page = await context.newPage();
    const watched = watchPage(page);
    const capture = captureResponses(page);

    await page.goto(ui.url, { waitUntil: "load" });
    await page.locator('[data-testid="app-shell"]').waitFor({ timeout: 20_000 });

    // Save a second key through the UI's Settings drawer.
    await page.locator('[data-testid="open-settings"]').click();
    await page.locator('[data-testid="settings-tab-providers"]').click();
    const input = page.locator('[data-testid="provider-key-anthropic"]');
    await input.waitFor({ state: "visible", timeout: 20_000 });
    await input.fill(TYPED);
    await page.locator('[data-testid="provider-save-anthropic"]').click();

    // The input is cleared after a successful write (no lingering DOM value).
    await page.waitForFunction(
      () => (document.querySelector('[data-testid="provider-key-anthropic"]') as HTMLInputElement | null)?.value === "",
      undefined,
      { timeout: 15_000 },
    );
    await page.locator('[data-testid="settings-close"]').click();

    // Let the providers refresh and the session SSE snapshot settle.
    await page.waitForTimeout(500);
    await Promise.allSettled(capture.pending);

    const storage = await scanStorage(page);
    const cookies = await context.cookies();
    const haystacks: Array<[string, string]> = [
      ["localStorage", JSON.stringify(storage.localStorage)],
      ["sessionStorage", JSON.stringify(storage.sessionStorage)],
      ["indexedDB", JSON.stringify(storage.indexedDB)],
      ["document.cookie", String(storage.cookie)],
      ["playwright cookies", JSON.stringify(cookies)],
      ["DOM", String(storage.dom)],
      ["form values", JSON.stringify(storage.inputs)],
      ["responses", capture.responses.map((r) => r.url + "\n" + r.body).join("\n")],
    ];

    // The page must actually have exercised the API (guard against a blank run).
    const apiCalls = capture.responses.map((r) => r.url);
    expect(apiCalls.some((url) => url.includes("/api/providers"))).toBe(true);
    expect(apiCalls.some((url) => url.includes("/api/vault/keys"))).toBe(true);

    for (const secret of SECRETS) {
      for (const [where, text] of haystacks) {
        expect(text, secret + " leaked into " + where).not.toContain(secret);
      }
    }

    // SSE snapshots are a GET body too: read a live stream and scan it.
    const sessions = await getJson(server, "/api/sessions");
    const sessionId = (sessions.body as { sessions: Array<{ id: string }> }).sessions[0]!.id;
    const stream = await readSse(server.port, "/api/sessions/" + encodeURIComponent(sessionId) + "/events");
    expect(stream.length).toBeGreaterThan(0);
    for (const secret of SECRETS) expect(stream).not.toContain(secret);

    // Server logs are redacted as well.
    for (const secret of SECRETS) {
      const logPath = server.logFile;
      if (await fileExists(logPath)) {
        const log = await import("node:fs").then((fs) => fs.readFileSync(logPath, "utf-8"));
        expect(log).not.toContain(secret);
      }
    }

    for (const error of watched.errors) {
      // A favicon/asset miss must not hide a real console failure.
      expect(error, "browser console error").not.toMatch(/leaked|Uncaught|TypeError/);
    }
    expect(repoRoot.length).toBeGreaterThan(0);
  }, 150_000);
});

async function fileExists(file: string): Promise<boolean> {
  const fs = await import("node:fs");
  return fs.existsSync(file);
}
