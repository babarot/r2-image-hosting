// The authorization endpoint of the MCP server (docs/adr/001). A Cloudflare Access self-hosted
// application guards this path, so only people its policy allows reach it, and nothing here
// writes to KV before Access has let the request through. The Worker checks the Access token
// again, then shows its consent page every time; consent is never remembered.
import {
  AuthorizationError,
  CimdFetchError,
  type ConsentDescription,
  type OAuthHelpers,
} from "@cloudflare/workers-oauth-provider";
import { type AccessKeys, remoteAccessKeys, verifyAccessToken } from "../access";
import { redirectAllowed } from "./redirects";

export type McpProps = { email: string };
export const mcpScope = "upload";

const escape = (value: string) => value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function page(title: string, body: string, status = 200, headers = new Headers()): Response {
  headers.set("Content-Type", "text/html; charset=utf-8");
  return new Response(
    `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${escape(title)}</title>
<style>body{font:15px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;max-width:520px;margin:48px auto;padding:0 16px;color:#111}
button{font:inherit;padding:6px 16px;border-radius:999px;border:1px solid #888;background:none;cursor:pointer}
button.ok{background:#111;color:#fff;border-color:#111}@media(prefers-color-scheme:dark){body{background:#0a0a0a;color:#ededed}button{color:#ededed}button.ok{background:#ededed;color:#0a0a0a;border-color:#ededed}}</style>
${body}`,
    { status, headers },
  );
}

function consentPage(appName: string, email: string, d: ConsentDescription, handle: string): string {
  const name = escape(d.clientName);
  const publisher = d.clientDomain
    ? `Published by <strong>${escape(d.clientDomain)}</strong>.`
    : "This app registered itself; its name is not verified.";
  return `<h1>Allow ${name} to upload images to ${escape(appName)}?</h1>
<p>${publisher} Access will be sent to <strong>${escape(d.redirectHost)}</strong>.</p>
${d.redirectIsLoopback ? "<p><strong>This sends access to an app on your computer.</strong></p>" : ""}
<p>If you did not just start connecting this app yourself, deny.</p>
<p>It can only upload images, as ${escape(email)}. It cannot delete or rename them.</p>
<form method="post"><input type="hidden" name="handle" value="${escape(handle)}">
<button class="ok" name="decision" value="approve">Allow</button> <button name="decision" value="deny">Deny</button></form>`;
}

// The email of the person Access let through, or null. Service tokens have no email and cannot
// authorize an MCP client.
async function signedInEmail(req: Request, env: Env, keys: AccessKeys): Promise<string | null> {
  const token = req.headers.get("Cf-Access-Jwt-Assertion");
  if (!token || !env.ACCESS_MCP_AUD) return null;
  const payload = await verifyAccessToken(token, env.ACCESS_TEAM_DOMAIN, env.ACCESS_MCP_AUD, keys);
  return typeof payload?.email === "string" && payload.email ? payload.email : null;
}

export async function handleAuthorize(
  req: Request,
  env: Env & { OAUTH_PROVIDER: OAuthHelpers },
  keys: AccessKeys = remoteAccessKeys,
): Promise<Response> {
  const email = await signedInEmail(req, env, keys);
  if (!email) return page("Not signed in", "<p>Sign in with Cloudflare Access first.</p>", 401);
  const oauth = env.OAUTH_PROVIDER;
  try {
    if (req.method === "GET") {
      const request = await oauth.parseAuthRequest(req);
      if (!redirectAllowed(request.redirectUri, env.MCP_REDIRECT_ALLOWLIST)) {
        return page("Not allowed", "<p>This app's redirect URI is not allowed on this server.</p>", 400);
      }
      const details = await oauth.describeConsent(request);
      const consent = await oauth.beginConsent(request);
      return page(
        `Authorize ${details.clientName}`,
        consentPage(env.APP_NAME, email, details, consent.handle),
        200,
        consent.headers,
      );
    }

    if (req.method === "POST") {
      const form = await req.formData();
      const handle = String(form.get("handle"));
      if (form.get("decision") !== "approve") {
        const denied = await oauth.denyConsent(req, handle);
        return new Response(null, { status: 302, headers: denied.headers });
      }
      const approved = await oauth.approveConsent(req, handle, { scope: [mcpScope] });
      await env.DB.prepare("INSERT OR REPLACE INTO mcp_clients (client_id, authorized_at) VALUES (?, ?)")
        .bind(approved.request.clientId, new Date().toISOString())
        .run();
      const { redirectTo } = await oauth.completeAuthorization({
        request: approved.request,
        userId: email,
        metadata: {},
        scope: [mcpScope],
        props: { email } satisfies McpProps,
      });
      approved.headers.set("Location", redirectTo);
      return new Response(null, { status: 302, headers: approved.headers });
    }

    return new Response("method not allowed", { status: 405 });
  } catch (error) {
    if (error instanceof AuthorizationError && error.redirectTo) return Response.redirect(error.redirectTo, 302);
    if (error instanceof AuthorizationError || error instanceof CimdFetchError) {
      const message = error instanceof AuthorizationError ? error.description : "This app could not be verified.";
      return page("Authorization failed", `<p>${escape(message ?? "Authorization failed.")}</p>`, 400);
    }
    throw error;
  }
}
