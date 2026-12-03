// The Worker entry for `npm run dev` only; deployments use index.ts. Cloudflare Access is not
// in front of the local dev server, so this signs a local Access token and adds it to every API
// request, passing the matching key to createApp the way the tests do. Nothing here can be
// switched on in a deployment by a setting. It also serves the local R2 objects, since the
// public domain does not have them.
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import { createApp } from "./app";

export const devObjectsPath = "/api/dev-objects/";

const { publicKey, privateKey } = await generateKeyPair("RS256");
const keys = createLocalJWKSet({ keys: [{ ...(await exportJWK(publicKey)), kid: "dev", alg: "RS256" }] });
const app = createApp({ accessKeys: () => keys, purgeCache: async () => "purged" });

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname.startsWith(devObjectsPath)) {
      const object = await env.BUCKET.get(url.pathname.slice(devObjectsPath.length));
      if (!object) return new Response("not found", { status: 404 });
      return new Response(object.body, { headers: { "Content-Type": object.httpMetadata?.contentType ?? "" } });
    }
    const token = await new SignJWT({ email: "dev@localhost" })
      .setProtectedHeader({ alg: "RS256", kid: "dev" })
      .setIssuer(`https://${env.ACCESS_TEAM_DOMAIN}`)
      .setAudience(env.ACCESS_AUD)
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(privateKey);
    const signed = new Request(request);
    signed.headers.set("Cf-Access-Jwt-Assertion", token);
    return app.fetch(signed, env, ctx);
  },
};
