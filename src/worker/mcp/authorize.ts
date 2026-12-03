// The authorization endpoint of the MCP server (docs/adr/001): the consent page, then sign-in
// through Cloudflare Access for SaaS (OIDC), then the code back to the client. The consent page is
// shown every time, before the user is sent to Access, and is never remembered.
import {
  AuthorizationError,
  CimdFetchError,
  type ConsentDescription,
  type OAuthHelpers,
} from "@cloudflare/workers-oauth-provider";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { redirectAllowed } from "./redirects";

export type McpProps = { email: string };
export const mcpScope = "upload";

const escape = (value: string) => value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function oidc(env: Env) {
  const base = `https://${env.ACCESS_TEAM_DOMAIN}/cdn-cgi/access/sso/oidc/${env.ACCESS_SAAS_CLIENT_ID}`;
  return { issuer: base, authorize: `${base}/authorization`, token: `${base}/token`, jwks: `${base}/jwks` };
}

const jwksCache = new Map<string, ReturnType<typeof createRemoteJWKSet>>();
function jwks(url: string) {
  let set = jwksCache.get(url);
  if (!set) {
    set = createRemoteJWKSet(new URL(url));
    jwksCache.set(url, set);
  }
  return set;
}

async function s256(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return btoa(String.fromCharCode(...new Uint8Array(digest)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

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

function consentPage(appName: string, d: ConsentDescription, handle: string): string {
  const name = escape(d.clientName);
  const publisher = d.clientDomain
    ? `Published by <strong>${escape(d.clientDomain)}</strong>.`
    : "This app registered itself; its name is not verified.";
  return `<h1>Allow ${name} to upload images to ${escape(appName)}?</h1>
<p>${publisher} Access will be sent to <strong>${escape(d.redirectHost)}</strong>.</p>
${d.redirectIsLoopback ? "<p><strong>This sends access to an app on your computer.</strong></p>" : ""}
<p>If you did not just start connecting this app yourself, deny.</p>
<p>It can only upload images. It cannot delete or rename them.</p>
<form method="post"><input type="hidden" name="handle" value="${escape(handle)}">
<button class="ok" name="decision" value="approve">Allow</button> <button name="decision" value="deny">Deny</button></form>`;
}

export async function handleAuthorize(req: Request, env: Env & { OAUTH_PROVIDER: OAuthHelpers }): Promise<Response> {
  const url = new URL(req.url);
  const oauth = env.OAUTH_PROVIDER;
  const callback = `https://${env.MCP_HOST}/callback`;
  try {
    if (url.pathname === "/authorize" && req.method === "GET") {
      const request = await oauth.parseAuthRequest(req);
      if (!redirectAllowed(request.redirectUri, env.MCP_REDIRECT_ALLOWLIST)) {
        return page("Not allowed", "<p>This app's redirect URI is not allowed on this server.</p>", 400);
      }
      const details = await oauth.describeConsent(request);
      const consent = await oauth.beginConsent(request);
      return page(`Authorize ${details.clientName}`, consentPage(env.APP_NAME, details, consent.handle), 200, consent.headers);
    }

    if (url.pathname === "/authorize" && req.method === "POST") {
      const form = await req.formData();
      const handle = String(form.get("handle"));
      if (form.get("decision") !== "approve") {
        const denied = await oauth.denyConsent(req, handle);
        return new Response(null, { status: 302, headers: denied.headers });
      }
      const approved = await oauth.approveConsent(req, handle, { scope: [mcpScope] });
      const verifier = crypto.randomUUID() + crypto.randomUUID();
      const { state, headers } = await oauth.beginUpstream(approved.request, {
        data: { verifier },
        headers: approved.headers,
      });
      const to = new URL(oidc(env).authorize);
      to.search = new URLSearchParams({
        response_type: "code",
        client_id: env.ACCESS_SAAS_CLIENT_ID ?? "",
        redirect_uri: callback,
        scope: "openid email",
        state,
        code_challenge: await s256(verifier),
        code_challenge_method: "S256",
      }).toString();
      headers.set("Location", to.toString());
      return new Response(null, { status: 302, headers });
    }

    if (url.pathname === "/callback" && req.method === "GET") {
      const { request: original, data, headers } = await oauth.finishUpstream<{ verifier: string }>(req);
      const code = url.searchParams.get("code");
      if (!code) throw new AuthorizationError("access_denied", { description: "Sign-in was declined." });
      const o = oidc(env);
      const res = await fetch(o.token, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          redirect_uri: callback,
          client_id: env.ACCESS_SAAS_CLIENT_ID ?? "",
          client_secret: env.ACCESS_SAAS_CLIENT_SECRET ?? "",
          code_verifier: data.verifier,
        }),
      });
      if (!res.ok) return page("Sign-in failed", `<p>Signing in with Access failed (${res.status}).</p>`, 502);
      const { id_token } = (await res.json()) as { id_token?: string };
      if (!id_token) return page("Sign-in failed", "<p>Access returned no ID token.</p>", 502);
      const { payload } = await jwtVerify(id_token, jwks(o.jwks), {
        issuer: o.issuer,
        audience: env.ACCESS_SAAS_CLIENT_ID,
      });
      const email = typeof payload.email === "string" ? payload.email : "";
      if (!email) return page("Sign-in failed", "<p>The Access token has no email address.</p>", 502);
      const { redirectTo } = await oauth.completeAuthorization({
        request: original,
        userId: email,
        metadata: {},
        scope: [mcpScope],
        props: { email } satisfies McpProps,
      });
      headers.set("Location", redirectTo);
      return new Response(null, { status: 302, headers });
    }

    return new Response("not found", { status: 404 });
  } catch (error) {
    if (error instanceof AuthorizationError && error.redirectTo) return Response.redirect(error.redirectTo, 302);
    if (error instanceof AuthorizationError || error instanceof CimdFetchError) {
      const message = error instanceof AuthorizationError ? error.description : "This app could not be verified.";
      return page("Authorization failed", `<p>${escape(message ?? "Authorization failed.")}</p>`, 400);
    }
    throw error;
  }
}
