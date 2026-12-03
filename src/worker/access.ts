import { createMiddleware } from "hono/factory";
import { createRemoteJWKSet, type JWTPayload, jwtVerify, type JWTVerifyGetKey } from "jose";

// Returns the keys that sign the Access tokens of a team. Tests pass local keys instead.
export type AccessKeys = (teamDomain: string) => JWTVerifyGetKey;

const remoteKeySets = new Map<string, JWTVerifyGetKey>();

export const remoteAccessKeys: AccessKeys = (teamDomain) => {
  let keys = remoteKeySets.get(teamDomain);
  if (!keys) {
    keys = createRemoteJWKSet(new URL(`https://${teamDomain}/cdn-cgi/access/certs`));
    remoteKeySets.set(teamDomain, keys);
  }
  return keys;
};

const teamDomainPattern = /^[a-z0-9-]+\.cloudflareaccess\.com$/;

export type AccessVariables = { accessSubject: string };

// Accepts a request only with a valid Cloudflare Access token for this application. Access
// already guards the host, so this is the second line: it also holds when a custom domain is
// attached before Access is set up. Without a team domain or audience, every request is refused.
export function accessAuth(keys: AccessKeys = remoteAccessKeys) {
  return createMiddleware<{ Bindings: Env; Variables: AccessVariables }>(async (c, next) => {
    const teamDomain = c.env.ACCESS_TEAM_DOMAIN;
    const audience = c.env.ACCESS_AUD;
    if (!teamDomain || !audience || !teamDomainPattern.test(teamDomain)) {
      return c.json({ error: "Cloudflare Access is not configured" }, 503);
    }
    const token = c.req.header("Cf-Access-Jwt-Assertion");
    if (!token) {
      return c.json({ error: "unauthorized" }, 401);
    }
    const payload = await verifyAccessToken(token, teamDomain, audience, keys);
    if (!payload) return c.json({ error: "unauthorized" }, 401);
    // A person has an email; a service token has a common_name (its client id).
    const subject = payload.email ?? payload.common_name ?? payload.sub;
    c.set("accessSubject", String(subject));
    await next();
  });
}

// Verifies a Cloudflare Access token for one application and returns its claims, or null.
export async function verifyAccessToken(
  token: string,
  teamDomain: string,
  audience: string,
  keys: AccessKeys = remoteAccessKeys,
): Promise<JWTPayload | null> {
  if (!teamDomainPattern.test(teamDomain) || !audience) return null;
  try {
    const { payload } = await jwtVerify(token, keys(teamDomain), {
      issuer: `https://${teamDomain}`,
      audience,
      algorithms: ["RS256"],
    });
    return payload;
  } catch {
    return null;
  }
}

const safeMethods = new Set(["GET", "HEAD", "OPTIONS"]);

// Refuses requests that change state when a browser sends them from another origin. curl and
// other clients send no Origin header and are let through; Access has already checked them.
export const sameOrigin = createMiddleware(async (c, next) => {
  if (!safeMethods.has(c.req.method)) {
    const origin = c.req.header("Origin");
    if (origin !== undefined && origin !== new URL(c.req.url).origin) {
      return c.json({ error: "forbidden" }, 403);
    }
    if (c.req.header("Sec-Fetch-Site") === "cross-site") {
      return c.json({ error: "forbidden" }, 403);
    }
  }
  await next();
});
