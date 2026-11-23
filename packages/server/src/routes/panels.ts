/**
 * Terminal and Browser panel routes. Both sit behind the same Host/Origin guard
 * as the rest of `/api`, so another website cannot reach them; on a non-loopback
 * bind they also require the bearer token.
 */
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import {
  BrowserActionBodySchema,
  BrowserNavigateBodySchema,
  BrowserPromptBodySchema,
  BrowserPromptResponseSchema,
  BrowserSelectBodySchema,
  BrowserSelectionResponseSchema,
  BrowserStatusResponseSchema,
  OkResponseSchema,
  TerminalCreateBodySchema,
  TerminalCreateResponseSchema,
  TerminalInputBodySchema,
  TerminalResizeBodySchema,
} from "@harness-studio/shared";
import type { ServerContext } from "../context.js";
import { buildSelectionPayload, countRedactions, selectionToPrompt } from "../browser/selection-payload.js";
import { badRequest, notFound, parseBody, parseParams, sendParsed } from "../errors.js";

const IdParams = z.object({ id: z.string().min(1) });

export function registerPanelRoutes(app: FastifyInstance, ctx: ServerContext): void {
  // ---- terminal ----

  app.post("/api/terminals", async (request, reply) => {
    const body = parseBody(TerminalCreateBodySchema, request.body);
    try {
      return sendParsed(reply, TerminalCreateResponseSchema, await ctx.terminals.create(body.cols, body.rows), 201);
    } catch (e) {
      throw badRequest((e as Error).message);
    }
  });

  app.get("/api/terminals/:id/events", async (request, reply) => {
    const { id } = parseParams(IdParams, request.params);
    if (!ctx.terminals.has(id)) throw notFound("Unknown terminal: " + id);
    reply.hijack();
    reply.raw.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    const detach = ctx.terminals.attach(id, (event, payload) => {
      if (reply.raw.writableEnded || reply.raw.destroyed) return;
      reply.raw.write("event: " + event + "\ndata: " + JSON.stringify(payload) + "\n\n");
    });
    request.raw.on("close", detach);
  });

  app.post("/api/terminals/:id/input", async (request, reply) => {
    const { id } = parseParams(IdParams, request.params);
    const { data } = parseBody(TerminalInputBodySchema, request.body);
    if (!ctx.terminals.write(id, data)) throw notFound("Unknown terminal: " + id);
    return sendParsed(reply, OkResponseSchema, { ok: true });
  });

  app.post("/api/terminals/:id/resize", async (request, reply) => {
    const { id } = parseParams(IdParams, request.params);
    const { cols, rows } = parseBody(TerminalResizeBodySchema, request.body);
    if (!ctx.terminals.resize(id, cols, rows)) throw notFound("Unknown terminal: " + id);
    return sendParsed(reply, OkResponseSchema, { ok: true });
  });

  app.delete("/api/terminals/:id", async (request, reply) => {
    const { id } = parseParams(IdParams, request.params);
    if (!ctx.terminals.close(id)) throw notFound("Unknown terminal: " + id);
    return sendParsed(reply, OkResponseSchema, { ok: true });
  });

  // ---- browser ----

  app.get("/api/browser", async (_request, reply) => {
    return sendParsed(reply, BrowserStatusResponseSchema, await ctx.browser.status());
  });

  app.post("/api/browser/navigate", async (request, reply) => {
    const { url } = parseBody(BrowserNavigateBodySchema, request.body);
    let opened;
    try {
      opened = await ctx.browser.open(url);
    } catch (e) {
      throw badRequest((e as Error).message.split("\n")[0] ?? "Navigation failed");
    }
    const notice = opened.fellBack
      ? "Could not find a website at " + url.trim() + ", so DuckDuckGo was searched for it instead."
      : opened.kind === "search"
        ? "Searched DuckDuckGo for " + (opened.query ?? url.trim()) + "."
        : undefined;
    return sendParsed(reply, BrowserStatusResponseSchema, {
      ...(await ctx.browser.status()),
      navigation: { kind: opened.kind, ...(opened.query !== undefined ? { query: opened.query } : {}), fellBack: opened.fellBack, ...(notice !== undefined ? { notice } : {}) },
    });
  });

  app.post("/api/browser/action", async (request, reply) => {
    const body = parseBody(BrowserActionBodySchema, request.body);
    try {
      switch (body.action) {
        case "click":
          await ctx.browser.click(body.x, body.y);
          break;
        case "type":
          await ctx.browser.type(body.text);
          break;
        case "press":
          await ctx.browser.press(body.key);
          break;
        case "scroll":
          await ctx.browser.scroll(body.deltaY);
          break;
        case "back":
          await ctx.browser.back();
          break;
        case "forward":
          await ctx.browser.forward();
          break;
        case "reload":
          await ctx.browser.reload();
          break;
      }
    } catch (e) {
      throw badRequest((e as Error).message.split("\n")[0] ?? "Browser action failed");
    }
    return sendParsed(reply, BrowserStatusResponseSchema, await ctx.browser.status());
  });

  app.post("/api/browser/select", async (request, reply) => {
    const { x, y } = parseBody(BrowserSelectBodySchema, request.body);
    let selection;
    try {
      selection = await ctx.browser.select(x, y);
    } catch (e) {
      throw badRequest((e as Error).message.split("\n")[0] ?? "Could not inspect that element");
    }
    if (selection === null) throw badRequest("Nothing is at that point on the page");
    return sendParsed(reply, BrowserSelectionResponseSchema, { selection });
  });

  // The exact text that would be sent, rebuilt from the server's own (already redacted) selection, never from client input.
  app.post("/api/browser/selection/prompt", async (request, reply) => {
    const body = parseBody(BrowserPromptBodySchema, request.body);
    const selection = ctx.browser.currentSelection();
    if (selection === null) throw badRequest("Nothing is selected. Select an element in the browser first.");
    const crop = ctx.browser.currentCrop();
    const payload = buildSelectionPayload(selection, body.instruction);
    const meta = selection.crop;
    const available = meta?.available === true && crop !== null;
    return sendParsed(reply, BrowserPromptResponseSchema, {
      prompt: selectionToPrompt(payload, { imageAttached: body.includeImage === true && available }),
      redactions: countRedactions(payload),
      image: {
        available,
        width: available ? meta.width : 0,
        height: available ? meta.height : 0,
        bytes: crop?.length ?? 0,
        reason: available ? null : (meta?.reason ?? "No element picture was captured."),
      },
      payload,
    });
  });

  app.get("/api/browser/selection/crop", async (_request, reply) => {
    const crop = ctx.browser.currentCrop();
    if (crop === null) return reply.code(204).send();
    return reply.header("Cache-Control", "no-store").type("image/png").send(crop);
  });

  app.delete("/api/browser/selection", async (_request, reply) => {
    await ctx.browser.clearSelection();
    return sendParsed(reply, OkResponseSchema, { ok: true });
  });

  app.get("/api/browser/screenshot", async (_request, reply) => {
    const shot = await ctx.browser.screenshot();
    if (shot === null) return reply.code(204).send();
    return reply.header("Cache-Control", "no-store").type("image/jpeg").send(shot);
  });

  app.delete("/api/browser", async (_request, reply) => {
    await ctx.browser.close();
    return sendParsed(reply, OkResponseSchema, { ok: true });
  });
}
