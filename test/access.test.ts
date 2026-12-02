import { env } from "cloudflare:test";
import { generateKeyPair } from "jose";
import { describe, expect, it } from "vitest";
import { accessToken, app, request, testEnv } from "./helpers";

describe("Access token", () => {
  it("is required", async () => {
    expect((await request("/api/health", {}, null)).status).toBe(401);
  });

  it("must be signed by the team's key", async () => {
    const { privateKey } = await generateKeyPair("RS256");
    const token = await accessToken({ key: privateKey });
    expect((await request("/api/health", {}, token)).status).toBe(401);
  });

  it("must be for this application", async () => {
    const token = await accessToken({ audience: "another-application" });
    expect((await request("/api/health", {}, token)).status).toBe(401);
  });

  it("must come from the team", async () => {
    const token = await accessToken({ issuer: "https://other.cloudflareaccess.com" });
    expect((await request("/api/health", {}, token)).status).toBe(401);
  });

  it("must not be expired", async () => {
    const token = await accessToken({ expiresIn: "-1m" });
    expect((await request("/api/health", {}, token)).status).toBe(401);
  });

  it("is not enough when Access is not configured", async () => {
    const token = await accessToken();
    for (const missing of [{ ACCESS_TEAM_DOMAIN: "" }, { ACCESS_AUD: "" }]) {
      const res = await app.request(
        "https://admin.example/api/health",
        { headers: { "Cf-Access-Jwt-Assertion": token } },
        { ...testEnv, ...missing },
      );
      expect(res.status).toBe(503);
    }
  });

  it("is refused while the template's empty values are deployed", async () => {
    const res = await app.request("https://admin.example/api/health", {}, env);
    expect(res.status).toBe(503);
  });
});

describe("Requests that change state", () => {
  it("are refused from another origin", async () => {
    const res = await request("/api/health", {
      method: "POST",
      headers: { Origin: "https://evil.example" },
    });
    expect(res.status).toBe(403);
  });

  it("are refused when the browser marks them cross-site", async () => {
    const res = await request("/api/health", {
      method: "POST",
      headers: { "Sec-Fetch-Site": "cross-site" },
    });
    expect(res.status).toBe(403);
  });

  it("pass the origin check from the same origin or without an Origin header", async () => {
    const cases: HeadersInit[] = [{ Origin: "https://admin.example" }, {}];
    for (const headers of cases) {
      const res = await request("/api/health", { method: "POST", headers });
      // No POST route exists yet; anything but 403 means the origin check let it through.
      expect(res.status).toBe(404);
    }
  });
});
