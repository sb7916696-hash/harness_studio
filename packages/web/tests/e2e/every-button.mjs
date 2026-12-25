#!/usr/bin/env node
/**
 * Presses every button of the built UI, screen by screen, on a throwaway server with a scripted model, and reports each one that
 * throws, gets a server error, or does nothing at all. Buttons that would touch this computer (start a program, sign in, install,
 * drive a desktop app) are pressed too, but their request gets a stand-in answer. Needs `npm run build` first.
 *
 *   node every-button.mjs            all screens
 *   node every-button.mjs 1/3        one third of them (to run parts side by side)
 *   ONLY=benchmarks node every-button.mjs   the screens whose name contains this; SHOW=1 tells what it finds as it goes
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { VERSION } from "@harness-studio/shared";
import { MemorySecretStore, Vault, buildApp } from "@harness-studio/server";
import { MockProvider, testRegistry } from "@harness-studio/test-support";

const here = path.dirname(fileURLToPath(import.meta.url));
const uiDir = path.resolve(here, "..", "..", "dist");
const [part, parts] = (process.argv[2] ?? "1/1").split("/").map(Number);
const PORT = 48010 + part;
const DEPTH = 3;
const SAME = 4;
delete process.env.HARNESS_AUTO_CONNECT;

/** Requests that would act on this computer or an account: recorded, never carried out. */
const OUTSIDE = /\/(login|signin|install|connect|connect-all|auto-connect|reveal|terminals|pull|calibrate|retry|test|command|start|launch|scan|refresh|bridge|desktop|eyes|autopilot|benchmarks?|openclaw|local-models?)(\/|\?|$)/i;

