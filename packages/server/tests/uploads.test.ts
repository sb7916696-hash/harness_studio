/**
 * Composer uploads: raw bytes land inside the session workspace, names stay a
 * single safe segment, collisions get their own file, limits are enforced, and
 * deleting a session removes its upload folder. The last case proves an
 * uploaded path reaches the model as attachment context.
 */
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  MAX_UPLOAD_BYTES,
  sanitizeUploadName,
  sessionUploadDir,
} from "../src/uploads.js";
import { createMockSession, makeTestApp, textScript, waitFor, type TestApp } from "./helpers.js";

const apps: TestApp[] = [];
function track(app: TestApp): TestApp {
  apps.push(app);
  return app;
}
afterEach(async () => {
  for (const app of apps.splice(0)) await app.app.close();
});

function upload(
  app: TestApp,
  id: string,
  name: string,
  payload: Buffer | string,
  type?: "file" | "image",
) {
  const query = new URLSearchParams({ name });
  if (type !== undefined) query.set("type", type);
  return app.app.inject({
    method: "POST",
    url: `/api/sessions/${id}/uploads?${query.toString()}`,
    headers: { "content-type": "application/octet-stream" },
    payload: Buffer.isBuffer(payload) ? payload : Buffer.from(payload, "utf-8"),
  });
}

describe("session uploads", () => {
  it("copies a file into the workspace and returns a tool-readable path", async () => {
    const test = track(makeTestApp());
    const id = await createMockSession(test);

    const response = await upload(test, id, "notes.txt", "hello upload\n");
    expect(response.statusCode).toBe(201);
    const body = response.json() as { name: string; path: string; size: number; type: string };
    expect(body.name).toBe("notes.txt");
    expect(body.path).toBe(`.harness/uploads/${id}/notes.txt`);
    expect(body.path).not.toContain("\\");
    expect(body.size).toBe(13);
    expect(body.type).toBe("file");
    expect(fs.readFileSync(path.join(test.workspace, body.path), "utf-8")).toBe("hello upload\n");
  });

  it("marks image extensions as images and honours an explicit hint", async () => {
    const test = track(makeTestApp());
    const id = await createMockSession(test);

    const png = await upload(test, id, "pixel.png", Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    expect(png.statusCode).toBe(201);
    expect((png.json() as { type: string }).type).toBe("image");

    const hinted = await upload(test, id, "blob", "x", "image");
    expect(hinted.statusCode).toBe(201);
    expect((hinted.json() as { type: string }).type).toBe("image");
  });

  it("strips traversal and keeps duplicate names as separate files", async () => {
    const test = track(makeTestApp());
    const id = await createMockSession(test);

    const first = await upload(test, id, "../evil.txt", "one");
    const second = await upload(test, id, "..\\..\\evil.txt", "two");
    expect(first.statusCode).toBe(201);
    expect(second.statusCode).toBe(201);
    const a = first.json() as { name: string; path: string };
    const b = second.json() as { name: string; path: string };
    expect(a.name).toBe("evil.txt");
    expect(b.name).toBe("evil (1).txt");
    expect(a.path).not.toBe(b.path);
    expect(a.path.startsWith(`.harness/uploads/${id}/`)).toBe(true);
    expect(b.path.startsWith(`.harness/uploads/${id}/`)).toBe(true);
    expect(fs.readFileSync(path.join(test.workspace, a.path), "utf-8")).toBe("one");
    expect(fs.readFileSync(path.join(test.workspace, b.path), "utf-8")).toBe("two");
    // Nothing was written beside the workspace or above the upload folder.
    expect(fs.existsSync(path.join(test.workspace, "evil.txt"))).toBe(false);
    expect(fs.existsSync(path.join(test.workspace, "..", "evil.txt"))).toBe(false);
  });

  it("sanitises reserved and control characters without leaving the folder", () => {
    expect(sanitizeUploadName("CON.txt")).toBe("_CON.txt");
    expect(sanitizeUploadName("a\u0000b.txt")).toBe("a_b.txt");
    expect(sanitizeUploadName("....")).toBe("file");
    expect(sanitizeUploadName("report.pdf ")).toBe("report.pdf");
    expect(sanitizeUploadName("../../etc/passwd")).toBe("passwd");
  });

  it("rejects empty, unnamed and oversized uploads, and unknown sessions", async () => {
    const test = track(makeTestApp());
    const id = await createMockSession(test);

    const unnamed = await test.app.inject({
      method: "POST",
      url: `/api/sessions/${id}/uploads`,
      headers: { "content-type": "application/octet-stream" },
      payload: Buffer.from("x"),
    });
    expect(unnamed.statusCode).toBe(400);

    const empty = await upload(test, id, "empty.txt", Buffer.alloc(0));
    expect(empty.statusCode).toBe(400);

    const oversized = await upload(test, id, "big.bin", Buffer.alloc(MAX_UPLOAD_BYTES + 1));
    expect(oversized.statusCode).toBe(413);

    const missing = await upload(test, "ses_doesnotexist", "x.txt", "x");
    expect(missing.statusCode).toBe(404);
  });

  it("deletes one upload, and deletes the whole folder with its session", async () => {
    const test = track(makeTestApp());
    const id = await createMockSession(test);

    const uploaded = await upload(test, id, "keep.txt", "keep");
    const stored = uploaded.json() as { name: string; path: string };
    const removed = await test.app.inject({
      method: "DELETE",
      url: `/api/sessions/${id}/uploads/${encodeURIComponent(stored.name)}`,
    });
    expect(removed.statusCode).toBe(200);
    expect((removed.json() as { ok: boolean }).ok).toBe(true);
    expect(fs.existsSync(path.join(test.workspace, stored.path))).toBe(false);

    await upload(test, id, "again.txt", "again");
    const dir = sessionUploadDir(test.workspace, id);
    expect(fs.existsSync(dir)).toBe(true);
    const deleted = await test.app.inject({ method: "DELETE", url: `/api/sessions/${id}` });
    expect(deleted.statusCode).toBe(200);
    expect(fs.existsSync(dir)).toBe(false);
  });

  it("passes the uploaded path to the model as attachment context", async () => {
    const test = track(makeTestApp());
    const provider = test.registerProvider(textScript("noted"));
    const id = await createMockSession(test);

    const uploaded = await upload(test, id, "context.txt", "attached body");
    const stored = uploaded.json() as { path: string };
    const sent = await test.app.inject({
      method: "POST",
      url: `/api/sessions/${id}/messages`,
      payload: {
        content: "Summarise the attachment.",
        attachments: [{ type: "file", path: stored.path }],
      },
    });
    expect(sent.statusCode).toBe(202);
    await waitFor(() => provider.requests.length, (count) => count > 0);
    const request = JSON.stringify(provider.requests[0]?.messages ?? []);
    expect(request).toContain("Attached context");
    expect(request).toContain(stored.path);
    expect(request).toContain("Summarise the attachment.");
  });
});
