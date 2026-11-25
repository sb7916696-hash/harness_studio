/**
 * Global redactor (spec 15 §S3): scrubs known secret values and common token
 * shapes from logs, SSE payloads, error responses and persisted error columns.
 */
import crypto from "node:crypto";
import { redactSecretShapes } from "./secret-patterns.js";


const MAX_DEPTH = 12;

export class Redactor {
  private readonly known = new Set<string>();
  private sorted: string[] = [];

  /** Registers an exact secret value (>= 8 chars) for literal scrubbing. */
  addSecret(secret: string): void {
    if (typeof secret === "string" && secret.length >= 8 && !this.known.has(secret)) {
      this.known.add(secret);
      this.sorted = [...this.known].sort((a, b) => b.length - a.length);
    }
  }

  addSecrets(secrets: Iterable<string>): void {
    for (const s of secrets) this.addSecret(s);
  }

  /** Removes a secret from the exact-match set (vault delete). */
  removeSecret(secret: string): void {
    if (this.known.delete(secret)) {
      this.sorted = [...this.known].sort((a, b) => b.length - a.length);
    }
  }

  redact(text: string): string {
    return this.scrub(text, true);
  }

  /** Like `redact`, but leaves bare hex strings alone: for persisted state that stores its own hashes. */
  redactKeepingHex(text: string): string {
    return this.scrub(text, false);
  }

  private scrub(text: string, hex: boolean): string {
    if (typeof text !== "string" || text.length === 0) return text;
    let out = text;
    for (const secret of this.sorted) {
      if (out.includes(secret)) out = out.split(secret).join("[REDACTED]");
    }
    return redactSecretShapes(out, "[REDACTED]", { hex });
  }

  /** Deep copy with every string scrubbed; bare hex is kept when `keepHex` (persisted state with its own hashes). */
  redactObject<T>(value: T, depth = 0, keepHex = false): T {
    if (value === null || value === undefined) return value;
    if (typeof value === "string") return (keepHex ? this.redactKeepingHex(value) : this.redact(value)) as unknown as T;
    if (depth >= MAX_DEPTH) return value;
    if (Array.isArray(value)) return value.map((v) => this.redactObject(v, depth + 1, keepHex)) as unknown as T;
    if (typeof value === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        out[k] = this.redactObject(v, depth + 1, keepHex);
      }
      return out as unknown as T;
    }
    return value;
  }

  /** Returns a scrubbed message string for API error bodies. */
  scrubError(err: unknown): string {
    const message = err instanceof Error ? err.message : String(err);
    return this.redact(message);
  }
}

/** Process-wide redactor; server writes register secrets as they are stored/read. */
export const globalRedactor = new Redactor();

/** Stable non-secret fingerprint (audit/debug only). */
export function secretFingerprint(secret: string): string {
  return crypto.createHash("sha256").update(secret).digest("hex").slice(0, 16);
}
