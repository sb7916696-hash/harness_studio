import { mkdtempSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveWorkerConfig } from "./config.js";
import { VciWorkerError, type DecidePayload } from "./protocol.js";
import { fakeWorkerConfig } from "./test-support/harness.js";
import { VciWorkerClient } from "./worker-client.js";

const route: DecidePayload = { task: "route", request: "fix the bug" };
const clients: VciWorkerClient[] = [];

function create(mode: string, argument = "", overrides = {}) {
  const debug = vi.fn<(message: string) => void>();
  const client = new VciWorkerClient(fakeWorkerConfig(mode, argument, overrides), debug);
  clients.push(client);
  return { client, debug };
}
const options = () => ({ signal: new AbortController().signal, timeoutMs: 5_000 });

afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.stop()));
});

describe("config", () => {
  it("builds the worker command from backend, model and threads", () => {
    const config = resolveWorkerConfig(
      { cwd: ".", backend: "hf-llm", model: "Org/Model", threads: 4, python: "py" },
      (value) => value,
    );
    expect(config).toMatchObject({
      command: "py",
      args: [
        "-m",
        "vci_brain.inference.worker",
        "--backend",
        "hf-llm",
        "--model",
        "Org/Model",
        "--threads",
        "4",
      ],
      startupTimeoutMs: 120_000,
      requestTimeoutMs: 20_000,
    });
  });

  it("stays unconfigured until cwd, backend and model are set, and rejects bad types", () => {
    expect(resolveWorkerConfig({ backend: "vci" }, (value) => value)).toBeUndefined();
    expect(resolveWorkerConfig(undefined, (value) => value)).toBeUndefined();
    expect(() => resolveWorkerConfig({ threads: 0 }, (value) => value)).toThrow(/threads/);
  });
});

describe("VciWorkerClient", () => {
  it("round-trips requests through one persistent process and routes stderr to debug", async () => {
    const { client, debug } = create("ok");
    const first = await client.decide(route, options());
    const second = await client.decide(route, options());
    expect(first.reply).toMatchObject({ kind: "route", intent: "bug_fix" });
    expect(first.backend).toBe("fake");
    // Same pid: the worker stays warm between requests.
    expect(second.model).toBe(first.model);
    expect(debug).toHaveBeenCalledWith("worker stderr: fake worker handled a request");
  });

  it("restarts once after a crash and answers the request", async () => {
    const marker = path.join(mkdtempSync(path.join(tmpdir(), "vci-")), "crashed");
    const { client, debug } = create("crash-once", marker);
    const answer = await client.decide(route, options());
    expect(existsSync(marker)).toBe(true);
    expect(answer.reply).toMatchObject({ kind: "route" });
    expect(debug).toHaveBeenCalledWith("worker crashed during a request; restarting once");
  });

  it("fails when the restarted worker crashes again", async () => {
    const { client } = create("crash-always");
    await expect(client.decide(route, options())).rejects.toMatchObject({ code: "crashed" });
  });

  it("kills a worker that exceeds the request timeout and starts a new one next time", async () => {
    const { client } = create("hang");
    await expect(client.decide(route, { ...options(), timeoutMs: 150 })).rejects.toMatchObject({
      code: "timeout",
    });
    await expect(client.decide(route, { ...options(), timeoutMs: 150 })).rejects.toMatchObject({
      code: "timeout",
    });
  });

  it("kills the worker and rethrows the reason when the caller cancels", async () => {
    const { client } = create("hang");
    const controller = new AbortController();
    const pending = client.decide(route, { signal: controller.signal, timeoutMs: 5_000 });
    setTimeout(() => controller.abort(new Error("cancelled by caller")), 200);
    await expect(pending).rejects.toThrow("cancelled by caller");
  });

  it("rejects an already cancelled signal without starting a process", async () => {
    const { client } = create("ok");
    const controller = new AbortController();
    controller.abort(new Error("early"));
    expect(() => client.decide(route, { signal: controller.signal, timeoutMs: 100 })).toThrow(
      "early",
    );
  });

  it("checks admission again when a queued request starts", async () => {
    const { client } = create("ok");
    let open = true;
    const first = client.decide(route, options());
    const second = client.decide(route, { ...options(), isAdmissible: () => open });
    open = false;
    await first;
    await expect(second).rejects.toMatchObject({ code: "closed" });
  });

  it("bounds the queue", async () => {
    const { client } = create("hang");
    const controller = new AbortController();
    const held = Array.from({ length: 4 }, () =>
      client
        .decide(route, { signal: controller.signal, timeoutMs: 5_000 })
        .catch((error: unknown) => error),
    );
    await expect(client.decide(route, options())).rejects.toMatchObject({ code: "unavailable" });
    controller.abort(new Error("done"));
    await Promise.all(held);
  });

  it("rejects an oversized request line before sending it", async () => {
    const { client } = create("ok");
    await expect(
      client.decide({ task: "route", request: "x".repeat(70_000) }, options()),
    ).rejects.toMatchObject({ code: "too-large" });
  });

  it("treats non-protocol output as a protocol failure", async () => {
    for (const mode of ["garbage", "wrong-id", "garbage-ready"]) {
      const { client } = create(mode);
      await expect(client.decide(route, options())).rejects.toMatchObject({ code: "protocol" });
    }
  });

  it("reports ok:false with the worker code", async () => {
    const { client } = create("ok-false", "invalid_reply");
    const error = await client.decide(route, options()).catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(VciWorkerError);
    expect(error).toMatchObject({ code: "worker-error", workerCode: "invalid_reply" });
  });

  it("is unavailable when the command is missing, exits early or never becomes ready", async () => {
    const missing = new VciWorkerClient(
      { ...fakeWorkerConfig("ok"), command: "definitely-not-a-real-python" },
      () => {},
    );
    clients.push(missing);
    await expect(missing.decide(route, options())).rejects.toMatchObject({ code: "unavailable" });
    const { client: exits } = create("no-ready");
    await expect(exits.decide(route, options())).rejects.toMatchObject({ code: "unavailable" });
    const { client: slow } = create("never-ready", "", { startupTimeoutMs: 300 });
    await expect(slow.decide(route, options())).rejects.toMatchObject({ code: "unavailable" });
  });

  it("refuses new work after stop", async () => {
    const { client } = create("ok");
    await client.decide(route, options());
    await client.stop();
    await expect(client.decide(route, options())).rejects.toMatchObject({ code: "unavailable" });
  });
});
