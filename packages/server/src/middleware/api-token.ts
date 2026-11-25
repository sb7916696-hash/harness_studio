/**
 * The per-start API credential (security plan F5/F6).
 *
 * - `start.ts` creates a random token on every start (or takes one from the
 *   environment / a file, never from the command line) and keeps it in memory.
 * - The web UI receives it as an HttpOnly, SameSite=Strict cookie when it loads
 *   the page (`static.ts`); scripts send `Authorization: Bearer <token>`.
 * - Local tools (`scripts/stack.mjs`, `mcp-bridge.ts`) read it from
 *   `<data dir>/api-token`. Windows ignores the 0o600 mode, so the file relies on
 *   the user-profile ACL (the data dir lives under the user's own profile).
 *
 * This file has no dependency on fastify so the small bridge process can import it.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** Name of the cookie the UI session carries. */
export const SESSION_COOKIE = "thevel_session";

/** File (inside the data dir) where local tools find the running server's token. */
export const API_TOKEN_FILE = "api-token";

export function generateApiToken(): string {
  return crypto.randomBytes(32).toString("hex");
}

/** The data dir a server started now would use (mirrors `global-home.ts`). */
export function defaultApiDataDir(): string {
  return process.env.HARNESS_DATA_DIR ?? path.join(os.homedir(), ".harness", "data");
}

export function apiTokenPath(dataDir: string = defaultApiDataDir()): string {
  return path.join(dataDir, API_TOKEN_FILE);
}

/** Writes the token for local tools; returns the file path. */
export function writeApiTokenFile(dataDir: string, token: string): string {
  const file = apiTokenPath(dataDir);
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(file, token, { encoding: "utf-8", mode: 0o600 });
  return file;
}

/** Reads the running server's token for a local tool, or `undefined`. */
export function readApiTokenFile(dataDir: string = defaultApiDataDir()): string | undefined {
  try {
    const text = fs.readFileSync(apiTokenPath(dataDir), "utf-8").trim();
    return text === "" ? undefined : text;
  } catch {
    return undefined;
  }
}

/** Reads a token from a file (`--auth-token-file`); trims trailing whitespace. */
export function readTokenFromFile(file: string): string {
  const text = fs.readFileSync(file, "utf-8").trim();
  if (text === "") throw new Error(`Token file is empty: ${file}`);
  return text;
}

/** Builds the Set-Cookie value for the UI session. */
export function sessionCookie(token: string): string {
  return `${SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Strict`;
}

/** Extracts one cookie value from a `Cookie` header. */
export function cookieValue(header: string | undefined, name: string): string | undefined {
  if (header === undefined) return undefined;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() !== name) continue;
    const raw = part.slice(eq + 1).trim();
    try {
      return decodeURIComponent(raw);
    } catch {
      return raw;
    }
  }
  return undefined;
}
