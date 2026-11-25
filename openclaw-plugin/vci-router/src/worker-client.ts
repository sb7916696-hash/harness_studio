import type { ChildProcess } from "node:child_process";
import { spawnOomScoreAdjusted as spawn } from "openclaw/plugin-sdk/process-runtime";
import type { WorkerConfig } from "./config.js";
import {
  MAX_REQUEST_LINE_BYTES,
  VciWorkerError,
  parseAnswer,
  parseLine,
  workerErrorCode,
  type DecidePayload,
  type WorkerAnswer,
} from "./protocol.js";

const MAX_QUEUED = 4;
const MAX_UNTERMINATED_BYTES = 256 * 1024;
const MAX_STDERR_LINE = 500;
const ENV_ALLOW =
  /^(PATH|SYSTEMROOT|WINDIR|TEMP|TMP|TMPDIR|HOME|USERPROFILE|APPDATA|LOCALAPPDATA|LANG|LC_ALL|VIRTUAL_ENV|HF_.*|TRANSFORMERS_.*|PYTHON.*|TORCH_.*|CUDA_.*|OMP_.*|MKL_.*)$/i;

type Waiter = {
  /** Undefined while waiting for the `ready` line. */
  id?: string;
  resolve: (line: Record<string, unknown>) => void;
  reject: (error: Error) => void;
};
type Worker = {
  child: ChildProcess;
  /** True once the `ready` line arrived, so a later exit counts as a crash. */
  ready: boolean;
  retiring: boolean;
  stdout: string;
  waiter?: Waiter;
  failure?: Error;
  closed: Promise<void>;
};
type Task = {
  payload: DecidePayload;
  signal: AbortSignal;
  timeoutMs: number;
  isAdmissible?: () => boolean;
  resolve: (answer: WorkerAnswer) => void;
  reject: (error: unknown) => void;
};

/** The worker needs its runtime and model-cache variables, never gateway secrets. */
function workerEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { PYTHONUNBUFFERED: "1", PYTHONIOENCODING: "utf-8" };
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && ENV_ALLOW.test(key)) {
      env[key] = value;
    }
  }
  return env;
}

/**
 * One persistent worker process, one request at a time. The worker cannot cancel inference,
 * so a timeout, cancellation or protocol error kills it and the next request starts a new one.
 */
export class VciWorkerClient {
  private readonly queue: Task[] = [];
  private active = false;
  private worker?: Worker;
  private nextId = 1;
  private stopped = false;

  constructor(
    private readonly config: WorkerConfig,
    private readonly debug: (message: string) => void,
  ) {}

  decide(
    payload: DecidePayload,
    options: { signal: AbortSignal; timeoutMs: number; isAdmissible?: () => boolean },
  ): Promise<WorkerAnswer> {
    options.signal.throwIfAborted();
    if (this.stopped || this.queue.length + (this.active ? 1 : 0) >= MAX_QUEUED) {
      return Promise.reject(new VciWorkerError("unavailable"));
    }
    return new Promise((resolve, reject) => {
      this.queue.push({ payload, resolve, reject, ...options });
      void this.drain();
    });
  }

  async stop(): Promise<void> {
    this.stopped = true;
    for (const task of this.queue.splice(0)) {
      task.reject(new VciWorkerError("unavailable"));
    }
    const worker = this.worker;
    this.retire(worker, new VciWorkerError("unavailable"));
    await worker?.closed;
  }

  private async drain(): Promise<void> {
    if (this.active) {
      return;
    }
    this.active = true;
    try {
      for (let task = this.queue.shift(); task; task = this.queue.shift()) {
        try {
          // Admission is checked when the request starts, after any queue wait.
          task.signal.throwIfAborted();
          if (task.isAdmissible && !task.isAdmissible()) {
            throw new VciWorkerError("closed");
          }
          task.resolve(await this.run(task));
        } catch (error) {
          task.reject(error);
        }
      }
    } finally {
      this.active = false;
    }
  }

