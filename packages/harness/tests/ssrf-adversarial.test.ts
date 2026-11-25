/**
 * F18: adversarial SSRF and robots tests. No external network: public names are faked through the injected resolver,
 * and the only sockets are ephemeral loopback servers.
 */
import http from "node:http";
import zlib from "node:zlib";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { guardedGet } from "../src/net/guarded-fetch.js";
import { isAllowed, parseRobots } from "../src/net/robots.js";
import { assertPublicUrl, isBlockedAddress, SsrfError } from "../src/net/ssrf.js";

const PUBLIC = "93.184.216.34";
const pub = async (): Promise<string[]> => [PUBLIC];

describe("assertPublicUrl: literal hosts", () => {
  const refused = [
    "http://127.0.0.1/",
    "http://0x7f.1/",
    "http://0x7f000001/",
    "http://2130706433/",
    "http://017700000001/",
    "http://0177.0.0.1/",
    "http://127.1/",
    "http://0/",
    "http://[::1]/",
    "http://[::]/",
    "http://[::ffff:127.0.0.1]/",
    "http://[::ffff:7f00:1]/",
    "http://[::ffff:a9fe:a9fe]/", // 169.254.169.254
    "http://[::127.0.0.1]/",
    "http://[64:ff9b::7f00:1]/", // NAT64 to loopback
    "http://[64:ff9b::a00:1]/", // NAT64 to 10.0.0.1
    "http://[2002:7f00:1::]/", // 6to4 of 127.0.0.1
    "http://[2001:0:4136:e378:8000:63bf:3fff:fdd2]/", // Teredo
    "http://[fec0::1]/",
    "http://[fe80::1]/",
    "http://[fd00:ec2::254]/",
    "http://169.254.169.254/latest/meta-data/",
    "http://10.0.0.1/",
    "http://192.168.1.1/",
    "http://172.31.0.1/",
    "http://100.64.0.1/",
    "http://localhost/",
    "http://localhost./",
    "http://localhost../",
    "http://LOCALHOST/",
    "http://foo.localhost/",
    "http://printer.local/",
    "http://metadata.google.internal/",
    "http://user:pw@example.com/",
    "http://:pw@example.com/",
    "ftp://example.com/",
    "file:///etc/passwd",
    "gopher://example.com/",
    "javascript:alert(1)",
    "data:text/plain,hi",
    "not a url",
  ];
  for (const url of refused) {
    it("refuses " + url, async () => {
      await expect(assertPublicUrl(url, { lookup: pub })).rejects.toBeInstanceOf(SsrfError);
    });
  }

  it("accepts a public literal, a public name and a public mapped address", async () => {
    await expect(assertPublicUrl("http://93.184.216.34/")).resolves.toBeTruthy();
    await expect(assertPublicUrl("http://example.com/", { lookup: pub })).resolves.toBeTruthy();
    await expect(assertPublicUrl("http://[::ffff:5db8:d822]/")).resolves.toBeTruthy(); // 93.184.216.34
    await expect(assertPublicUrl("http://[2002:5db8:d822::]/")).resolves.toBeTruthy(); // 6to4 of a public address
  });

  it("isBlockedAddress covers unparseable and edge input", () => {
    expect(isBlockedAddress("garbage")).toBe(true);
    expect(isBlockedAddress("255.255.255.255")).toBe(true);
    expect(isBlockedAddress("[::1]")).toBe(true);
    expect(isBlockedAddress("fe80::1%eth0")).toBe(true);
    expect(isBlockedAddress("2606:4700:4700::1111")).toBe(false);
  });
});

describe("assertPublicUrl: DNS", () => {
  it("refuses a name that resolves to both a public and a private address", async () => {
    await expect(assertPublicUrl("http://mixed.example/", { lookup: async () => [PUBLIC, "10.0.0.5"] })).rejects.toBeInstanceOf(SsrfError);
    await expect(assertPublicUrl("http://mixed.example/", { lookup: async () => [PUBLIC, "::ffff:127.0.0.1"] })).rejects.toBeInstanceOf(SsrfError);
  });
  it("refuses an empty answer and a failed lookup", async () => {
    await expect(assertPublicUrl("http://none.example/", { lookup: async () => [] })).rejects.toBeInstanceOf(SsrfError);
    await expect(
      assertPublicUrl("http://fail.example/", {
        lookup: async () => {
          throw new Error("nx");
        },
      }),
    ).rejects.toBeInstanceOf(SsrfError);
  });
  it("error messages never show the resolved private address", async () => {
    const err = await assertPublicUrl("http://x.example/", { lookup: async () => ["10.9.8.7"] }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SsrfError);
    expect((err as Error).message).not.toContain("10.9.8.7");
  });
});

