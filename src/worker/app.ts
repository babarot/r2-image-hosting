import { Hono } from "hono";
import { type AccessKeys, accessAuth, type AccessVariables, sameOrigin } from "./access";
import { createAssetsRoutes } from "./assets";
import type { PurgeCache } from "./purge";

export type AppOptions = { accessKeys?: AccessKeys; purgeCache?: PurgeCache };

export function createApp(options: AppOptions = {}) {
  const app = new Hono<{ Bindings: Env; Variables: AccessVariables }>().basePath("/api");

  app.use("*", accessAuth(options.accessKeys));
  app.use("*", sameOrigin);

  app.get("/health", (c) => c.json({ ok: true }));
  // What the admin UI needs to know about this deployment
  app.get("/config", (c) => c.json({ appName: c.env.APP_NAME, publicBaseUrl: c.env.PUBLIC_BASE_URL }));
  app.route("/assets", createAssetsRoutes({ purgeCache: options.purgeCache }));

  return app;
}
