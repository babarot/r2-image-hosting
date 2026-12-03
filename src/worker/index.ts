import { createApp } from "./app";
import { guardKv, mcpConfigured, mcpProvider, screenTokenRequest } from "./mcp";

const app = createApp();

// Every request reaches the Worker first (run_worker_first), and the host decides what is served
// (docs/adr/001): the MCP host serves only MCP, OAuth and uploads; any other host is the admin
// host, which serves /api and the admin UI, and never the MCP endpoints.
export default {
  async fetch(req, env, ctx) {
    const host = new URL(req.url).hostname;
    if (env.MCP_HOST && host === env.MCP_HOST) {
      if (!mcpConfigured(env)) return new Response("MCP is not configured", { status: 503 });
      const guarded = { ...env, OAUTH_KV: guardKv(env.OAUTH_KV) };
      return (await screenTokenRequest(req, env)) ?? mcpProvider(guarded).fetch(req, guarded, ctx);
    }
    if (new URL(req.url).pathname.startsWith("/api/")) return app.fetch(req, env, ctx);
    return env.ASSETS.fetch(req);
  },
} satisfies ExportedHandler<Env>;
