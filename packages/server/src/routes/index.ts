/**
 * Route registry (spec 14). Every module is a thin transport adapter over
 * `ServerContext`; ordering is irrelevant because Fastify matches exact paths.
 */
import type { FastifyInstance } from "fastify";
import type { ServerContext } from "../context.js";
import { registerCatalogRoutes } from "./catalog.js";
import { registerEventRoutes } from "./events.js";
import { registerExtensionRoutes } from "./extensions.js";
import { registerFeatureRoutes } from "./features.js";
import { registerPanelRoutes } from "./panels.js";
import { registerBrowserSearchRoutes } from "./browser-search.js";
import { registerHealthWorkspaceRoutes } from "./health-workspace.js";
import { registerMcpRoutes } from "./mcp.js";
import { registerProviderRoutes } from "./providers.js";
import { registerRouterRoutes } from "./router.js";
import { registerSetupRoutes } from "../setup.js";
import { registerOutcomeRoutes } from "../outcomes/routes.js";
import { registerAutopilotRoutes } from "../autopilot/routes.js";
import { registerOpenClawRoutes } from "../openclaw/index.js";
import { registerInventoryRoutes } from "./inventory.js";
import { registerPerformanceRoutes } from "../performance/index.js";
import { registerTaskRoutes } from "./tasks.js";
import { registerRlvrRoutes } from "./rlvr.js";
import { registerBenchmarkRoutes } from "../benchmarks/index.js";
import { registerSessionRoutes } from "./sessions.js";
import { registerSettingsRoutes } from "./settings.js";
import { registerVaultRoutes } from "./vault.js";

export function registerRoutes(app: FastifyInstance, ctx: ServerContext): void {
  registerHealthWorkspaceRoutes(app, ctx);
  registerSessionRoutes(app, ctx);
  registerEventRoutes(app, ctx);
  registerProviderRoutes(app, ctx);
  registerVaultRoutes(app, ctx);
  registerMcpRoutes(app, ctx);
  registerCatalogRoutes(app, ctx);
  registerSettingsRoutes(app, ctx);
  registerExtensionRoutes(app, ctx);
  registerPanelRoutes(app, ctx);
  registerBrowserSearchRoutes(app, ctx);
  registerFeatureRoutes(app, ctx);
  registerRouterRoutes(app, ctx);
  registerSetupRoutes(app, ctx.firstStart);
  registerOpenClawRoutes(app, ctx);
  registerOutcomeRoutes(app, ctx);
  registerPerformanceRoutes(app, ctx);
  registerTaskRoutes(app, ctx);
  registerRlvrRoutes(app, ctx);
  registerBenchmarkRoutes(app, ctx);
  // Every model this computer can reach: the pool's list, the router's live state, the Gateway when it is a provider, ready desktop apps.
  const inventory = registerInventoryRoutes(app, { router: ctx.router, openclaw: ctx.openclaw, get desktop() { return ctx.desktop; }, modelRouter: ctx.modelRouter, modelPool: ctx.modelPool });
  registerAutopilotRoutes(app, ctx, inventory);
}
