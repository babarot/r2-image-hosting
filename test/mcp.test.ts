import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import worker from "../src/worker/index";
import { cimdCopyPrefix, guardKv } from "../src/worker/mcp";
import { redirectAllowed } from "../src/worker/mcp/redirects";
import { issueTicket, ticketLifetimeMs, useTicket } from "../src/worker/mcp/tickets";
import { png } from "./fixtures";
import { testEnv } from "./helpers";

const mcpHost = "mcp.example";
const mcpEnv: Env = {
  ...testEnv,
  MCP_HOST: mcpHost,
  ACCESS_MCP_AUD: "mcp-audience",
};
const ctx = { waitUntil() {}, passThroughOnException() {}, props: {} } as unknown as ExecutionContext;

function call(url: string, init: RequestInit = {}, e: Env = mcpEnv) {
  return worker.fetch(new Request(url, init) as Request<unknown, IncomingRequestCfProperties>, e, ctx);
}

// curl sends Content-Length for a file upload; a Request built from FormData here does not.
async function uploadTo(token: string, bytes = png(), headers: HeadersInit = {}) {
  const form = new FormData();
  form.append("file", new File([bytes], "diagram.png"));
  const encoded = new Request("https://x.example", { method: "POST", body: form });
  const body = await encoded.arrayBuffer();
  const h = new Headers(headers);
  h.set("Content-Type", encoded.headers.get("Content-Type") ?? "");
  h.set("Content-Length", String(body.byteLength));
  return call(`https://${mcpHost}/upload/${token}`, { method: "POST", body, headers: h });
}

beforeEach(async () => {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM upload_tickets"),
    env.DB.prepare("DELETE FROM mcp_clients"),
    env.DB.prepare("DELETE FROM assets"),
  ]);
});

