// The MCP host (docs/adr/001): the MCP endpoint, the OAuth endpoints and the upload endpoint, and
// nothing else. The provider is built once per isolate, since its settings come from env.
import { OAuthProvider } from "@cloudflare/workers-oauth-provider";
import { handleAuthorize, type McpProps, mcpScope } from "./authorize";
import { handleMcp, type McpAuth } from "./server";
import { handleUpload } from "./upload";

// Access tokens are short, so a deleted grant stops working within the hour; refresh tokens keep a
// connection working without signing in every hour. Removing someone from the Access policy stops
// only new sign-ins: their refresh tokens keep working until their grants are deleted (README).
const accessTokenTtl = 60 * 60;
const refreshTokenTtl = 30 * 24 * 60 * 60;

type McpEnv = Env & { OAUTH_KV: KVNamespace };

let provider: OAuthProvider<McpEnv> | undefined;

export function mcpProvider(env: McpEnv): OAuthProvider<McpEnv> {
  provider ??= new OAuthProvider<McpEnv>({
    apiRoute: "/mcp",
    apiHandler: {
      fetch: (req: Request, env: McpEnv, ctx: ExecutionContext & { props: McpProps; auth: McpAuth }) =>
        handleMcp(req, env, ctx.props, ctx.auth),
    } as never,
    defaultHandler: {
      fetch: (req: Request, env: McpEnv) => {
        const path = new URL(req.url).pathname;
        const upload = path.match(/^\/upload\/([^/]+)$/);
        if (upload) return handleUpload(req, env, upload[1]);
        if (path === "/authorize") {
          return handleAuthorize(req, env as McpEnv & { OAUTH_PROVIDER: NonNullable<Env["OAUTH_PROVIDER"]> });
        }
        return new Response("not found", { status: 404 });
      },
    } as never,
    authorizeEndpoint: "/authorize",
    tokenEndpoint: "/token",
    // No clientRegistrationEndpoint: clients register only through CIMD (docs/adr/001).
    clientIdMetadataDocumentEnabled: true,
    // No last-good copy in KV: it is written on every fresh fetch, and anyone can make the server
    // fetch a document of their own, so it would be an unauthenticated KV write (docs/adr/001).
    clientIdMetadataDocumentFallback: false,
    scopesSupported: [mcpScope],
    requiredScopes: [mcpScope],
    resourceMetadata: {
      resource: `https://${env.MCP_HOST}/mcp`,
      authorization_servers: [`https://${env.MCP_HOST}`],
      resource_name: env.APP_NAME,
    },
    accessTokenTTL: accessTokenTtl,
    refreshTokenTTL: refreshTokenTtl,
  });
  return provider;
}

const invalidClient = () =>
  new Response(JSON.stringify({ error: "invalid_client" }), {
    status: 401,
    headers: { "Content-Type": "application/json" },
  });

// The token endpoint is open to anyone, so it is checked before the provider sees it: the provider
// writes to KV for a client assertion it can verify (its replay marker) and deletes from KV when a
// metadata document answers 410, both before it looks at the code or refresh token. Clients
// register only through CIMD and authenticate with "none", so a client assertion or HTTP Basic
// is refused, and only clients a signed-in person has authorized are passed on (docs/adr/001).
export async function screenTokenRequest(req: Request, env: Env): Promise<Response | null> {
  if (new URL(req.url).pathname !== "/token" || req.method !== "POST") return null;
  if (req.headers.get("Authorization")) return invalidClient();
  let form: FormData;
  try {
    form = await req.clone().formData();
  } catch {
    return invalidClient();
  }
  if (form.has("client_assertion") || form.has("client_assertion_type")) return invalidClient();
  const clientId = form.get("client_id");
  if (typeof clientId !== "string" || !clientId) return invalidClient();
  const known = await env.DB.prepare("SELECT 1 FROM mcp_clients WHERE client_id = ?").bind(clientId).first();
  return known ? null : invalidClient();
}

// The provider deletes its copy of a client metadata document whenever the document answers 410,
// before it checks the code or refresh token, so a request naming an authorized client whose
// document was withdrawn would delete from KV without authentication. No copy is kept
// (clientIdMetadataDocumentFallback: false), so those deletes are dropped (docs/adr/001). The
// prefix is the library's (CIMD_LAST_GOOD_KEY_PREFIX in 1.4.0, pinned in package.json); check it
// again when upgrading the library.
export const cimdCopyPrefix = "cimd:";

export function guardKv(kv: KVNamespace): KVNamespace {
  return new Proxy(kv, {
    get(target, prop) {
      if (prop === "delete") {
        return (key: string) => (key.startsWith(cimdCopyPrefix) ? Promise.resolve() : target.delete(key));
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

// Whether MCP is set up. Without every setting the MCP host is not served at all.
export function mcpConfigured(env: Env): env is McpEnv {
  return Boolean(env.MCP_HOST && (env as Partial<McpEnv>).OAUTH_KV && env.ACCESS_TEAM_DOMAIN && env.ACCESS_MCP_AUD);
}
