/**
 * GET /api/openclaw: settings (never the token) and the status view.
 * PUT /api/openclaw: change settings; `token` stores or (null) removes the Gateway's shared secret in the vault.
 * POST /api/openclaw/check: health, model list and a decision probe, on the user's request.
 */
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { ProviderRegistry } from "@harness-studio/providers";
import { ApiError, badRequest, parseBody } from "../errors.js";
import { isHardened } from "../middleware/auth.js";
import { invalidateProviderState } from "../routes/providers.js";
import { OPENCLAW_KEY_ID, isLoopbackHost } from "./config.js";
import { OpenClawError } from "./client.js";
import { OpenClawProviderAdapter } from "./provider.js";
import type { OpenClawService } from "./service.js";

const PutBody = z.object({
  enabled: z.boolean().optional(),
  baseUrl: z.string().min(1).max(300).optional(),
  useBrain: z.boolean().optional(),
  useProvider: z.boolean().optional(),
  timeoutMs: z.number().int().min(250).max(60_000).optional(),
  brainAgentId: z.string().max(64).regex(/^[A-Za-z0-9_-]*$/).optional(),
  allowRemote: z.boolean().optional(),
  providerCost: z.enum(["paid", "free"]).optional(),
  /** A new token, or null to remove the stored one. */
  token: z.string().min(1).max(2000).nullable().optional(),
});

/** Registers the Gateway provider adapter once it is switched on (the registry has no remove; the adapter refuses while off). */
export function syncProviderRegistration(service: OpenClawService, registry: ProviderRegistry): void {
  if (service.providerActive()) registry.register(new OpenClawProviderAdapter(service));
}

/** Set by the owner when starting the server: the API may then point the Gateway at another host. */
export const ALLOW_REMOTE_GATEWAY_ENV = "HARNESS_ALLOW_REMOTE_OPENCLAW";

/**
 * The Gateway token is a full operator credential. On a server that checks a credential, the
 * API can never turn on `allowRemote` or point `baseUrl` at a non-loopback host (that would
 * send the token there): the owner does it out of band, by starting the server with
 * HARNESS_ALLOW_REMOTE_OPENCLAW=1 (security plan F5). The UI has no control for it.
 */
function refuseRemoteGatewayFromApi(
  app: FastifyInstance,
  service: OpenClawService,
  body: { baseUrl?: string | undefined; allowRemote?: boolean | undefined },
): void {
  if (!isHardened(app) || process.env[ALLOW_REMOTE_GATEWAY_ENV] === "1") return;
  const current = service.settings();
  const nextBase = body.baseUrl ?? current.baseUrl;
  let remote = false;
  try {
    remote = !isLoopbackHost(new URL(nextBase).hostname);
  } catch {
    remote = false; // an invalid URL is refused by the service itself
  }
  const touched = body.baseUrl !== undefined || body.allowRemote !== undefined;
  if (body.allowRemote === true || (touched && remote)) {
    throw new ApiError(
      403,
      "auth.owner_action_required",
      "A remote OpenClaw Gateway can't be set through the API. Start Harness-Studio with " + ALLOW_REMOTE_GATEWAY_ENV + "=1 to allow it.",
    );
  }
}

function brainOn(ctx: { openclaw: OpenClawService }): boolean {
  const s = ctx.openclaw.settings();
  return s.enabled && s.useBrain;
}

export function registerOpenClawRoutes(app: FastifyInstance, ctx: { openclaw: OpenClawService; registry: ProviderRegistry }): void {
  const view = async () => ({ settings: ctx.openclaw.settings(), status: await ctx.openclaw.status() });

  app.get("/api/openclaw", async () => view());

  app.put("/api/openclaw", async (request) => {
    const body = parseBody(PutBody, request.body);
    refuseRemoteGatewayFromApi(app, ctx.openclaw, body);
    const { token, ...patch } = body;
    const defined = Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined));
    try {
      ctx.openclaw.update(defined, { warm: false });
    } catch (err) {
      if (err instanceof OpenClawError) throw badRequest(err.message);
      throw err;
    }
    if (token === null) await ctx.openclaw.clearToken();
    else if (token !== undefined) await ctx.openclaw.setToken(token);
    invalidateProviderState(OPENCLAW_KEY_ID);
    syncProviderRegistration(ctx.openclaw, ctx.registry);
    // Now that the token is stored: the warm-up (background, never blocks) can authenticate.
    if (brainOn(ctx)) void ctx.openclaw.warmUp();
    return view();
  });

  app.post("/api/openclaw/check", async () => ({ settings: ctx.openclaw.settings(), status: await ctx.openclaw.check() }));
}
