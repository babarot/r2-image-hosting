// Writes wrangler.jsonc for a deployment from wrangler.example.jsonc and environment variables,
// so CI can deploy without the deployment's values in the repository. Refuses to write a config
// that would publish URLs on the template's placeholder domain or leave Access unset.
import { readFileSync, writeFileSync } from "node:fs";
import { parse } from "jsonc-parser";

const required = [
  "WORKER_NAME",
  "ADMIN_HOST",
  "D1_DATABASE_NAME",
  "D1_DATABASE_ID",
  "R2_BUCKET_NAME",
  "APP_NAME",
  "PUBLIC_BASE_URL",
  "ACCESS_TEAM_DOMAIN",
  "ACCESS_AUD",
];

const env = process.env;
const missing = required.filter((name) => !env[name]);
if (missing.length > 0) {
  console.error(`Missing environment variables: ${missing.join(", ")}`);
  process.exit(1);
}

const publicBaseUrl = env.PUBLIC_BASE_URL;
const url = URL.canParse(publicBaseUrl) ? new URL(publicBaseUrl) : undefined;
if (!url || url.protocol !== "https:" || publicBaseUrl.endsWith("/") || url.pathname !== "/") {
  console.error(`PUBLIC_BASE_URL must be an https origin without a trailing slash: ${publicBaseUrl}`);
  process.exit(1);
}
if (url.hostname === "media.example" || url.hostname.endsWith(".example")) {
  console.error(`PUBLIC_BASE_URL is still the template's placeholder: ${publicBaseUrl}`);
  process.exit(1);
}
if (!/^[a-z0-9-]+\.cloudflareaccess\.com$/.test(env.ACCESS_TEAM_DOMAIN)) {
  console.error("ACCESS_TEAM_DOMAIN must be <team>.cloudflareaccess.com");
  process.exit(1);
}

// The admin host gets the Worker as a custom domain, which replaces whatever the host pointed to.
// A mistake here would move the public domain, and every embedded image with it, to the Worker.
const adminHost = env.ADMIN_HOST.toLowerCase();
const publicHost = url.hostname.toLowerCase();
if (!/^[a-z0-9.-]+$/.test(adminHost) || adminHost.endsWith(".example")) {
  console.error("ADMIN_HOST is not a host name of a real domain");
  process.exit(1);
}
if (
  adminHost === publicHost ||
  adminHost.endsWith(`.${publicHost}`) ||
  publicHost.endsWith(`.${adminHost}`)
) {
  console.error("ADMIN_HOST must not be the public domain, inside it, or above it");
  process.exit(1);
}

// MCP is optional (docs/adr/001). Its host gets the Worker as a second custom domain, so the same
// care applies, and it must be neither the admin host nor the public domain.
const mcpHost = (env.MCP_HOST ?? "").toLowerCase();
if (mcpHost) {
  if (!/^[a-z0-9.-]+$/.test(mcpHost) || mcpHost.endsWith(".example")) {
    console.error("MCP_HOST is not a host name of a real domain");
    process.exit(1);
  }
  if (mcpHost === adminHost || mcpHost === publicHost) {
    console.error("MCP_HOST must be neither the admin host nor the public domain");
    process.exit(1);
  }
  if (!env.ACCESS_MCP_AUD) {
    console.error("With MCP_HOST, ACCESS_MCP_AUD must be the AUD of the Access application on its /authorize");
    process.exit(1);
  }
  if (!/^[0-9a-f]{32}$/.test(env.OAUTH_KV_ID ?? "")) {
    console.error("With MCP_HOST, OAUTH_KV_ID must be the id of a KV namespace");
    process.exit(1);
  }
}

// In GitHub Actions the identifying values are secrets, which the logs mask only where the whole
// value appears. wrangler cuts long values short ("e899f41b...") when it lists the bindings, so
// mask their leading parts too. Workflow commands are consumed by the runner, not printed.
if (env.GITHUB_ACTIONS === "true") {
  for (const value of [adminHost, env.D1_DATABASE_ID, env.ACCESS_TEAM_DOMAIN, env.ACCESS_AUD, env.ACCESS_MCP_AUD, env.OAUTH_KV_ID].filter(Boolean)) {
    console.log(`::add-mask::${value}`);
    for (let n = 30; n < value.length; n++) console.log(`::add-mask::${value.slice(0, n)}`);
  }
}

const config = parse(readFileSync("wrangler.example.jsonc", "utf8"));
config.name = env.WORKER_NAME;
config.routes = [{ pattern: adminHost, custom_domain: true }];
if (mcpHost) {
  config.routes.push({ pattern: mcpHost, custom_domain: true });
  config.kv_namespaces[0].id = env.OAUTH_KV_ID;
} else {
  delete config.kv_namespaces;
}
config.d1_databases[0].database_name = env.D1_DATABASE_NAME;
config.d1_databases[0].database_id = env.D1_DATABASE_ID;
config.r2_buckets[0].bucket_name = env.R2_BUCKET_NAME;
config.vars = {
  ...config.vars,
  APP_NAME: env.APP_NAME,
  PUBLIC_BASE_URL: publicBaseUrl,
  ACCESS_TEAM_DOMAIN: env.ACCESS_TEAM_DOMAIN,
  ACCESS_AUD: env.ACCESS_AUD,
  // Optional: with it and the CACHE_PURGE_TOKEN Worker secret, deleting purges the cache
  PUBLIC_ZONE_ID: env.PUBLIC_ZONE_ID ?? "",
  // Optional: the MCP server for AI clients (docs/adr/001)
  MCP_HOST: mcpHost,
  ACCESS_MCP_AUD: mcpHost ? env.ACCESS_MCP_AUD : "",
  MCP_REDIRECT_ALLOWLIST: env.MCP_REDIRECT_ALLOWLIST ?? "",
};

writeFileSync("wrangler.jsonc", `${JSON.stringify(config, null, 2)}\n`);
// The values are not printed: some of them are kept out of public CI logs.
console.log(`Wrote wrangler.jsonc for ${config.name}`);
