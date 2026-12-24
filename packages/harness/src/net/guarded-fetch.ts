/**
 * A plain HTTP(S) GET that cannot be pointed at the local network.
 *
 *   - only http/https, no embedded credentials, no cloud-metadata hosts;
 *   - EVERY resolved address must be public unicast, checked before the request AND again at connect time
 *     (the socket's own DNS lookup is the guarded one, so a name cannot resolve differently between check and use);
 *   - redirects are followed by hand, at most `maxRedirects`, and each hop is checked like the first;
 *   - the body is read as a stream and cut at `maxBytes` (after decompression), the whole request has a deadline;
 *   - the content type is checked before the body is read.
 *
 * `allowLoopback` exists for local test servers only; it never lifts the other blocks.
 */
import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import zlib from "node:zlib";
import { assertPublicUrl, isBlockedAddress, SsrfError, type Lookup } from "./ssrf.js";

export const USER_AGENT = "Harness-Studio/0.1 (+local coding assistant)";

export class WebFetchError extends Error {
  constructor(
    message: string,
    readonly kind: "timeout" | "aborted" | "redirects" | "content-type" | "network" | "http",
  ) {
    super(message);
    this.name = "WebFetchError";
  }
}

export interface GuardedOptions {
  timeoutMs?: number;
  maxBytes?: number;
  maxRedirects?: number;
  headers?: Record<string, string>;
  signal?: AbortSignal;
  /** Content types accepted; default: text, HTML, JSON, XML. */
  acceptType?: (contentType: string) => boolean;
  /** Tests: let 127.0.0.0/8 and ::1 through. */
  allowLoopback?: boolean;
  lookup?: Lookup;
}

export interface GuardedResponse {
  /** The address that finally answered. */
  url: string;
  status: number;
  contentType: string;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
  /** The body was longer than `maxBytes` and was cut. */
  truncated: boolean;
  /** Every address visited before the last one. */
  redirects: string[];
}

const TEXTUAL = ["text/", "application/json", "application/xml", "application/xhtml+xml", "application/javascript", "application/ld+json", "application/rss+xml", "application/atom+xml"];
export function isTextualType(contentType: string): boolean {
  const type = contentType.toLowerCase();
  return TEXTUAL.some((prefix) => type.startsWith(prefix));
}

function isLoopback(address: string): boolean {
  const bare = address.replace(/^\[|\]$/g, "");
  return net.isIPv4(bare) ? bare.startsWith("127.") : bare === "::1";
}

const ALWAYS_BLOCKED_HOSTS = new Set(["metadata", "metadata.google.internal", "169.254.169.254", "fd00:ec2::254"]);

/** Refuses the address unless it is public (or loopback when `allowLoopback`). */
function addressAllowed(address: string, allowLoopback: boolean): boolean {
  if (!isBlockedAddress(address)) return true;
  return allowLoopback && isLoopback(address);
}

async function checkHop(raw: string, opts: GuardedOptions): Promise<URL> {
  if (opts.allowLoopback !== true) return (await assertPublicUrl(raw, opts.lookup ? { lookup: opts.lookup } : {})).url;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new SsrfError("Invalid URL: " + raw);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new SsrfError("Only http and https URLs can be fetched (got " + url.protocol + ")");
  if (url.username !== "" || url.password !== "") throw new SsrfError("URLs with embedded credentials are refused");
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (ALWAYS_BLOCKED_HOSTS.has(host)) throw new SsrfError("Refusing to fetch a metadata address: " + host);
  const addresses = net.isIP(host) !== 0 ? [host] : await (opts.lookup ?? defaultLookup)(host).catch(() => []);
  if (addresses.length === 0) throw new SsrfError("DNS lookup failed for " + host);
  if (addresses.some((a) => !addressAllowed(a, true))) throw new SsrfError("Refusing to fetch " + host + ": it resolves to a private or link-local address");
  return url;
}

const defaultLookup: Lookup = async (hostname) => (await dns.promises.lookup(hostname, { all: true, verbatim: true })).map((r) => r.address);

/** The socket's own name lookup: the answer that is checked is the answer that is connected to. */
function guardedLookup(opts: GuardedOptions) {
  const resolve = opts.lookup ?? defaultLookup;
  return (hostname: string, options: dns.LookupOptions, callback: (err: NodeJS.ErrnoException | null, address: unknown, family?: number) => void): void => {
    resolve(hostname)
      .then((addresses) => {
        if (addresses.length === 0) throw new SsrfError("DNS returned no addresses for " + hostname);
        if (addresses.some((a) => !addressAllowed(a, opts.allowLoopback === true))) throw new SsrfError("Refusing to connect to " + hostname + ": private or link-local address");
        const list = addresses.map((address) => ({ address, family: net.isIPv6(address) ? 6 : 4 }));
        if (options.all === true) callback(null, list);
        else callback(null, list[0]!.address, list[0]!.family);
      })
      .catch((e: unknown) => callback(e as NodeJS.ErrnoException, undefined));
  };
}

