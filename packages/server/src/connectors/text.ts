import { COOKBOOK } from "./cookbook.js";
import type { Outcome } from "./types.js";

const ANSI = /\u001b\[[0-9;?<>=!]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[()][0-9A-B]|\u001b[=>MNOP78]|\r(?!\n)/g;
export const stripAnsi = (s: string): string => s.replace(ANSI, "").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "");

const re = (src: string) => new RegExp(src, "i");
export const LOGIN_RE = re(COOKBOOK.patterns.login);
export const PAYMENT_RE = re(COOKBOOK.patterns.payment);
export const APPROVAL_RE = re(COOKBOOK.patterns.approval);
export const TTY_RE = re(COOKBOOK.patterns.ttyRequired);
export const RATE_RE = re(COOKBOOK.patterns.rateLimit);

/** Classifies the output of a FAILED or empty try honestly. Order matters: payment before login (a 402 may mention an account). */
export function classifyFailureText(text: string): Exclude<Outcome, "ok" | "timeout" | "not-applicable"> {
  const t = stripAnsi(text);
  if (PAYMENT_RE.test(t)) return "needs-payment";
  if (LOGIN_RE.test(t)) return "needs-login";
  if (APPROVAL_RE.test(t)) return "needs-approval";
  return "failed";
}

/** Pulls the answer text out of json / ndjson output. Generic key search, no per-app schema. */
export function extractAnswer(stdout: string, parser: "ndjson" | "json" | "text"): string {
  const text = stripAnsi(stdout).trim();
  if (parser === "text") return text;
  const objs: unknown[] = [];
  if (parser === "json") {
    try {
      objs.push(JSON.parse(text));
    } catch {
      /* fall through to line parse */
    }
  }
  if (objs.length === 0) {
    for (const line of text.split(/\r?\n/)) {
      const s = line.trim();
      if (!s.startsWith("{")) continue;
      try {
        objs.push(JSON.parse(s));
      } catch {
        /* not json */
      }
    }
  }
  if (objs.length === 0) return text;
  const textOf = (o: unknown): string => {
    if (typeof o === "string") return o;
    if (Array.isArray(o)) return o.map(textOf).join("");
    if (o !== null && typeof o === "object") {
      const r = o as Record<string, unknown>;
      for (const k of ["result", "response", "text", "output", "answer", "content", "message", "delta"]) if (r[k] !== undefined) {
        const v = textOf(r[k]);
        if (v !== "") return v;
      }
    }
    return "";
  };
  const final = [...objs].reverse().find((o) => o !== null && typeof o === "object" && ["result", "final", "done", "turn.completed", "response.completed"].includes(String((o as Record<string, unknown>)["type"])) && textOf(o) !== "");
  if (final !== undefined) return textOf(final);
  const pieces = objs.map(textOf).filter((s) => s !== "");
  return pieces.length === 0 ? "" : parser === "json" ? (pieces[pieces.length - 1] ?? "") : pieces.join("");
}
