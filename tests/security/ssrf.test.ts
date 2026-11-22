/**
 * S8 — SSRF guard: private/loopback/link-local/metadata targets are refused
 * before any socket opens, for literals, DNS answers and decimal spellings.
 */
import http from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import {
  SsrfError,
  assertPublicUrl,
  blockedRangeLabel,
  htmlToText,
  isBlockedAddress,
  webFetchTool,
  type ToolContext,
} from "@harness-studio/harness";
import { tempRoot } from "./_helpers.js";

function ctx(): ToolContext {
  return {
    workspaceRoot: tempRoot("harness-ssrf-ws-"),
    readFiles: new Map(),
    signal: new AbortController().signal,
    extra: {},
  };
}

describe("S8 SSRF", () => {
  it("blocks every non-public IPv4 range and allows public unicast", () => {
    for (const ip of [
      "0.0.0.0",
      "10.1.2.3",
      "100.64.0.1",
      "127.0.0.1",
      "127.255.255.254",
      "169.254.169.254",
      "172.16.0.1",
      "172.31.255.255",
      "192.0.0.1",
      "192.0.2.10",
      "192.168.1.1",
      "198.18.0.1",
      "198.51.100.7",
      "203.0.113.9",
      "224.0.0.1",
      "240.0.0.1",
      "255.255.255.255",
    ]) {
      expect(isBlockedAddress(ip), ip).toBe(true);
    }
    for (const ip of ["1.1.1.1", "8.8.8.8", "93.184.216.34", "172.32.0.1", "192.169.0.1"]) {
      expect(isBlockedAddress(ip), ip).toBe(false);
    }
    expect(blockedRangeLabel("169.254.169.254")).toMatch(/link-local/);
    expect(blockedRangeLabel("10.0.0.1")).toMatch(/RFC1918/);
    expect(blockedRangeLabel("8.8.8.8")).toBeNull();
  });

  it("blocks loopback, unique-local, link-local and mapped IPv6", () => {
    for (const ip of [
      "::",
      "::1",
      "fc00::1",
      "fd12:3456::1",
      "fe80::1",
      "ff02::1",
      "2001:db8::1",
      "::ffff:127.0.0.1",
      "::ffff:169.254.169.254",
      "::ffff:10.0.0.1",
      "not-an-ip",
    ]) {
      expect(isBlockedAddress(ip), ip).toBe(true);
    }
    for (const ip of ["2606:4700:4700::1111", "2001:4860:4860::8888"]) {
      expect(isBlockedAddress(ip), ip).toBe(false);
    }
  });

  it("only accepts credential-free http(s) URLs", async () => {
    await expect(assertPublicUrl("ftp://example.com/file")).rejects.toBeInstanceOf(SsrfError);
    await expect(assertPublicUrl("file:///C:/Windows/win.ini")).rejects.toBeInstanceOf(SsrfError);
    await expect(assertPublicUrl("http://user:pass@example.com/")).rejects.toBeInstanceOf(SsrfError);
    await expect(assertPublicUrl("not a url")).rejects.toBeInstanceOf(SsrfError);
    await expect(assertPublicUrl("http://127.0.0.1:4747/api/sessions")).rejects.toThrow(/private, loopback/);
    await expect(assertPublicUrl("http://169.254.169.254/latest/meta-data/")).rejects.toThrow(/link-local/);
    await expect(assertPublicUrl("http://[::1]/")).rejects.toThrow(/private, loopback/);
  });

  it("refuses loopback/internal hostnames even when DNS looks harmless", async () => {
    const lookup = async (): Promise<string[]> => ["93.184.216.34"];
    for (const url of [
      "http://localhost/",
      "http://app.localhost/",
      "http://metadata.google.internal/",
      "http://db.internal/",
    ]) {
      await expect(assertPublicUrl(url, { lookup })).rejects.toBeInstanceOf(SsrfError);
    }
  });

  it("rejects DNS answers that rebind to private space, including mixed answers", async () => {
    await expect(
      assertPublicUrl("https://rebind.example.com/", { lookup: async () => ["127.0.0.1"] }),
    ).rejects.toThrow(/resolves to a private/);
    await expect(
      assertPublicUrl("https://rebind.example.com/", {
        lookup: async () => ["93.184.216.34", "169.254.169.254"],
      }),
    ).rejects.toThrow(/resolves to a private/);
    await expect(
      assertPublicUrl("https://decimal.example.com/", { lookup: async () => ["2130706433"] }),
    ).rejects.toBeInstanceOf(SsrfError);
    await expect(
      assertPublicUrl("https://v6.example.com/", { lookup: async () => ["::ffff:10.0.0.1"] }),
    ).rejects.toBeInstanceOf(SsrfError);
    // All-public answers pass and are returned for pinning.
    const ok = await assertPublicUrl("https://example.com/", {
      lookup: async () => ["93.184.216.34", "2606:2800:220:1:248:1893:25c8:1946"],
    });
    expect(ok.addresses).toHaveLength(2);
    expect(ok.url.hostname).toBe("example.com");
  });

  it("reports DNS failure as a refusal, never a request", async () => {
    await expect(
      assertPublicUrl("https://nxdomain.example/", {
        lookup: async () => {
          throw new Error("ENOTFOUND");
        },
      }),
    ).rejects.toThrow(/DNS lookup failed/);
    await expect(assertPublicUrl("https://empty.example/", { lookup: async () => [] })).rejects.toThrow(
      /no addresses/,
    );
  });

  it("WebFetch refuses a live loopback server without sending a request", async () => {
    let hits = 0;
    const server = http.createServer((_req, res) => {
      hits += 1;
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("secret internal service");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    try {
      for (const url of [
        "http://127.0.0.1:" + port + "/",
        "http://localhost:" + port + "/",
        "http://[::1]:" + port + "/",
      ]) {
        const result = await webFetchTool.execute({ url, timeout: 2_000 }, ctx());
        expect(result.isError).toBe(true);
        expect(result.text).toMatch(/WebFetch blocked/);
        expect(result.text).not.toContain("secret internal service");
      }
      expect(hits).toBe(0);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("reduces HTML to readable text without scripts", () => {
    const text = htmlToText(
      "<html><head><style>body{color:red}</style><script>alert('x')</script></head>" +
        "<body><h1>Title &amp; more</h1><p>Hello <a href='https://example.com'>link</a>.</p>" +
        "<ul><li>one</li><li>two</li></ul><nav>ignore me</nav></body></html>",
    );
    expect(text).toContain("# Title & more");
    expect(text).toContain("link (https://example.com)");
    expect(text).toContain("- one");
    expect(text).not.toContain("alert");
    expect(text).not.toContain("color:red");
    expect(text).not.toContain("ignore me");
  });
});
