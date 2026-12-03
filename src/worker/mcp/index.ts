// The MCP host (docs/adr/001): the MCP endpoint, the OAuth endpoints and the upload endpoint, and
// nothing else. The provider is built once per isolate, since its settings come from env.
import { OAuthProvider } from "@cloudflare/workers-oauth-provider";
import { handleAuthorize, type McpProps, mcpScope } from "./authorize";
import { handleMcp, type McpAuth } from "./server";
import { handleUpload } from "./upload";

// Access tokens are short so that removing someone from the Access policy takes effect soon for
// new requests; refresh tokens keep a connection working without signing in every hour.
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
        if (path === "/authorize" || path === "/callback") {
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

// Whether MCP is set up. Without every setting the MCP host is not served at all.
export function mcpConfigured(env: Env): env is McpEnv {
  return Boolean(
    env.MCP_HOST &&
      (env as Partial<McpEnv>).OAUTH_KV &&
      env.ACCESS_TEAM_DOMAIN &&
      env.ACCESS_SAAS_CLIENT_ID &&
      env.ACCESS_SAAS_CLIENT_SECRET,
  );
}
