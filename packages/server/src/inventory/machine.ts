/** This computer's RAM, CPU, GPU and free disk. No admin, no network; a failed probe leaves a field null. */
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { InventoryOptions, MachineFacts } from "./types.js";

type Exec = NonNullable<InventoryOptions["exec"]>;
const LINES = /\r?\n/;
const VIRTUAL = /basic render|remote display|virtual|indirect/i;

export const realExec: Exec = (file, args, timeoutMs) =>
  new Promise((resolve) => {
    try {
      execFile(file, args, { timeout: timeoutMs, windowsHide: true, maxBuffer: 1_000_000, encoding: "utf-8" }, (err, stdout) => resolve(err !== null && stdout === "" ? null : String(stdout)));
    } catch {
      resolve(null);
    }
  });

/** nvidia-smi ships with the NVIDIA driver; it reports real VRAM. */
async function nvidia(exec: Exec): Promise<MachineFacts["gpus"]> {
  const out = await exec("nvidia-smi", ["--query-gpu=name,memory.total", "--format=csv,noheader,nounits"], 3000);
  if (out === null) return [];
  const gpus: MachineFacts["gpus"] = [];
  for (const line of out.split(LINES)) {
    const m = /^(.+?),\s*(\d+)\s*$/.exec(line.trim());
    if (m !== null) gpus.push({ name: m[1]!.trim(), vramBytes: Number(m[2]) * 1024 * 1024, source: "nvidia-smi" });
  }
  return gpus;
}

/**
 * Windows display-adapter registry keys: the driver writes the true 64-bit memory size, unlike
 * Win32_VideoController.AdapterRAM, which caps at 4 GB. Readable without admin on most setups.
 */
async function windowsAdapters(exec: Exec): Promise<MachineFacts["gpus"]> {
  const script =
    "$k='HKLM:\\SYSTEM\\CurrentControlSet\\Control\\Class\\{4d36e968-e325-11cd-be10-08002be10318}\\0*';" +
    "Get-ItemProperty $k -ErrorAction SilentlyContinue | ForEach-Object { $n=$_.DriverDesc; $m=$_.'HardwareInformation.qwMemorySize'; if($n){ \"$n|$m\" } }";
  const out = await exec("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], 6000);
  if (out === null) return [];
  const gpus: MachineFacts["gpus"] = [];
  for (const line of out.split(LINES)) {
    const [name, mem] = line.trim().split("|");
    if (name === undefined || name === "" || VIRTUAL.test(name)) continue;
    const n = mem !== undefined && /^\d+$/.test(mem) ? Number(mem) : NaN;
    gpus.push({ name, vramBytes: Number.isFinite(n) && n > 0 ? n : null, source: "registry" });
  }
  return gpus;
}

/** Names only: Win32_VideoController.AdapterRAM caps at 4 GB and misstates shared memory, so no size is taken from it. */
async function windowsNames(exec: Exec): Promise<MachineFacts["gpus"]> {
  const out = await exec("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "Get-CimInstance Win32_VideoController | ForEach-Object { $_.Name }"], 6000);
  if (out === null) return [];
  return out.split(LINES).map((l) => l.trim()).filter((n) => n !== "" && !VIRTUAL.test(n)).map((name) => ({ name, vramBytes: null, source: "cim-name-only" }));
}

function diskFree(roots: string[]): MachineFacts["diskFree"] {
  const out: MachineFacts["diskFree"] = [];
  const seen = new Set<string>();
  for (const root of roots) {
    const drive = path.parse(path.resolve(root)).root || root;
    if (seen.has(drive.toLowerCase())) continue;
    seen.add(drive.toLowerCase());
    try {
      const s = fs.statfsSync(drive);
      out.push({ drive: drive.replace(/[\\/]+$/, ""), freeBytes: Number(s.bavail) * Number(s.bsize), totalBytes: Number(s.blocks) * Number(s.bsize) });
    } catch { /* drive not readable */ }
  }
  return out;
}

function safe<T>(f: () => T): T | null {
  try {
    return f();
  } catch {
    return null;
  }
}

export async function detectMachine(opts: InventoryOptions, home: string, extraRoots: string[]): Promise<MachineFacts> {
  const platform = opts.platform ?? process.platform;
  const exec = opts.exec ?? realExec;
  let gpus: MachineFacts["gpus"] = [];
  try {
    gpus = await nvidia(exec);
    if (platform === "win32") {
      let adapters = await windowsAdapters(exec);
      if (adapters.length === 0 && gpus.length === 0) adapters = await windowsNames(exec);
      // The registry fills in adapters nvidia-smi cannot see (AMD, Intel); nvidia-smi's numbers win for NVIDIA.
      for (const a of adapters) {
        const same = gpus.find((g) => g.name.toLowerCase().includes(a.name.toLowerCase()) || a.name.toLowerCase().includes(g.name.toLowerCase()));
        if (same === undefined) gpus.push(a);
      }
    }
  } catch { /* GPU unknown */ }
  const cpus = safe(() => os.cpus()) ?? [];
  const vrams = gpus.map((g) => g.vramBytes).filter((v): v is number => v !== null);
  return {
    platform,
    ramTotalBytes: opts.ramBytes ?? safe(() => os.totalmem()),
    ramFreeBytes: opts.freeRamBytes ?? safe(() => os.freemem()),
    cpuCores: cpus.length > 0 ? cpus.length : null,
    cpuModel: cpus[0]?.model?.trim() ?? null,
    gpus,
    vramBytes: vrams.length > 0 ? Math.max(...vrams) : null,
    diskFree: diskFree([home, ...extraRoots]),
  };
}