function decoder(encoding: string | undefined): zlib.Gunzip | zlib.Inflate | zlib.BrotliDecompress | null {
  switch ((encoding ?? "").toLowerCase()) {
    case "gzip":
    case "x-gzip":
      return zlib.createGunzip();
    case "deflate":
      return zlib.createInflate();
    case "br":
      return zlib.createBrotliDecompress();
    default:
      return null;
  }
}

interface Hop {
  status: number;
  headers: http.IncomingHttpHeaders;
  contentType: string;
  body: Buffer;
  truncated: boolean;
  location?: string;
}

function requestOnce(url: URL, opts: GuardedOptions, deadline: number): Promise<Hop> {
  return new Promise((resolve, reject) => {
    const lib = url.protocol === "https:" ? https : http;
    const maxBytes = opts.maxBytes ?? 5 * 1024 * 1024;
    const accept = opts.acceptType ?? isTextualType;
    const remaining = Math.max(1, deadline - Date.now());
    let settled = false;
    const finish = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      fn();
    };
    const req = lib.request(
      url,
      {
        method: "GET",
        agent: false,
        lookup: guardedLookup(opts) as unknown as net.LookupFunction,
        headers: { "user-agent": USER_AGENT, accept: "text/html,application/xhtml+xml,application/json,text/plain;q=0.9,*/*;q=0.5", "accept-encoding": "gzip, deflate, br", ...opts.headers },
      },
      (res) => {
        const status = res.statusCode ?? 0;
        const headers = res.headers;
        const contentType = String(headers["content-type"] ?? "text/plain");
        if (status >= 300 && status < 400 && typeof headers.location === "string") {
          res.resume();
          finish(() => resolve({ status, headers, contentType, body: Buffer.alloc(0), truncated: false, location: headers.location as string }));
          return;
        }
        if (status >= 200 && status < 300 && !accept(contentType)) {
          res.destroy();
          finish(() => reject(new WebFetchError("refusing non-text content (" + contentType + "); only text, HTML, JSON and XML documents are supported", "content-type")));
          return;
        }
        const chunks: Buffer[] = [];
        let total = 0;
        let truncated = false;
        const source = decoder(headers["content-encoding"] as string | undefined);
        const stream: NodeJS.ReadableStream = source !== null ? res.pipe(source) : res;
        source?.on("error", (e) => finish(() => reject(new WebFetchError("could not decode the response: " + e.message, "network"))));
        stream.on("data", (chunk: Buffer) => {
          if (truncated) return;
          if (total + chunk.length > maxBytes) {
            chunks.push(chunk.subarray(0, maxBytes - total));
            total = maxBytes;
            truncated = true;
            res.destroy();
            finish(() => resolve({ status, headers, contentType, body: Buffer.concat(chunks), truncated: true }));
            return;
          }
          chunks.push(chunk);
          total += chunk.length;
        });
        stream.on("end", () => finish(() => resolve({ status, headers, contentType, body: Buffer.concat(chunks), truncated })));
        res.on("error", (e) => finish(() => (truncated ? resolve({ status, headers, contentType, body: Buffer.concat(chunks), truncated }) : reject(new WebFetchError(e.message, "network")))));
      },
    );
    const onAbort = (): void => {
      req.destroy();
      finish(() => reject(new WebFetchError("aborted", "aborted")));
    };
    const timer = setTimeout(() => {
      req.destroy();
      finish(() => reject(new WebFetchError("timed out", "timeout")));
    }, remaining);
    if (opts.signal?.aborted === true) {
      onAbort();
      return;
    }
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    req.on("error", (e) => finish(() => reject(e instanceof SsrfError ? e : (e.cause instanceof SsrfError ? e.cause : new WebFetchError(e.message, "network")))));
    req.end();
  });
}

export async function guardedGet(raw: string, opts: GuardedOptions = {}): Promise<GuardedResponse> {
  const maxRedirects = opts.maxRedirects ?? 5;
  const deadline = Date.now() + (opts.timeoutMs ?? 30_000);
  const visited: string[] = [];
  let current = raw;
  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const url = await checkHop(current, opts); // before every request, redirects included
    let result: Hop;
    try {
      result = await requestOnce(url, opts, deadline);
    } catch (e) {
      if (e instanceof WebFetchError && e.kind === "timeout") throw new WebFetchError("timed out after " + (opts.timeoutMs ?? 30_000) + " ms (" + current + ")", "timeout");
      throw e;
    }
    if (result.location !== undefined) {
      visited.push(current);
      try {
        current = new URL(result.location, url).toString();
      } catch {
        throw new WebFetchError("redirect to an invalid address", "redirects");
      }
      continue;
    }
    return { url: current, status: result.status, contentType: result.contentType, headers: result.headers, body: result.body, truncated: result.truncated, redirects: visited };
  }
  throw new WebFetchError("too many redirects (max " + maxRedirects + ")", "redirects");
}
