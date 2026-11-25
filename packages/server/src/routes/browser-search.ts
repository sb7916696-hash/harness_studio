/**
 * Search engine preference for the omnibox (and the model's WebSearch): `GET|PUT /api/browser/search`.
 * The choice lives in the user's settings file under `browserSearch` (written through the settings controller), so it
 * survives restarts; the BrowserController and the harness WebSearch are told about it at start-up and on every change.
 */
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { BrowserSearchStateSchema, OkResponseSchema } from "@harness-studio/shared";
import { configureWebSearch } from "@harness-studio/harness";
import type { ServerContext } from "../context.js";
import { normalizeSearchConfig, SEARCH_ENGINE_IDS } from "../browser/search-engines.js";
import { badRequest, parseBody, sendParsed } from "../errors.js";

const BodySchema = z.object({ preferred: z.string().nullable().optional(), disabled: z.array(z.string()).optional() });

export function registerBrowserSearchRoutes(app: FastifyInstance, ctx: ServerContext): void {
  const apply = (value: unknown): void => {
    const config = normalizeSearchConfig(value);
    ctx.browser.setSearchConfig?.(config);
    configureWebSearch({ preferred: config.preferred ?? undefined, disabled: config.disabled });
  };
  // Start-up: the saved choice takes effect before the first search.
  try {
    apply(ctx.settings.read("user").browserSearch);
  } catch {
    /* unreadable settings are reported elsewhere */
  }

  app.get("/api/browser/search", async (_request, reply) => sendParsed(reply, BrowserSearchStateSchema, ctx.browser.searchState()));

  app.put("/api/browser/search", async (request, reply) => {
    const body = parseBody(BodySchema, request.body);
    for (const id of [...(body.preferred ? [body.preferred] : []), ...(body.disabled ?? [])]) {
      if (!SEARCH_ENGINE_IDS.includes(id)) throw badRequest("Unknown search engine: " + id + ". Known: " + SEARCH_ENGINE_IDS.join(", "));
    }
    const current = normalizeSearchConfig(ctx.settings.read("user").browserSearch);
    const next = {
      preferred: body.preferred === undefined ? current.preferred : body.preferred,
      disabled: body.disabled ?? current.disabled,
    };
    ctx.settings.write("user", { browserSearch: next });
    // deepMerge keeps array/null semantics of the new value; re-read what was stored.
    apply(ctx.settings.read("user").browserSearch);
    return sendParsed(reply, BrowserSearchStateSchema, ctx.browser.searchState());
  });

  app.delete("/api/browser/search/health", async (_request, reply) => {
    ctx.browser.resetSearchHealth();
    return sendParsed(reply, OkResponseSchema, { ok: true });
  });
}
