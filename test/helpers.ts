import { env } from "cloudflare:test";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import { createApp } from "../src/worker/app";

export const teamDomain = "test.cloudflareaccess.com";
export const audience = "test-audience";

const { publicKey, privateKey } = await generateKeyPair("RS256");
const jwk = { ...(await exportJWK(publicKey)), kid: "test-key", alg: "RS256" };
export const testAccessKeys = () => createLocalJWKSet({ keys: [jwk] });
const keys = testAccessKeys();

export const testEnv: Env = { ...env, ACCESS_TEAM_DOMAIN: teamDomain, ACCESS_AUD: audience };

export const app = createApp({ accessKeys: () => keys });

type TokenOptions = { issuer?: string; audience?: string; expiresIn?: string; key?: CryptoKey };

export async function accessToken(options: TokenOptions = {}) {
  return new SignJWT({ email: "owner@example.com" })
    .setProtectedHeader({ alg: "RS256", kid: "test-key" })
    .setIssuer(options.issuer ?? `https://${teamDomain}`)
    .setAudience(options.audience ?? audience)
    .setIssuedAt()
    .setExpirationTime(options.expiresIn ?? "5m")
    .sign(options.key ?? privateKey);
}

export async function request(path: string, init: RequestInit = {}, token?: string | null) {
  const headers = new Headers(init.headers);
  const jwt = token === undefined ? await accessToken() : token;
  if (jwt !== null) headers.set("Cf-Access-Jwt-Assertion", jwt);
  return app.request(`https://admin.example${path}`, { ...init, headers }, testEnv);
}