describe("guardedGet", () => {
  let server: http.Server;
  let port = 0;
  let hits = 0;
  beforeAll(async () => {
    server = http.createServer((req, res) => {
      hits += 1;
      const url = req.url ?? "/";
      if (url === "/to-metadata") return void res.writeHead(302, { location: "http://169.254.169.254/latest/" }).end();
      if (url === "/to-file") return void res.writeHead(302, { location: "file:///etc/passwd" }).end();
      if (url === "/to-mapped") return void res.writeHead(302, { location: "http://[::ffff:7f00:1]:" + port + "/ok" }).end();
      if (url === "/to-private") return void res.writeHead(302, { location: "http://10.1.2.3/" }).end();
      if (url === "/to-userinfo") return void res.writeHead(302, { location: "http://u:p@example.com/" }).end();
      if (url === "/to-garbage") return void res.writeHead(302, { location: "http://[bad" }).end();
      if (url === "/loop") return void res.writeHead(302, { location: "/loop" }).end();
      if (url === "/big") return void res.writeHead(200, { "content-type": "text/plain" }).end("a".repeat(50_000));
      if (url === "/bomb") return void res.writeHead(200, { "content-type": "text/plain", "content-encoding": "gzip" }).end(zlib.gzipSync(Buffer.alloc(20 * 1024 * 1024)));
      if (url === "/binary") return void res.writeHead(200, { "content-type": "application/octet-stream" }).end("x");
      if (url === "/hang") return; // never answers
      if (url === "/drip") {
        res.writeHead(200, { "content-type": "text/plain" });
        const t = setInterval(() => res.write("x"), 20);
        res.on("close", () => clearInterval(t));
        return;
      }
      res.writeHead(200, { "content-type": "text/plain" }).end("ok");
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    port = (server.address() as AddressInfo).port;
  });
  afterAll(() => {
    server.closeAllConnections();
    server.close();
  });

  const base = (): string => "http://127.0.0.1:" + port;

  it("refuses loopback by default and never connects", async () => {
    hits = 0;
    await expect(guardedGet(base() + "/", {})).rejects.toBeInstanceOf(SsrfError);
    expect(hits).toBe(0);
  });

  it("refuses a rebinding name: public at check time, loopback at connect time", async () => {
    hits = 0;
    let calls = 0;
    const lookup = async (): Promise<string[]> => (calls++ === 0 ? [PUBLIC] : ["127.0.0.1"]);
    await expect(guardedGet("http://rebind.example:" + port + "/", { lookup })).rejects.toThrow();
    expect(hits).toBe(0);
  });

  it("refuses a name that answers with both public and private addresses", async () => {
    hits = 0;
    await expect(guardedGet("http://mixed.example:" + port + "/", { lookup: async () => [PUBLIC, "127.0.0.1"] })).rejects.toBeInstanceOf(SsrfError);
    expect(hits).toBe(0);
  });

  for (const p of ["/to-metadata", "/to-file", "/to-mapped", "/to-private", "/to-userinfo"]) {
    it("refuses a redirect (" + p + ")", async () => {
      await expect(guardedGet(base() + p, { allowLoopback: true })).rejects.toBeInstanceOf(SsrfError);
    });
  }

  it("turns an unparseable Location into a redirect error", async () => {
    await expect(guardedGet(base() + "/to-garbage", { allowLoopback: true })).rejects.toMatchObject({ kind: "redirects" });
  });

  it("stops redirect loops", async () => {
    await expect(guardedGet(base() + "/loop", { allowLoopback: true, maxRedirects: 3 })).rejects.toMatchObject({ kind: "redirects" });
  });

  it("cuts the body at maxBytes", async () => {
    const r = await guardedGet(base() + "/big", { allowLoopback: true, maxBytes: 1000 });
    expect(r.truncated).toBe(true);
    expect(r.body.length).toBe(1000);
  });

  it("cuts a decompression bomb at maxBytes after decompression", async () => {
    const r = await guardedGet(base() + "/bomb", { allowLoopback: true, maxBytes: 4096 });
    expect(r.truncated).toBe(true);
    expect(r.body.length).toBe(4096);
  });

  it("refuses non-text content", async () => {
    await expect(guardedGet(base() + "/binary", { allowLoopback: true })).rejects.toMatchObject({ kind: "content-type" });
  });

  it("times out on a server that never answers and on one that never finishes", async () => {
    await expect(guardedGet(base() + "/hang", { allowLoopback: true, timeoutMs: 300 })).rejects.toMatchObject({ kind: "timeout" });
    await expect(guardedGet(base() + "/drip", { allowLoopback: true, timeoutMs: 300 })).rejects.toMatchObject({ kind: "timeout" });
  });

  it("honours an abort signal", async () => {
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 100);
    await expect(guardedGet(base() + "/hang", { allowLoopback: true, signal: ac.signal, timeoutMs: 5000 })).rejects.toMatchObject({ kind: "aborted" });
  });
});

describe("robots.txt", () => {
  it("does not backtrack catastrophically on a hostile pattern", () => {
    const rules = parseRobots("User-agent: *\nDisallow: " + "*a".repeat(40) + "b\n");
    const start = Date.now();
    expect(isAllowed(rules, "/" + "a".repeat(5000))).toBe(true);
    expect(Date.now() - start).toBeLessThan(500);
  });
  it("wildcards, anchors and longest match", () => {
    const rules = parseRobots("User-agent: *\nDisallow: /private\nAllow: /private/open\nDisallow: /*.pdf$\nDisallow: /a*b*c\n");
    expect(isAllowed(rules, "/private/x")).toBe(false);
    expect(isAllowed(rules, "/private/open/x")).toBe(true);
    expect(isAllowed(rules, "/doc.pdf")).toBe(false);
    expect(isAllowed(rules, "/doc.pdf?x=1")).toBe(true);
    expect(isAllowed(rules, "/a1b2c")).toBe(false);
    expect(isAllowed(rules, "/a1c2b")).toBe(true);
    expect(isAllowed(rules, "/public")).toBe(true);
  });
  it("an empty User-agent line does not count as the crawler's own group", () => {
    const rules = parseRobots("User-agent:\nDisallow: /\n\nUser-agent: *\nDisallow: /x\n");
    expect(isAllowed(rules, "/y")).toBe(true);
    expect(isAllowed(rules, "/x")).toBe(false);
  });
});
