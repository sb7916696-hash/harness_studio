/**
 * Shapes of well-known credentials, shared by the vault redactor and the inventory scrubber (F16).
 * Pure data and one function: no I/O, no imports, so any module may use it.
 */

/** Whole-match patterns: the entire match is replaced. */
export const SECRET_SHAPES: readonly RegExp[] = [
  /sk-ant-[A-Za-z0-9_-]{20,}/g, // Anthropic
  /sk-(?:proj-)?[A-Za-z0-9_-]{20,}/g, // OpenAI-style
  /(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}/g, // Stripe
  /AIza[A-Za-z0-9_-]{20,}/g, // Google API keys
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, // AWS access key ids
  /Bearer\s+[A-Za-z0-9._~+/=-]{16,}/gi, // Authorization headers
  /gh[pousr]_[A-Za-z0-9]{30,}/g, // GitHub tokens
  /github_pat_[A-Za-z0-9_]{30,}/g, // GitHub fine-grained tokens
  /glpat-[A-Za-z0-9_-]{16,}/g, // GitLab tokens
  /xox[baprs]-[A-Za-z0-9-]{10,}/g, // Slack tokens
  /\bhf_[A-Za-z0-9]{30,}/g, // Hugging Face
  /\bnpm_[A-Za-z0-9]{30,}/g, // npm
  /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}/g, // JWT
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, // PEM private keys
];

/**
 * Long hex (tokens, gateway-style secrets). Content digests named `sha256:` / `sha256-` are not secrets (model blobs).
 * Kept apart because persisted state (task records, profiles) stores its own hashes as hex and must not rewrite them.
 */
export const HEX_SHAPE: RegExp = /(?<!sha256[-:])\b[A-Fa-f0-9]{32,}\b/g;

/** Patterns that keep a prefix (the label) and replace only the value (group 2). */
export const KEYED_SHAPES: readonly RegExp[] = [
  // api_key=..., "token": "...", password: ..., client_secret=...
  /\b((?:api[_-]?key|apikey|access[_-]?key|access[_-]?token|auth[_-]?token|refresh[_-]?token|client[_-]?secret|secret|token|password|passwd|pwd)["']?\s*[=:]\s*["']?)(?!\[(?:REDACTED|redacted)\])([^\s"'&,;)}\]]{8,})/gi,
  // Authorization: Basic base64
  /(Authorization["']?\s*[:=]\s*["']?Basic\s+)([A-Za-z0-9+/]{8,}={0,2})/gi,
  // scheme://user:password@host
  /(\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:)([^\s/@]+)(?=@)/gi,
];

/** Replaces every credential shape in `text` with `mark`. Idempotent. */
export function redactSecretShapes(text: string, mark = "[REDACTED]", opts: { hex?: boolean } = {}): string {
  let out = text;
  for (const re of KEYED_SHAPES) out = out.replace(re, (_m, label: string) => label + mark);
  for (const re of SECRET_SHAPES) out = out.replace(re, mark);
  if (opts.hex !== false) out = out.replace(HEX_SHAPE, mark);
  return out;
}
