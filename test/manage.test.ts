import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/worker/app";
import type { PurgeCache } from "../src/worker/purge";
import { png } from "./fixtures";
import { accessToken, request, testAccessKeys, testEnv } from "./helpers";

type Asset = { id: string; filename: string; url: string; markdown: string; createdAt: string };

beforeEach(async () => {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM migration_urls"),
    env.DB.prepare("DELETE FROM assets"),
  ]);
});

// Distinct images: a PNG with a text chunk that differs per call
async function upload(name: string, n = Math.random()): Promise<Asset> {
  const form = new FormData();
  form.append("file", new File([png(["tEXt", `Comment\0${n}`])], name));
  const res = await request("/api/assets", { method: "POST", body: form });
  expect(res.status).toBe(201);
  return res.json<Asset>();
}

describe("GET /api/assets", () => {
  it("lists the newest first, a page at a time", async () => {
    const uploaded: Asset[] = [];
    for (let i = 0; i < 5; i++) uploaded.push(await upload(`image-${i}.png`));
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const res = await request(`/api/assets?limit=2${cursor ? `&cursor=${cursor}` : ""}`);
      expect(res.status).toBe(200);
      const body = await res.json<{ assets: Asset[]; nextCursor: string | null }>();
      expect(body.assets.length).toBeLessThanOrEqual(2);
      seen.push(...body.assets.map((a) => a.id));
      cursor = body.nextCursor;
    } while (cursor);
    const expected = [...uploaded].sort((a, b) =>
      a.createdAt === b.createdAt ? b.id.localeCompare(a.id) : b.createdAt.localeCompare(a.createdAt),
    );
    expect(seen).toEqual(expected.map((a) => a.id));
  });

  it("finds assets by a part of the file name, with LIKE wildcards taken literally", async () => {
    await upload("architecture.png");
    await upload("screenshot.png");
    await upload("100%_done.png");
    const names = async (q: string) =>
      (await (await request(`/api/assets?q=${encodeURIComponent(q)}`)).json<{ assets: Asset[] }>()).assets.map(
        (a) => a.filename,
      );
    expect(await names("arch")).toEqual(["architecture.png"]);
    expect(await names("%")).toEqual(["100%_done.png"]);
    expect(await names("_")).toEqual(["100%_done.png"]);
  });

  it("leaves out assets being deleted", async () => {
    const a = await upload("a.png");
    await env.DB.prepare("UPDATE assets SET status = 'deleting' WHERE id = ?").bind(a.id).run();
    const body = await (await request("/api/assets")).json<{ assets: Asset[] }>();
    expect(body.assets).toEqual([]);
  });

  it("refuses an unknown status", async () => {
    expect((await request("/api/assets?status=gone")).status).toBe(400);
  });

  it("refuses a broken cursor", async () => {
    expect((await request("/api/assets?cursor=not-a-cursor")).status).toBe(400);
  });
});

describe("GET /api/assets/:id", () => {
  it("returns an asset and 404 for an unknown id", async () => {
    const a = await upload("a.png");
    const res = await request(`/api/assets/${a.id}`);
    expect(res.status).toBe(200);
    expect((await res.json<Asset>()).url).toBe(a.url);
    expect((await request("/api/assets/unknown")).status).toBe(404);
  });
});

describe("PATCH /api/assets/:id", () => {
  it("changes the display name but not the URL", async () => {
    const a = await upload("old.png");
    const res = await request(`/api/assets/${a.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ filename: "new name.png" }),
    });
    expect(res.status).toBe(200);
    const body = await res.json<Asset>();
    expect(body.filename).toBe("new name.png");
    expect(body.url).toBe(a.url);
    expect(body.markdown).toBe(`![new name](${a.url})`);
  });

  it("refuses a missing name and an unknown id", async () => {
    const a = await upload("a.png");
    const patch = (id: string, body: unknown) =>
      request(`/api/assets/${id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
    expect((await patch(a.id, {})).status).toBe(400);
    expect((await patch(a.id, { filename: "  " })).status).toBe(400);
    expect((await patch("unknown", { filename: "x.png" })).status).toBe(404);
  });
});

describe("DELETE /api/assets/:id", () => {
  it("removes the object, purges the cache, then the row", async () => {
    const a = await upload("a.png");
    const purged: string[] = [];
    const res = await deleteWith(a.id, async (_env, url) => {
      purged.push(url);
      return "purged";
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ finished: true, cache: "purged", url: a.url });
    expect(purged).toEqual([a.url]);
    expect(await env.BUCKET.head(new URL(a.url).pathname.slice(1))).toBeNull();
    expect(await env.DB.prepare("SELECT 1 FROM assets WHERE id = ?").bind(a.id).first()).toBeNull();
  });

  it("removes the object but keeps the row until the purge is set up", async () => {
    const a = await upload("a.png");
    const res = await request(`/api/assets/${a.id}`, { method: "DELETE" });
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ finished: false, cache: "not configured", url: a.url });
    expect(await env.BUCKET.head(new URL(a.url).pathname.slice(1))).toBeNull();
    const stopped = await (await request("/api/assets?status=deleting")).json<{ assets: Asset[] }>();
    expect(stopped.assets.map((s) => s.id)).toEqual([a.id]);
    // Once the purge works, deleting again purges the URL and finishes.
    const retry = await deleteWith(a.id, async () => "purged");
    expect(retry.status).toBe(200);
    expect(await env.DB.prepare("SELECT 1 FROM assets WHERE id = ?").bind(a.id).first()).toBeNull();
  });

  it("keeps the row as deleting when the purge fails, and finishes on a retry", async () => {
    const a = await upload("a.png");
    const failing = await deleteWith(a.id, async () => {
      throw new Error("API down");
    });
    expect(failing.status).toBe(502);
    const row = await env.DB.prepare("SELECT status FROM assets WHERE id = ?")
      .bind(a.id)
      .first<{ status: string }>();
    expect(row?.status).toBe("deleting");
    // The stopped deletion can be found to retry it
    const stopped = await (await request("/api/assets?status=deleting")).json<{ assets: Asset[] }>();
    expect(stopped.assets.map((s) => s.id)).toEqual([a.id]);
    const retry = await deleteWith(a.id, async () => "purged");
    expect(retry.status).toBe(200);
  });

  it("answers 404 for an unknown id", async () => {
    expect((await request("/api/assets/unknown", { method: "DELETE" })).status).toBe(404);
  });
});

async function deleteWith(id: string, purgeCache: PurgeCache) {
  const app = createApp({ accessKeys: testAccessKeys, purgeCache });
  return app.request(
    `https://admin.example/api/assets/${id}`,
    { method: "DELETE", headers: { "Cf-Access-Jwt-Assertion": await accessToken() } },
    testEnv,
  );
}