describe("upload tickets", () => {
  it("work once", async () => {
    const token = await issueTicket(env.DB, "owner@example.com");
    expect(await useTicket(env.DB, token)).toBe("owner@example.com");
    expect(await useTicket(env.DB, token)).toBeNull();
  });

  it("let only one of two requests with the same token pass", async () => {
    const token = await issueTicket(env.DB, "owner@example.com");
    const results = await Promise.all([useTicket(env.DB, token), useTicket(env.DB, token)]);
    expect(results.filter(Boolean)).toHaveLength(1);
  });

  it("expire", async () => {
    const now = new Date();
    const token = await issueTicket(env.DB, "owner@example.com", now);
    expect(await useTicket(env.DB, token, new Date(now.getTime() + ticketLifetimeMs + 1))).toBeNull();
  });

  it("store only a hash of the token", async () => {
    const token = await issueTicket(env.DB, "owner@example.com");
    const row = await env.DB.prepare("SELECT id_hash FROM upload_tickets").first<{ id_hash: string }>();
    expect(row?.id_hash).not.toContain(token);
    expect(row?.id_hash).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("POST /upload/:token", () => {
  it("registers the image like the admin API and uses the URL up", async () => {
    const token = await issueTicket(env.DB, "owner@example.com");
    const res = await uploadTo(token);
    expect(res.status).toBe(201);
    const body = await res.json<{ url: string; markdown: string }>();
    expect(body.url).toMatch(/^https:\/\/media\.example\/assets\/.+\.png$/);
    expect(body.markdown).toBe(`![diagram](${body.url})`);
    expect((await uploadTo(token)).status).toBe(404);
  });

  it("uses the URL up even when the upload fails", async () => {
    const token = await issueTicket(env.DB, "owner@example.com");
    expect((await uploadTo(token, new TextEncoder().encode("not an image"))).status).toBe(415);
    expect((await uploadTo(token)).status).toBe(404);
  });

  it("refuses a body declared larger than the limit before reading it", async () => {
    const token = await issueTicket(env.DB, "owner@example.com");
    const res = await call(`https://${mcpHost}/upload/${token}`, {
      method: "POST",
      headers: { "Content-Length": String(20 * 1024 * 1024), "Content-Type": "multipart/form-data; boundary=x" },
      body: "--x--",
    });
    expect(res.status).toBe(413);
  });

  it("refuses requests from web pages without using the URL", async () => {
    const token = await issueTicket(env.DB, "owner@example.com");
    expect((await uploadTo(token, png(), { Origin: "https://evil.example" })).status).toBe(403);
    expect((await uploadTo(token)).status).toBe(201);
  });

  it("requires Content-Length without using the URL", async () => {
    const token = await issueTicket(env.DB, "owner@example.com");
    const res = await call(`https://${mcpHost}/upload/${token}`, { method: "POST", body: new ReadableStream(), duplex: "half" } as RequestInit);
    expect(res.status).toBe(411);
    expect(await useTicket(env.DB, token)).toBe("owner@example.com");
  });

  it("answers 404 for an unknown token", async () => {
    expect((await uploadTo("A".repeat(43))).status).toBe(404);
    expect((await uploadTo("short")).status).toBe(404);
  });
});

describe("guarded KV", () => {
  it("drops deletes of CIMD copies and passes everything else through", async () => {
    const kv = guardKv(env.OAUTH_KV);
    await env.OAUTH_KV.put(`${cimdCopyPrefix}x`, "copy");
    await kv.put("grant:x", "grant");
    await kv.delete(`${cimdCopyPrefix}x`);
    expect(await env.OAUTH_KV.get(`${cimdCopyPrefix}x`)).toBe("copy");
    await kv.delete("grant:x");
    expect(await kv.get("grant:x")).toBeNull();
    await env.OAUTH_KV.delete(`${cimdCopyPrefix}x`);
  });
});

describe("redirect allowlist", () => {
  it("allows loopback addresses and claude.ai's callback", () => {
    expect(redirectAllowed("http://localhost:33418/callback", "")).toBe(true);
    expect(redirectAllowed("http://127.0.0.1:1455/auth/callback", "")).toBe(true);
    expect(redirectAllowed("http://[::1]:8080/cb", "")).toBe(true);
    expect(redirectAllowed("https://claude.ai/api/mcp/auth_callback", "")).toBe(true);
  });

  it("refuses anything else unless the deployer adds it", () => {
    expect(redirectAllowed("https://evil.example/callback", "")).toBe(false);
    expect(redirectAllowed("https://claude.ai/other", "")).toBe(false);
    expect(redirectAllowed("http://localhost.evil.example/cb", "")).toBe(false);
    expect(redirectAllowed("https://app.example/cb", "https://other.example/cb, https://app.example/cb")).toBe(true);
  });
});

describe("hosts", () => {
  it("does not serve the MCP or upload endpoints on the admin host", async () => {
    const token = await issueTicket(env.DB, "owner@example.com");
    const res = await call(`https://admin.example/upload/${token}`, { method: "POST", body: new FormData() }, {
      ...mcpEnv,
      ASSETS: { fetch: async () => new Response("admin ui") } as unknown as Fetcher,
    });
    expect(await res.text()).toBe("admin ui");
    expect(await useTicket(env.DB, token)).toBe("owner@example.com");
  });

  it("does not serve the admin API or UI on the MCP host", async () => {
    expect((await call(`https://${mcpHost}/api/assets`)).status).toBe(404);
    expect((await call(`https://${mcpHost}/`)).status).toBe(404);
  });

  it("asks MCP clients to sign in, and offers no dynamic registration", async () => {
    const res = await call(`https://${mcpHost}/mcp`, { method: "POST" });
    expect(res.status).toBe(401);
    expect(res.headers.get("WWW-Authenticate")).toContain(
      `resource_metadata="https://${mcpHost}/.well-known/oauth-protected-resource/mcp"`,
    );
    const meta = await (await call(`https://${mcpHost}/.well-known/oauth-authorization-server`)).json<
      Record<string, unknown>
    >();
    expect(meta.registration_endpoint).toBeUndefined();
    expect((await call(`https://${mcpHost}/register`, { method: "POST" })).status).toBe(404);
  });

  it("refuses /authorize without an Access token, before touching OAuth state", async () => {
    const res = await call(`https://${mcpHost}/authorize?response_type=code&client_id=https://claude.ai/oauth/mcp-oauth-client-metadata`);
    expect(res.status).toBe(401);
    expect(await env.OAUTH_KV.list()).toMatchObject({ keys: [] });
  });

  it("answers the token endpoint only for authorized clients, without client assertions", async () => {
    const token = (body: Record<string, string>, headers: HeadersInit = {}) =>
      call(`https://${mcpHost}/token`, { method: "POST", body: new URLSearchParams(body), headers });
    const evil = "https://evil.example/client.json";
    expect((await token({ grant_type: "refresh_token", refresh_token: "x", client_id: evil })).status).toBe(401);
    expect((await token({ grant_type: "refresh_token", refresh_token: "x" })).status).toBe(401);
    expect((await token({ grant_type: "refresh_token", refresh_token: "x" }, { Authorization: "Basic eDp5" })).status).toBe(401);

    const known = "https://claude.ai/oauth/mcp-oauth-client-metadata";
    await env.DB.prepare("INSERT INTO mcp_clients (client_id, authorized_at) VALUES (?, ?)").bind(known, "2026-12-03T00:00:00Z").run();
    expect(
      (await token({ grant_type: "refresh_token", refresh_token: "x", client_id: known, client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer", client_assertion: "a.b.c" })).status,
    ).toBe(401);
    expect(await env.OAUTH_KV.list()).toMatchObject({ keys: [] });
  });

  it("answers 503 on the MCP host while MCP is not fully configured", async () => {
    const res = await call(`https://${mcpHost}/mcp`, { method: "POST" }, { ...mcpEnv, ACCESS_MCP_AUD: "" });
    expect(res.status).toBe(503);
  });
});
