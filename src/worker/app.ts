import { Hono } from "hono";
import { type AccessKeys, accessAuth, type AccessVariables, sameOrigin } from "./access";
import { assets } from "./assets";

export type AppOptions = { accessKeys?: AccessKeys };

export function createApp(options: AppOptions = {}) {
  const app = new Hono<{ Bindings: Env; Variables: AccessVariables }>().basePath("/api");

  app.use("*", accessAuth(options.accessKeys));
  app.use("*", sameOrigin);

  app.get("/health", (c) => c.json({ ok: true }));
  app.route("/assets", assets);

  return app;
}
