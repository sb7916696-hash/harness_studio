#!/usr/bin/env node
/**
 * LIVE-INTERNET browser gate (opt-in). CI never runs it: it exits 0 immediately unless HARNESS_LIVE_BROWSER=1.
 *
 *   HARNESS_LIVE_BROWSER=1 [HARNESS_LIVE_PORT=4851] node packages/web/tests/e2e/browser-live.mjs
 *
 * An isolated server instance (throwaway workspace, data dir and home; in-memory SQLite; scripted MockProvider as the model) with the
 * REAL BrowserController (real Chromium) is driven over its HTTP API against github.com and DuckDuckGo:
 *   omnibox URL -> omnibox "GitHub" (search) -> natural-language search -> a real result -> back/forward/reload ->
 *   blocked schemes -> select a real element on github.com -> redacted prompt -> session message -> rule-based task analysis.
 * Nothing is mocked in the browser/network path. Bot-protection pages are recorded, never solved. The user's real ~/.harness is untouched.
 *
 * Results (JSON), screenshots and the page's network/console log go to <tmp>/harness-live-browser/.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createDefaultRegistry, loadStaticCatalog } from "@harness-studio/providers";
import { MockProvider } from "@harness-studio/test-support";
import { VERSION } from "@harness-studio/shared";
import { MemorySecretStore, Vault, buildApp } from "@harness-studio/server";

if (process.env.HARNESS_LIVE_BROWSER !== "1") {
  console.log("browser-live: skipped (set HARNESS_LIVE_BROWSER=1 to run against the real internet)");
  process.exit(0);
}

const PORT = Number(process.env.HARNESS_LIVE_PORT ?? "4851");
const out = path.join(os.tmpdir(), "harness-live-browser");
fs.mkdirSync(out, { recursive: true });
const results = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function test(id, feature, fn) {
  const started = Date.now();
  const rec = { id, feature, status: "FAIL", notes: [], durationMs: 0 };
  try {
    const verdict = await fn(rec);
    rec.status = verdict ?? "PASS";
  } catch (e) {
    rec.status = "FAIL";
    rec.notes.push("EXCEPTION: " + (e instanceof Error ? e.message : String(e)).split("\n")[0]);
  }
  rec.durationMs = Date.now() - started;
  results.push(rec);
  console.log(`[${rec.status}] ${id} ${feature} (${rec.durationMs}ms)\n   ` + rec.notes.join("\n   "));
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), "harness-live-"));
const workspace = path.join(root, "workspace");
const dataDir = path.join(root, "data");
const userHome = path.join(root, "home");
for (const d of [workspace, dataDir, userHome]) fs.mkdirSync(d, { recursive: true });
fs.writeFileSync(path.join(workspace, "AGENTS.md"), "# live browser workspace\n");

const provider = new MockProvider({ scripts: [[{ type: "text", chunks: ["Received the selection."] }, { type: "finish", reason: "stop" }]], delayMs: 5 });
const registry = createDefaultRegistry();
registry.register(provider);
const vault = new Vault({ dataDir, keyring: new MemorySecretStore("os-keyring"), fileStore: null });
const model = { provider: "mock", id: "mock-scripted", contextWindow: 100_000, maxOutputTokens: 4096, supportsVision: true, supportsTools: true, supportsThinking: false, source: "catalog" };
const { app, ctx } = buildApp({ workspaceRoot: workspace, host: "127.0.0.1", port: PORT, version: VERSION, vault, registry, catalog: [...loadStaticCatalog(), model], dbPath: ":memory:", dataDir, userHome, heartbeatMs: 15_000 });
await app.listen({ host: "127.0.0.1", port: PORT });
const base = "http://127.0.0.1:" + PORT;

const api = async (method, url, body) => {
  const res = await fetch(base + url, { method, headers: body ? { "content-type": "application/json" } : {}, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not json */ }
  return { status: res.status, json, text };
};
const shot = async (name) => {
  const res = await fetch(base + "/api/browser/screenshot");
  if (res.status !== 200) return null;
  const file = path.join(out, name + ".jpg");
  fs.writeFileSync(file, Buffer.from(await res.arrayBuffer()));
  return file;
};
// Evidence-only peek at the controller's private page: network, console, cookies. Never used to drive or alter the page.
const rawPage = () => ctx.browser.page;
const netlog = [];
let netHooked = false;
function hookNet() {
  const page = rawPage();
  if (page === null || netHooked) return;
  netHooked = true;
  page.on("response", (r) => { if (r.request().isNavigationRequest()) netlog.push({ t: Date.now(), status: r.status(), url: r.url().slice(0, 200), redirectedFrom: r.request().redirectedFrom()?.url().slice(0, 200) ?? null }); });
  page.on("requestfailed", (r) => netlog.push({ t: Date.now(), failed: r.failure()?.errorText ?? "?", url: r.url().slice(0, 200) }));
}
const challengeRe = /unfortunately, bots use duckduckgo|anomaly|select all squares|captcha|verify you are (a )?human|are you a robot|unusual traffic/i;
const bodyText = async () => {
  for (let i = 0; i < 5; i += 1) {
    try { return await rawPage().evaluate("document.body ? document.body.innerText.slice(0, 600) : ''"); } catch { await sleep(1000); }
  }
  return "";
};
const nav = async (input) => {
  const t0 = Date.now();
  const res = await api("POST", "/api/browser/navigate", { url: input });
  hookNet();
  return { ...res, ms: Date.now() - t0 };
};