  private async run(task: Task): Promise<WorkerAnswer> {
    const id = String(this.nextId++);
    const line = `${JSON.stringify({ id, op: "decide", ...task.payload })}\n`;
    if (Buffer.byteLength(line) > MAX_REQUEST_LINE_BYTES) {
      throw new VciWorkerError("too-large");
    }
    // A crash after the worker was ready restarts it once; every other failure ends the request.
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.exchange(id, line, task);
      } catch (error) {
        if (attempt === 0 && error instanceof VciWorkerError && error.code === "crashed") {
          this.debug("worker crashed during a request; restarting once");
          task.signal.throwIfAborted();
          continue;
        }
        throw error;
      }
    }
  }

  private async exchange(id: string, line: string, task: Task): Promise<WorkerAnswer> {
    const worker = this.worker ?? this.start();
    if (!worker.ready) {
      await this.wait(worker, task.signal, this.config.startupTimeoutMs, undefined);
    }
    const waiting = this.wait(worker, task.signal, task.timeoutMs, id);
    worker.child.stdin?.write(line, (error) => {
      if (error) {
        this.retire(worker, new VciWorkerError("crashed"));
      }
    });
    const answer = await waiting;
    if (answer.ok !== true) {
      throw new VciWorkerError("worker-error", workerErrorCode(answer));
    }
    return parseAnswer(answer);
  }

  /** Waits for the ready line (no id) or the answer with `id`; timeout and abort kill the worker. */
  private wait(
    worker: Worker,
    signal: AbortSignal,
    timeoutMs: number,
    id: string | undefined,
  ): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => this.retire(worker, new VciWorkerError(id ? "timeout" : "unavailable")),
        timeoutMs,
      );
      const onAbort = () => this.retire(worker, signal.reason);
      const release = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
      };
      signal.addEventListener("abort", onAbort, { once: true });
      worker.waiter = {
        id,
        resolve: (value) => {
          release();
          resolve(value);
        },
        reject: (error) => {
          release();
          reject(error);
        },
      };
      if (worker.retiring) {
        worker.waiter.reject(worker.failure ?? new VciWorkerError("unavailable"));
      }
    });
  }

  private start(): Worker {
    const child = spawn(this.config.command, [...this.config.args], {
      cwd: this.config.cwd,
      env: workerEnv(),
      shell: false,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let resolveClosed = () => {};
    const worker: Worker = {
      child,
      ready: false,
      retiring: false,
      stdout: "",
      closed: new Promise<void>((resolve) => {
        resolveClosed = resolve;
      }),
    };
    this.worker = worker;
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => this.receive(worker, chunk));
    let stderr = "";
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      stderr += chunk;
      const lines = stderr.split("\n");
      stderr = (lines.pop() ?? "").slice(-MAX_STDERR_LINE);
      for (const entry of lines) {
        if (entry.trim()) {
          this.debug(`worker stderr: ${entry.slice(0, MAX_STDERR_LINE)}`);
        }
      }
    });
    child.stdin?.on("error", () => {});
    child.on("error", () => this.retire(worker, new VciWorkerError("unavailable")));
    child.once("close", () => {
      this.retire(worker, new VciWorkerError(worker.ready ? "crashed" : "unavailable"));
      resolveClosed();
    });
    return worker;
  }

  private receive(worker: Worker, chunk: string): void {
    if (worker.retiring) {
      return;
    }
    worker.stdout += chunk;
    const lines = worker.stdout.split("\n");
    worker.stdout = lines.pop() ?? "";
    if (Buffer.byteLength(worker.stdout) > MAX_UNTERMINATED_BYTES) {
      this.retire(worker, new VciWorkerError("protocol"));
      return;
    }
    for (const raw of lines) {
      if (worker.retiring) {
        return;
      }
      const line = parseLine(raw.trim());
      const waiter = worker.waiter;
      if (!line) {
        this.retire(worker, new VciWorkerError("protocol"));
      } else if (!worker.ready && line.op === "error") {
        // The worker could not load its backend (for example the llama-server is down): reported, with the worker's own code.
        this.retire(worker, new VciWorkerError("unavailable", workerErrorCode(line)));
      } else if (!worker.ready && line.op === "ready") {
        worker.ready = true;
        waiter?.resolve(line);
      } else if (worker.ready && waiter?.id !== undefined && line.id === waiter.id) {
        worker.waiter = undefined;
        waiter.resolve(line);
      } else {
        this.retire(worker, new VciWorkerError("protocol"));
      }
    }
  }

  private retire(worker: Worker | undefined, reason: unknown): void {
    if (!worker || worker.retiring) {
      return;
    }
    // A caller abort keeps its own Error reason; anything else becomes a plain unavailable.
    const failure = reason instanceof Error ? reason : new VciWorkerError("unavailable");
    worker.retiring = true;
    worker.failure = failure;
    if (this.worker === worker) {
      this.worker = undefined;
    }
    // Inference cannot be interrupted gracefully; the next request starts a new process.
    worker.child.kill();
    const waiter = worker.waiter;
    worker.waiter = undefined;
    waiter?.reject(failure);
  }
}