const SCREENS = [
  { name: "home", open: [] },
  { name: "session", session: true, open: [] },
  { name: "session, asking permission", session: true, asking: true, within: '[data-testid="permission-banner"]', open: [] },
  { name: "session, settled work", session: true, unfold: true, open: [] },
  ...["providers", "extensions", "router", "schedules", "import", "appearance"].map((t) => ({ name: "settings: " + t, open: ["settings", "settings-tab-" + t] })),
  ...["live", "autopilot", "apps", "models", "rules", "inventory", "brain", "tasks", "outcomes", "performance", "benchmarks"].map((t) => ({ name: "routing: " + t, open: ["settings", "settings-tab-router", "routing-tab-" + t] })),
];

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vel-e2e-buttons-"));
  const home = path.join(root, "home");
  const workspace = path.join(root, "project");
  fs.mkdirSync(home);
  fs.mkdirSync(workspace);
  fs.writeFileSync(path.join(workspace, "README.md"), "hello\n");
  const git = (...args) => execFileSync("git", ["-C", workspace, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { windowsHide: true, stdio: "ignore" });
  git("init", "-q"); git("add", "."); git("commit", "-qm", "first");
  const script = () => [
    [{ type: "text", chunks: ["I will write the file."] }, { type: "tool", name: "Write", input: { file_path: path.join(workspace, "notes.md"), content: "# Notes\n" } }, { type: "finish", reason: "tool_use" }],
    [{ type: "tool", name: "Read", input: { file_path: path.join(workspace, "README.md") } }, { type: "finish", reason: "tool_use" }],
    [{ type: "text", chunks: ["Done.\n\n```js\nconsole.log(1)\n```\n"] }, { type: "finish", reason: "stop" }],
  ];
  const registry = testRegistry();
  const provider = new MockProvider({ scripts: Array.from({ length: 60 }, script).flat() });
  registry.register(provider);
  const { app } = buildApp({
    workspaceRoot: workspace, host: "127.0.0.1", port: PORT, version: VERSION, userHome: home, dataDir: home, dbPath: path.join(home, "h.db"),
    vault: new Vault({ dataDir: home, keyring: new MemorySecretStore() }), registry, uiDir, log: () => undefined,
    catalog: [{ provider: "mock", id: "mock-scripted", contextWindow: 100_000, maxOutputTokens: 4096, supportsVision: false, supportsTools: true, supportsThinking: false, source: "catalog" }],
  });
  await app.listen({ host: "127.0.0.1", port: PORT });
  const base = "http://127.0.0.1:" + PORT;
  const browser = await chromium.launch();
  const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, permissions: ["clipboard-read", "clipboard-write"], acceptDownloads: true });
  let page;
  let events = [];
  let crashed = false;
  /** A new tab. One tab reloaded hundreds of times can run out of memory, which says nothing about the UI. */
  async function newTab() {
  if (page !== undefined) await page.close().catch(() => undefined);
  crashed = false;
  const made = await context.newPage();
  page = made;
  page.setDefaultTimeout(8_000);
  page.on("crash", () => { crashed = true; });
  page.on("pageerror", (e) => events.push({ bad: true, what: "error: " + e.message.slice(0, 200) }));
  page.on("dialog", (d) => { events.push({ what: "dialog" }); void d.accept("x").catch(() => undefined); });
  page.on("filechooser", () => events.push({ what: "file chooser" }));
  page.on("download", () => events.push({ what: "download" }));
  page.on("request", (r) => { if (r.url().includes("/api/")) events.push({ what: r.method() + " " + new URL(r.url()).pathname, call: r.method() !== "GET" }); });
  page.on("response", (r) => { if (r.url().includes("/api/") && r.status() >= 500) events.push({ bad: true, what: "HTTP " + r.status() + " " + new URL(r.url()).pathname }); });
  await page.route("**/api/**", async (route) => {
    const r = route.request();
    const p = new URL(r.url()).pathname;
    // Routing is locked until a model key is saved: shown as unlocked, so its pages can be pressed too.
    if (r.method() === "GET" && p === "/api/router") {
      const res = await route.fetch();
      return route.fulfill({ response: res, json: { ...(await res.json()), brainProvider: "groq", brainLocked: false } });
    }
    if (r.method() !== "GET" && OUTSIDE.test(p)) return route.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ error: { code: "conflict", message: "stand-in: not carried out in this test" } }) });
    return route.continue();
  });
  }
  await newTab();
  context.on("page", (p) => { void p.opener().then((from) => { if (from === null) return; events.push({ what: "new page " + p.url() }); return p.close(); }).catch(() => undefined); });

  /** Every control that can be pressed now, with a name that is the same after a reload. */
  const controls = () => page.evaluate(() => {
    const seen = new Set();
    const out = [];
    const shown = (what) => [...document.querySelectorAll(what)].filter((d) => d.getBoundingClientRect().width > 0);
    // A modal dialog covers everything behind it, the settings too: those buttons are pressed when it is closed.
    const layer = (d) => (d === null ? 0 : Math.max(Number(getComputedStyle(d).zIndex) || 0, layer(d.parentElement)));
    const modal = shown('[aria-modal="true"]').sort((a, b) => layer(a) - layer(b)).at(-1);
    const top = [...(modal !== undefined ? [modal] : shown('[role="dialog"],[data-testid="settings-drawer"]')), ...shown('[role="menu"],[role="listbox"]')];
    for (const el of document.querySelectorAll('button,[role="button"],[role="tab"],[role="menuitem"],[role="switch"],[role="option"],summary,a[href],input[type="checkbox"],input[type="radio"],select')) {
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0 || el.disabled || el.getAttribute("aria-disabled") === "true" || getComputedStyle(el).visibility === "hidden") continue;
      const words = (el.getAttribute("aria-label") || el.getAttribute("title") || el.innerText || el.name || "").replace(/\s+/g, " ").trim().slice(0, 60);
      const name = (el.dataset.testid ?? "") + "|" + words.replace(/\d+/g, "#");
      const key = (el.tagName.toLowerCase() + "|" + name).replace(/[0-9a-f]{8}-[0-9a-f-]{20,}/g, "ID");
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ key, inside: top.length === 0 || top.some((d) => d.contains(el)) });
      el.dataset.pressKey = key;
    }
    return out;
  });
  const at = (key) => page.locator('[data-press-key="' + key.replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"]').first();
  /** The mark is lost when the page redraws an element while its data loads: marked and pressed once more. A covered button fails twice. */
  const press = async (key) => {
    try {
      await at(key).click({ timeout: 3_000 });
    } catch {
      await controls();
      await at(key).click({ timeout: 3_000 });
    }
  };
  const settle = (ms = 250) => page.waitForTimeout(ms);

  /** Back to a screen from nothing: a reload, then the way to it. */
  let visits = 0;
  let chat = null;
  let chatOf = "";
  async function reach(screen, way) {
    if (crashed || ++visits % 40 === 0) await newTab();
    await page.goto(base + "/", { waitUntil: "domcontentloaded" });
    if (screen.session === true) {
      // One with a real conversation in it: the page makes an empty one by itself. Pressing "delete" removes it, so then a new one.
      if (chat !== null && !(await page.request.get(base + "/api/sessions/" + chat)).ok()) chat = null;
      if (screen.asking === true || chatOf !== screen.name) chat = null;
      chatOf = screen.name;
      chat ??= await makeSession(screen.asking === true);
      const id = chat;
      await page.goto(base + "/#/s/" + id, { waitUntil: "domcontentloaded" });
      await page.reload({ waitUntil: "domcontentloaded" });
    }
    await page.locator('[data-testid="app-shell"]').waitFor();
    await settle(350);
    for (const step of screen.open) {
      if (step === "settings") { await page.keyboard.press("Control+,"); await page.locator('[data-testid="settings-drawer"]').waitFor(); }
      else await page.locator('[data-testid="' + step + '"]').click();
      await settle(350);
    }
    if (screen.unfold === true) for (const t of await page.locator('[data-testid="work-group-toggle"]').all()) await t.click().catch(() => undefined);
    for (const key of way) {
      await controls();
      await press(key);
      await settle();
    }
  }

  /** A session with a real conversation: finished, or stopped at the question whether it may write the file. */
  async function makeSession(asking = false) {
    const made = await (await page.request.post(base + "/api/sessions", { data: { workspacePath: workspace, title: "Buttons", providerId: "mock", modelId: "mock-scripted", mode: asking ? "default" : "acceptEdits" } })).json();
    provider.scriptQueue.splice(0, Infinity, ...script());
    await page.request.post(base + "/api/sessions/" + made.id + "/messages", { data: { content: "write the notes" } });
    await page.goto(base + "/#/s/" + made.id, { waitUntil: "domcontentloaded" });
    await page.reload({ waitUntil: "domcontentloaded" });
    await (asking ? page.getByText("Permission required") : page.getByText("console.log")).first().waitFor();
    return made.id;
  }

  const pressed = new Map();
  const kinds = new Map();
  /** "connector-add-sanity | connect" and "connector-add-linear | connect" are one kind of button. */
  const kindOf = (key) => {
    const [tag, id, ...words] = key.split("|");
    const parts = id.split("-");
    return parts.length > 2 ? tag + "|" + parts.slice(0, 2).join("-") + "|" + words.join("|") + "." : tag + "|" + id;
  };
  let skipped = 0;
  const retried = new Set();
  const problems = [];
  // Said at once too, so a run that is stopped halfway still tells what it found.
  const problem = (text) => { problems.push(text); if (process.env.SHOW === "1") console.log("  ! " + text); };
  const only = process.env.ONLY;
  const mine = SCREENS.filter((s, i) => i % parts === part - 1 && (only === undefined || s.name.includes(only)));
  for (const screen of mine) {
    if (process.env.SHOW === "1") console.log("> " + screen.name);
    const queue = [[]];
    let first = true;
    while (queue.length > 0) {
      const way = queue.shift();
      let found;
      try {
        await reach(screen, way);
        found = await controls();
      } catch (e) {
        if (first) problem(screen.name + ": could not be opened: " + String(e.message).split("\n")[0]);
        first = false;
        continue;
      }
      if (screen.within !== undefined) {
        const inside = await page.locator(screen.within + " [data-press-key]").evaluateAll((l) => l.map((e) => e.dataset.pressKey));
        found = found.filter((c) => inside.includes(c.key));
      }
      const inDialog = screen.open.length > 0 || way.length > 0;
      const todo = found.filter((c) => !pressed.has(c.key) && (!inDialog || c.inside));
      first = false;
      let fresh = true;
      for (const c of todo) {
        if (pressed.has(c.key)) continue;
        // Rows of one long list have the same button: the first few stand for the rest.
        const kind = kindOf(c.key);
        if (!kind.endsWith("|")) {
          const same = (kinds.get(kind) ?? 0) + 1;
          kinds.set(kind, same);
          if (same > SAME) { skipped++; continue; }
        }
        pressed.set(c.key, null);
        if (/press keys/.test(c.key)) continue; // it waits for a key, not a click
        const label = screen.name + " > " + [...way, c.key].map((k) => k.split("|").slice(1).filter(Boolean).join(" ")).join(" > ");
        try {
          if (!fresh) await reach(screen, way);
          await controls();
          if ((await at(c.key).count()) === 0) { pressed.delete(c.key); continue; }
          const already = await at(c.key).evaluate((el) => el.getAttribute("aria-selected") === "true" || el.getAttribute("aria-pressed") === "true" || el.getAttribute("aria-checked") === "true" || el.getAttribute("aria-current") !== null || (el.type === "radio" && el.checked));
          await page.evaluate(() => {
            window.__changes = 0;
            window.__copied = false;
            const was = navigator.clipboard?.writeText?.bind(navigator.clipboard);
            if (was) navigator.clipboard.writeText = (t) => { window.__copied = true; return was(t); };
            new MutationObserver((l) => { window.__changes += l.filter((m) => !(m.type === "attributes" && ["style", "data-press-key"].includes(m.attributeName))).length; }).observe(document.body, { childList: true, subtree: true, attributes: true, characterData: true });
          });
          events = [];
          const before = await page.evaluate(() => ({ url: location.href, focus: document.activeElement?.outerHTML.slice(0, 80), scroll: [...document.querySelectorAll("*")].reduce((n, e) => n + e.scrollTop, 0) }));
          const isSelect = c.key.startsWith("select|");
          if (isSelect) {
            const options = await at(c.key).locator("option:not([disabled])").evaluateAll((l) => l.map((o) => o.value));
            const now = await at(c.key).inputValue();
            const other = options.find((o) => o !== now);
            if (other === undefined) continue;
            await at(c.key).selectOption(other, { timeout: 3_000 });
            // The choice itself is no change of the page's elements, so it is read back.
            if ((await at(c.key).inputValue().catch(() => other)) === other) events.push({ what: "chose " + other });
          } else await press(c.key);
          fresh = false;
          await settle(450);
          const after = await page.evaluate(() => ({ url: location.href, focus: document.activeElement?.outerHTML.slice(0, 80), changes: window.__changes ?? 1, copied: window.__copied, crash: document.querySelector('[data-testid="crash-screen"]') !== null, scroll: [...document.querySelectorAll("*")].reduce((n, e) => n + e.scrollTop, 0), toast: document.querySelector('[data-testid="toast"]')?.textContent ?? "" }));
          for (const e of events.filter((e) => e.bad)) problem(label + ": " + e.what);
          if (after.crash) problem(label + ": the crash screen came up");
          const did = events.length > 0 || after.changes > 0 || after.copied || after.url !== before.url || after.focus !== before.focus || after.scroll !== before.scroll;
          if (!did && !already) problem(label + ": nothing happened");
          pressed.set(c.key, events.filter((e) => e.call).map((e) => e.what).join(", ") || "ok");
          const now = await controls();
          // The same buttons on the same page: the next one is pressed right here. Anything else starts from a reload.
          fresh = !after.crash && !isSelect && after.url === before.url && now.length === found.length && now.every((n) => found.some((f) => f.key === n.key));
          // Settings opened from a page, or closed again, is another screen of the list: it is pressed there.
          const settingsOpen = await page.locator('[data-testid="settings-drawer"]').count() > 0;
          if (way.length + 1 < DEPTH && !isSelect && !after.crash && settingsOpen === screen.open.includes("settings")) {
            if (now.some((n) => !pressed.has(n.key) && (kinds.get(kindOf(n.key)) ?? 0) < SAME && !found.some((f) => f.key === n.key))) queue.push([...way, c.key]);
          }
        } catch (e) {
          fresh = false;
          const why = String(e.message);
          // Tried once more in a new tab: only a page that crashes again there is the UI's own fault.
          // The same for one that something left by the button before it was in the way of: once more from a reload.
          if (!retried.has(c.key)) { retried.add(c.key); chat = null; /* an earlier press may have changed this chat (its model, its mode): retried in a new one */ pressed.delete(c.key); kinds.set(kindOf(c.key), (kinds.get(kindOf(c.key)) ?? 1) - 1); todo.push(c); continue; }
          problem(label + ": could not be pressed: " + (why.match(/<[^>]+>[^\n]*intercepts pointer events/)?.[0] ?? why.split("\n")[0]).slice(0, 180));
        }
      }
    }
    console.log(screen.name + ": " + pressed.size + " pressed so far");
  }
  await browser.close();
  // A live event stream can hold the server open: not waited for.
  await Promise.race([app.close(), new Promise((r) => setTimeout(r, 3_000))]);
  try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* a temporary folder */ }
  if (process.env.SHOW === "1") for (const [k, v] of pressed) console.log("  " + k + " -> " + v);
  console.log("\n" + pressed.size + " controls pressed, " + problems.length + " problems" + (skipped > 0 ? " (" + skipped + " more rows of long lists left out)" : ""));
  for (const p of problems) console.log("  - " + p);
  process.exit(problems.length === 0 ? 0 : 1);
}
await main();
