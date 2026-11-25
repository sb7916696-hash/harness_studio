/**
 * Redaction for the inventory. Config readers only ever pick named fields (provider, model
 * names, base URLs); this is the second layer: a field whose name suggests a credential is never
 * copied, and every string in the finished report is scrubbed before it leaves the scanner.
 */
import { redactSecretShapes } from "../vault/secret-patterns.js";

/** Field names that suggest a credential. */
export const CREDENTIAL_NAME = /key|token|secret|passw|passwd|auth|bearer|credential|cookie|session|signature|cert/i;

/** Shapes of well-known credentials, wherever they appear. */
const INVENTORY_SHAPES: RegExp[] = [
  /sk-[A-Za-z0-9_-]{8,}/g, // lenient on purpose: the inventory prefers over-redacting
  /AIza[0-9A-Za-z_-]{20,}/g,
  /gh[pousr]_[A-Za-z0-9]{16,}/g,
  /xox[abprs]-[A-Za-z0-9-]{10,}/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/gi,
  // Long hex strings, except content digests (sha256-hex), which name model blobs and are not secrets.
  /(?<!sha256[-:])\b[A-Fa-f0-9]{40,}\b/g,
];

export function scrubString(s: string): string {
  let out = redactSecretShapes(s, "[redacted]");
  for (const re of INVENTORY_SHAPES) out = out.replace(re, "[redacted]");
  return out;
}

/** A URL with no user info, query or fragment: those are where keys hide. Null when not a URL. */
export function safeUrl(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.trim() === "") return null;
  try {
    const u = new URL(raw.trim());
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    return u.protocol + "//" + u.host + (u.pathname === "/" ? "" : u.pathname.replace(/\/+$/, ""));
  } catch {
    return null;
  }
}

/** Deep copy of a value with every string scrubbed and credential-named properties dropped. */
export function redactDeep<T>(value: T): T {
  if (typeof value === "string") return scrubString(value) as T;
  if (Array.isArray(value)) return value.map((v) => redactDeep(v)) as T;
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      // The report's own flags (e.g. "toolCalling") never contain these words, so a hit is a leak.
      if (CREDENTIAL_NAME.test(k)) continue;
      out[k] = redactDeep(v);
    }
    return out as T;
  }
  return value;
}
