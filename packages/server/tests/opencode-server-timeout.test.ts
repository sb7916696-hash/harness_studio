/** D-3: a server that trickles bytes without ever finishing must not hold a request past its limit. */
import http from "node:http";
import { describe, expect, it } from "vitest";
import { json } from "../src/router/opencode-server.js";

describe("OpenCode server requests have a whole-request limit", () => {
  it("fails a never-ending trickle at the limit, not never", async () => {
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      const t = setInterval(() => res.write(" "), 100);
      res.on("close", () => clearInterval(t));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as { port: number }).port;
    const started = Date.now();
    await expect(json("http://127.0.0.1:" + port + "/x", { ms: 700 })).rejects.toThrow(/no complete reply/);
    expect(Date.now() - started).toBeLessThan(3_000);
    server.closeAllConnections();
    server.close();
  });
});
