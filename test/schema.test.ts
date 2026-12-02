import { env } from "cloudflare:test";
import { beforeEach, expect, it } from "vitest";

const asset = {
  id: "550e8400-e29b-41d4-a716-446655440000",
  object_key: "assets/550e8400-e29b-41d4-a716-446655440000.png",
  sha256: "a".repeat(64),
};

beforeEach(async () => {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM migration_urls"),
    env.DB.prepare("DELETE FROM assets"),
  ]);
});

async function insertAsset(a = asset) {
  await env.DB.prepare(
    `INSERT INTO assets (id, object_key, filename, content_type, type, size_bytes, sha256, status, created_at)
     VALUES (?, ?, 'a.png', 'image/png', 'image', 1, ?, 'ready', '2026-12-02T00:00:00Z')`,
  )
    .bind(a.id, a.object_key, a.sha256)
    .run();
}

it("rejects a second asset with the same SHA-256", async () => {
  await insertAsset();
  await expect(
    insertAsset({ ...asset, id: "other", object_key: "assets/other.png" }),
  ).rejects.toThrow(/UNIQUE/);
});

it("removes the old URLs together with their asset", async () => {
  await insertAsset();
  await env.DB.prepare(
    "INSERT INTO migration_urls (old_url, asset_id, original_sha256) VALUES (?, ?, ?)",
  )
    .bind("https://old.example/files/2026/02/0123456789abcdef.png", asset.id, "b".repeat(64))
    .run();
  await env.DB.prepare("DELETE FROM assets WHERE id = ?").bind(asset.id).run();
  const { results } = await env.DB.prepare("SELECT * FROM migration_urls").all();
  expect(results).toHaveLength(0);
});
