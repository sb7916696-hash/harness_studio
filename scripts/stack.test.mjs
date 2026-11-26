// Unit tests for the pure/injectable llama-server logic of scripts/stack.mjs. Run: node --test scripts/stack.test.mjs
// No process is started and no port is opened: every effect is an injected fake.
import assert from "node:assert/strict";
import test from "node:test";
import { ensureLlama, isLoopbackHost, ownerNote, parseLlamaBaseUrl, pidState } from "./stack.mjs";

const CFG = `models: { providers: { "llama-cpp": { baseUrl: "http://127.0.0.1:8089/v1", api: "x", models: [] } } }`;
const llama = { baseUrl: "http://127.0.0.1:8089/v1", host: "127.0.0.1", port: 8089 };

function deps(over = {}) {
  const calls = { run: 0, write: 0, said: [] };
  return {
    calls,
    d: { portOpen: async () => false, health: async () => true, pids: {}, info: () => null, runScript: async () => { calls.run++; return 4242; }, writePids() { calls.write++; }, sleep: async () => {}, say: (m) => calls.said.push(m), ...over },
  };
}

test("parseLlamaBaseUrl reads the llama-cpp provider only", () => {
  assert.deepEqual(parseLlamaBaseUrl(CFG), llama);
  assert.equal(parseLlamaBaseUrl(`providers: { other: { baseUrl: "http://127.0.0.1:1/v1" } }`), null);
  assert.equal(parseLlamaBaseUrl(`"llama-cpp": { baseUrl: "not a url" }`), null);
  assert.equal(parseLlamaBaseUrl(`"llama-cpp": { baseUrl: "http://[::1]:9000/v1" }`).host, "::1");
});

test("loopback detection", () => {
  for (const h of ["127.0.0.1", "localhost", "LOCALHOST", "::1"]) assert.equal(isLoopbackHost(h), true, h);
  for (const h of ["10.0.0.5", "example.com", "0.0.0.0", "192.168.1.2"]) assert.equal(isLoopbackHost(h), false, h);
});

test("starts the script once when loopback and nothing listens, and records the pid", async () => {
  const { d, calls } = deps();
  assert.equal(await ensureLlama(llama, d), "started");
  assert.equal(calls.run, 1);
  assert.equal(calls.write, 1);
  assert.deepEqual({ pid: d.pids.llama.pid, port: d.pids.llama.port, match: d.pids.llama.match }, { pid: 4242, port: 8089, match: "llama-server" });
});

test("never starts a duplicate: an existing listener is reused and not recorded", async () => {
  const { d, calls } = deps({ portOpen: async () => true });
  assert.equal(await ensureLlama(llama, d), "reused");
  assert.equal(calls.run, 0);
  assert.equal(d.pids.llama, undefined);
});

test("never starts a duplicate: the stack's own still-loading server is waited for", async () => {
  let polls = 0;
  const { d, calls } = deps({ pids: { llama: { pid: 7, port: 8089, match: "llama-server" } }, info: (p) => (p === 7 ? { commandLine: "C:/x/llama-server.exe -m a" } : null), health: async () => ++polls >= 3 });
  assert.equal(await ensureLlama(llama, d), "waited");
  assert.equal(calls.run, 0);
  assert.equal(polls, 3);
});

test("a stale recorded pid (process gone) does not block a fresh start", async () => {
  const { d, calls } = deps({ pids: { llama: { pid: 7, port: 8089, match: "llama-server" } }, info: () => null });
  assert.equal(await ensureLlama(llama, d), "started");
  assert.equal(calls.run, 1);
  assert.equal(d.pids.llama.pid, 4242);
});

test("never touches a non-loopback provider or a missing one", async () => {
  for (const l of [{ baseUrl: "http://10.1.2.3:8089/v1", host: "10.1.2.3", port: 8089 }, { baseUrl: "https://api.example.com/v1", host: "api.example.com", port: 443 }, null]) {
    const probed = [];
    const { d, calls } = deps({ portOpen: async (p) => { probed.push(p); return false; } });
    assert.equal(await ensureLlama(l, d), "skipped");
    assert.equal(calls.run, 0);
    assert.deepEqual(probed, []);
    assert.equal(d.pids.llama, undefined);
  }
});

test("a failing start script propagates and records nothing", async () => {
  const { d, calls } = deps({ runScript: async () => null });
  await assert.rejects(() => ensureLlama(llama, d), /did not report a pid/);
  assert.equal(calls.write, 0);
  assert.equal(d.pids.llama, undefined);
});

test("a recorded pid counts only while it is alive and still that program (F6)", () => {
  const e = { pid: 23824, match: "llama-server" };
  assert.equal(pidState(e, null), "gone");
  assert.equal(pidState(e, { commandLine: "notepad.exe" }), "other");
  assert.equal(pidState(e, { commandLine: "llama-server.exe -m x" }), "ours");
  assert.equal(pidState(undefined, null), "none");
});

test("reusing a listener with a stale record says so, drops the record and saves (F6)", async () => {
  const { d, calls } = deps({ portOpen: async () => true, pids: { llama: { pid: 23824, port: 8089, match: "llama-server" } } });
  assert.equal(await ensureLlama(llama, d), "reused");
  assert.match(calls.said.join("\n"), /recorded pid 23824 is gone.*not started by the stack/);
  assert.equal(d.pids.llama, undefined);
  assert.equal(calls.write, 1);
  assert.match(ownerNote({ llama: { pid: 5, match: "llama-server" } }, "llama", () => ({ commandLine: "llama-server" })), /started by the stack, pid 5/);
});

test("a reused pid belonging to another program is not waited for (F6)", async () => {
  const { d, calls } = deps({ pids: { llama: { pid: 7, port: 8089, match: "llama-server" } }, info: () => ({ commandLine: "chrome.exe" }) });
  assert.equal(await ensureLlama(llama, d), "started");
  assert.equal(calls.run, 1);
});
