// Secrets set with `wrangler secret put`; they are not in wrangler.jsonc, so `wrangler types`
// does not know them. Both Env interfaces it generates get them.
interface WorkerSecrets {
  // An API token that may purge the cache of the public domain's zone. Optional: without it,
  // deleting an image does not purge the cache.
  CACHE_PURGE_TOKEN?: string;
  // The client id and secret of the Access for SaaS (OIDC) application MCP sign-in goes through.
  // Needed only with MCP_HOST.
  ACCESS_SAAS_CLIENT_ID?: string;
  ACCESS_SAAS_CLIENT_SECRET?: string;
  // Set by @cloudflare/workers-oauth-provider on requests it passes to the MCP handlers.
  OAUTH_PROVIDER?: import("@cloudflare/workers-oauth-provider").OAuthHelpers;
}

interface Env extends WorkerSecrets {}

declare namespace Cloudflare {
  interface Env extends WorkerSecrets {}
}