let ddgBlocked = false;
let session = null;

try {
  await test("BL-01", "omnibox full URL: https://github.com", async (rec) => {
    const r = await nav("https://github.com");
    rec.notes.push("HTTP " + r.status + " in " + r.ms + "ms; url=" + r.json?.url + "; title=" + JSON.stringify(r.json?.title) + "; navigation=" + JSON.stringify(r.json?.navigation));
    rec.shot = await shot("01-github-home");
    const main = netlog.filter((n) => n.status !== undefined).slice(0, 5);
    rec.notes.push("navigation responses: " + JSON.stringify(main));
    rec.notes.push("status response keys: " + Object.keys(r.json ?? {}).join(","));
    return r.status === 200 && /github\.com/.test(r.json?.url ?? "") && /github/i.test(r.json?.title ?? "") && r.json?.navigation?.kind === "url" ? "PASS" : "FAIL";
  });

  await test("BL-02", "omnibox bare name 'GitHub' -> DuckDuckGo search", async (rec) => {
    const r = await nav("GitHub");
    const text = await bodyText();
    rec.notes.push("HTTP " + r.status + " in " + r.ms + "ms; url=" + r.json?.url + "; title=" + JSON.stringify(r.json?.title) + "; navigation=" + JSON.stringify(r.json?.navigation));
    rec.notes.push("body excerpt: " + JSON.stringify(text.slice(0, 200)));
    rec.shot = await shot("02-ddg-github");
    if (challengeRe.test(text) || /home-error|\/418/.test(r.json?.url ?? "")) { ddgBlocked = true; rec.notes.push("DuckDuckGo refused the automated browser (HTTP-418 error page, home-error); not bypassed, no UA/stealth tricks."); return "BLOCKED"; }
    return r.json?.navigation?.kind === "search" && /duckduckgo\.com/.test(r.json?.url ?? "") && /q=GitHub/.test(r.json?.url ?? "") ? "PASS" : "FAIL";
  });

  await test("BL-03", "natural-language query 'best Java documentation' via DuckDuckGo", async (rec) => {
    const r = await nav("best Java documentation");
    const text = await bodyText();
    rec.notes.push("HTTP " + r.status + " in " + r.ms + "ms; url=" + r.json?.url + "; title=" + JSON.stringify(r.json?.title) + "; navigation=" + JSON.stringify(r.json?.navigation));
    rec.shot = await shot("03-ddg-java");
    if (challengeRe.test(text) || /home-error|\/418/.test(r.json?.url ?? "")) { ddgBlocked = true; rec.notes.push("DuckDuckGo refused the automated browser (418 error page); not bypassed: " + JSON.stringify(text.slice(0, 160))); return "BLOCKED"; }
    const links = await rawPage().evaluate("Array.from(document.querySelectorAll('a[data-testid=\"result-title-a\"], article a[href]')).slice(0,5).map(a => a.href)");
    rec.notes.push("first result links: " + JSON.stringify(links));
    return r.json?.navigation?.kind === "search" && links.length > 0 ? "PASS" : "FAIL";
  });

  await test("BL-04", "navigate to a real search result", async (rec) => {
    if (ddgBlocked) {
      rec.notes.push("DuckDuckGo gave a challenge, so no result could be clicked. Direct navigation to a real docs site used instead as a fallback (this is NOT a search-result click).");
      const r = await nav("https://docs.oracle.com/en/java/");
      rec.notes.push("fallback url=" + r.json?.url + " title=" + JSON.stringify(r.json?.title));
      rec.shot = await shot("04-result-fallback");
      return "BLOCKED";
    }
    const before = (await api("GET", "/api/browser")).json.url;
    const href = await rawPage().evaluate("(document.querySelector('a[data-testid=\"result-title-a\"]') || document.querySelector('article a[href]'))?.href ?? null");
    if (href === null) { rec.notes.push("no result link found"); return "FAIL"; }
    const clicked = await api("POST", "/api/browser/action", { action: "click", ...(await rawPage().evaluate(`(() => { const a = document.querySelector('a[data-testid="result-title-a"]') || document.querySelector('article a[href]'); a.scrollIntoView({block:'center'}); const r = a.getBoundingClientRect(); return { x: Math.round(r.x + Math.min(r.width/2, 40)), y: Math.round(r.y + r.height/2) }; })()`)) });
    let after = clicked.json?.url;
    for (let i = 0; i < 40 && (after === before); i += 1) { await sleep(500); after = (await api("GET", "/api/browser")).json?.url; }
    await sleep(1500);
    const st = (await api("GET", "/api/browser")).json;
    rec.notes.push("result link href=" + href.slice(0, 160) + "; before=" + before + "; after=" + st.url + "; title=" + JSON.stringify(st.title));
    rec.shot = await shot("04-result-page");
    rec.notes.push("navigation responses (last 6): " + JSON.stringify(netlog.filter((n) => n.status !== undefined).slice(-6)));
    return st.url !== before && !/duckduckgo\.com\/\?/.test(st.url) ? "PASS" : "FAIL";
  });

  await test("BL-05", "navigation state: back / forward / reload / title / url", async (rec) => {
    const s0 = (await api("GET", "/api/browser")).json;
    const b = await api("POST", "/api/browser/action", { action: "back" });
    const f = await api("POST", "/api/browser/action", { action: "forward" });
    const rl = await api("POST", "/api/browser/action", { action: "reload" });
    rec.notes.push("start=" + s0.url + "; back->" + b.status + " " + b.json?.url + "; forward->" + f.status + " " + f.json?.url + "; reload->" + rl.status + " " + rl.json?.url + " title=" + JSON.stringify(rl.json?.title));
    return b.status === 200 && b.json?.url !== s0.url && f.json?.url === s0.url && rl.json?.url === s0.url ? "PASS" : "FAIL";
  });

  await test("BL-06", "security: blocked schemes and metadata hosts are refused", async (rec) => {
    const bad = ["file:///C:/Windows/win.ini", "javascript:alert(1)", "data:text/html,<script>1</script>", "chrome://settings", "view-source:https://github.com", "ftp://example.com/x", "http://169.254.169.254/latest/meta-data/", "https://metadata.google.internal/"];
    let ok = true;
    for (const u of bad) {
      const before = (await api("GET", "/api/browser")).json.url;
      const r = await api("POST", "/api/browser/navigate", { url: u });
      const after = (await api("GET", "/api/browser")).json.url;
      const refused = r.status === 400 && after === before;
      if (!refused) ok = false;
      rec.notes.push(u + " -> " + r.status + " " + JSON.stringify((r.json?.error?.message ?? r.json?.message ?? r.text).slice(0, 90)) + (refused ? " (refused, page unchanged)" : " (NOT REFUSED)"));
    }
    return ok ? "PASS" : "FAIL";
  });

  await test("BL-07", "error path: unresolvable domain falls back to search; unreachable host reports error", async (rec) => {
    const r = await nav("this-domain-does-not-exist-vci-test.com");
    rec.notes.push("HTTP " + r.status + "; url=" + r.json?.url + "; navigation=" + JSON.stringify(r.json?.navigation) + "; error=" + (r.json?.error?.message ?? r.json?.message ?? "").toString().slice(0, 200));
    const bad = await api("POST", "/api/browser/navigate", { url: "https://127.0.0.1:9/" });
    rec.notes.push("closed local port -> " + bad.status + " " + (bad.json?.error?.message ?? bad.json?.message ?? bad.text).toString().slice(0, 120));
    const st = (await api("GET", "/api/browser")).json;
    rec.notes.push("status after failure: " + JSON.stringify(st));
    return r.json?.navigation?.fellBack === true && bad.status === 400 ? "PASS" : (r.status === 400 && /ERR_(CONNECTION|NETWORK|INTERNET)|Timeout/i.test(r.json?.error?.message ?? r.json?.message ?? "") ? "BLOCKED" : "FAIL");
  });

  let prompt = null;
  await test("BL-08", "select a real github.com element, extract HTML + CSS", async (rec) => {
    const r = await nav("https://github.com");
    await sleep(2500);
    rec.notes.push("github url=" + r.json?.url + " title=" + JSON.stringify(r.json?.title));
    // Locate a real header link on the page (coordinates only; the selection itself is done by the product).
    const pt = await rawPage().evaluate(`(() => {
      const cands = ['header a[href="/pricing"]', 'header a[href*="/login"]', 'header a[href*="signup"]', 'header nav a', 'header a'];
      for (const sel of cands) for (const a of document.querySelectorAll(sel)) {
        const r = a.getBoundingClientRect();
        if (r.width > 20 && r.height > 8 && r.top >= 0 && r.bottom <= innerHeight && r.left >= 0 && r.right <= innerWidth) return { sel, text: (a.innerText || '').trim().slice(0, 40), x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
      }
      return null; })()`);
    rec.notes.push("target: " + JSON.stringify(pt));
    if (pt === null) { rec.notes.push("no visible header link"); rec.shot = await shot("08-github-nolink"); return "FAIL"; }
    const sel = await api("POST", "/api/browser/select", { x: pt.x, y: pt.y });
    rec.shot = await shot("08-github-selected");
    const s = sel.json?.selection;
    if (!s) { rec.notes.push("select failed: " + sel.status + " " + sel.text.slice(0, 200)); return "FAIL"; }
    rec.notes.push("selector=" + s.selector + "; tag=" + s.tag + "; role=" + s.role + "; name=" + JSON.stringify(s.name) + "; html=" + JSON.stringify((s.html ?? "").slice(0, 300)));
    rec.notes.push("computed style keys=" + Object.keys(s.styles ?? {}).length + " (e.g. " + JSON.stringify(Object.fromEntries(Object.entries(s.styles ?? {}).slice(0, 4))) + "); matched rules=" + (s.matchedRules?.rules?.length ?? 0) + " unreadableSheets=" + s.matchedRules?.unreadableSheets + " truncated=" + s.matchedRules?.truncated + "; crop=" + JSON.stringify(s.crop));
    fs.writeFileSync(path.join(out, "selection.json"), JSON.stringify(s, null, 2));
    return s.html && Object.keys(s.styles ?? {}).length > 0 && s.tag ? "PASS" : "FAIL";
  });

  await test("BL-09", "no cookies / storage / tokens in the selection payload (real github.com cookies present)", async (rec) => {
    const page = rawPage();
    const cookies = await page.context().cookies();
    const storage = await page.evaluate("(() => { try { const o = []; for (const s of [localStorage, sessionStorage]) for (let i = 0; i < s.length; i++) o.push([s.key(i), String(s.getItem(s.key(i)))]); return o; } catch (e) { return []; } })()").catch(() => []);
    rec.notes.push("page url at check: " + page.url());
    rec.notes.push("real page cookies set: " + cookies.length + " (names: " + cookies.map((c) => c.name).join(",") + "); web-storage entries: " + storage.length + " (keys: " + storage.map((e) => e[0]).join(",") + ")");
    const p = await api("POST", "/api/browser/selection/prompt", { instruction: "Recreate this component", includeImage: false });
    prompt = p.json;
    fs.writeFileSync(path.join(out, "prompt.txt"), p.json?.prompt ?? p.text);
    const hay = JSON.stringify(p.json) + (await api("GET", "/api/browser")).text;
    const needles = [...cookies.map((c) => c.value), ...storage.map((e) => e[1])].filter((v) => v.length >= 6);
    const leaked = needles.filter((v) => hay.includes(v));
    const nameLeak = /document\.cookie|Set-Cookie|localStorage|sessionStorage/i.test(hay);
    rec.notes.push("prompt HTTP " + p.status + "; prompt length=" + (p.json?.prompt ?? "").length + "; redactions=" + p.json?.redactions + "; values checked=" + needles.length + "; leaked values=" + leaked.length + "; cookie/storage API names in payload=" + nameLeak);
    rec.notes.push("prompt head: " + JSON.stringify((p.json?.prompt ?? "").slice(0, 260)));
    return p.status === 200 && leaked.length === 0 && !nameLeak ? "PASS" : "FAIL";
  });

  await test("BL-10", "VCI path: selection prompt -> session message -> rule-based task analysis -> model request", async (rec) => {
    const created = await api("POST", "/api/sessions", { workspacePath: workspace, title: "Live browser", providerId: "mock", modelId: "mock-scripted" });
    session = created.json?.id;
    const analysis = await api("POST", "/api/router/analyze", { prompt: prompt?.prompt ?? "" });
    rec.notes.push("router/analyze (rule-based task analysis; no Gateway/OpenClaw on this instance) HTTP " + analysis.status + ": class=" + JSON.stringify(analysis.json?.analysis?.taskClass ?? analysis.json?.analysis?.class ?? null) + " difficulty=" + analysis.json?.analysis?.difficulty + " complexity=" + analysis.json?.analysis?.complexity + " chosen=" + analysis.json?.selection?.chosen + " message=" + JSON.stringify(analysis.json?.selection?.message));
    const sent = await api("POST", "/api/sessions/" + session + "/messages", { content: prompt?.prompt });
    let seen = null;
    for (let i = 0; i < 100 && seen === null; i += 1) { await sleep(100); if (provider.requests.length > 0) seen = JSON.stringify(provider.requests[0].messages); }
    rec.notes.push("POST message -> " + sent.status + "; model request reached provider: " + (seen !== null) + "; brain/model used: rule-based analysis + scripted MockProvider (no real LLM, no Gateway)");
    if (seen === null) return "FAIL";
    const cookies = await rawPage().context().cookies();
    const leaked = cookies.map((c) => c.value).filter((v) => v.length >= 6 && seen.includes(v));
    rec.notes.push("model request: has fence 'untrusted DATA'=" + seen.includes("untrusted DATA") + "; has html+css=" + (seen.includes("outer_html") && seen.includes("computed_styles")) + "; cookie values leaked=" + leaked.length);
    return sent.status === 202 && seen.includes("untrusted DATA") && leaked.length === 0 ? "PASS" : "FAIL";
  });

  await test("BL-11", "console + network evidence summary", async (rec) => {
    const consoleLines = ctx.browser.consoleLines ?? [];
    rec.notes.push("console lines captured: " + consoleLines.length + "; errors: " + consoleLines.filter((l) => l.startsWith("[error]")).length);
    rec.notes.push("navigation log entries: " + netlog.length + "; failed: " + netlog.filter((n) => n.failed).length);
    fs.writeFileSync(path.join(out, "network.json"), JSON.stringify(netlog, null, 2));
    fs.writeFileSync(path.join(out, "console.txt"), consoleLines.join("\n"));
    return "PASS";
  });
} finally {
  fs.writeFileSync(path.join(out, "results.json"), JSON.stringify(results, null, 2));
  await api("DELETE", "/api/browser").catch(() => undefined);
  await app.close().catch(() => undefined);
}
const failed = results.filter((r) => r.status === "FAIL").length;
console.log(`\nbrowser-live: ${results.length} tests, ${failed} failed; evidence in ${out}`);
process.exit(failed > 0 ? 1 : 0);
