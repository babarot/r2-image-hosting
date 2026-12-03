import { Hono } from "hono";
import type { AccessVariables } from "./access";
import { detectFormat } from "./formats";
import { type PurgeCache, purgeWithApi } from "./purge";
import { UnreadableMetadataError } from "./metadata";
import { removeLocation } from "./strip";

export const maxUploadBytes = 10 * 1024 * 1024;

// Objects are never overwritten (a change gets a new URL), so they can be cached for a year.
const cacheControl = "public, max-age=31536000, immutable";

type AssetRow = {
  id: string;
  object_key: string;
  filename: string;
  content_type: string;
  type: string;
  size_bytes: number;
  sha256: string;
  status: "ready" | "deleting";
  created_at: string;
};

function toHex(buffer: ArrayBuffer): string {
  return [...new Uint8Array(buffer)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// Keeps the base name of the uploaded file for display and Markdown alt text only.
function cleanFilename(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? "";
  const cleaned = base.replace(/[\u0000-\u001f\u007f]/g, "").trim();
  return (cleaned || "image").slice(0, 255);
}

function altText(filename: string): string {
  return filename.replace(/\.[^.]+$/, "").replace(/[[\]\\]/g, "\\$&");
}

function publicUrl(row: AssetRow, publicBaseUrl: string): string {
  return `${publicBaseUrl}/${row.object_key}`;
}

function toResponse(row: AssetRow, publicBaseUrl: string) {
  const url = publicUrl(row, publicBaseUrl);
  return {
    id: row.id,
    filename: row.filename,
    contentType: row.content_type,
    sizeBytes: row.size_bytes,
    createdAt: row.created_at,
    url,
    markdown: `![${altText(row.filename)}](${url})`,
  };
}

const defaultPageSize = 50;
const maxPageSize = 100;

// A cursor is the position of the last asset of a page in the listing order.
function encodeCursor(row: AssetRow): string {
  return btoa(JSON.stringify([row.created_at, row.id]))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

function decodeCursor(cursor: string): [string, string] | undefined {
  try {
    const json = atob(cursor.replace(/-/g, "+").replace(/_/g, "/"));
    const value = JSON.parse(json);
    if (Array.isArray(value) && value.length === 2 && value.every((v) => typeof v === "string")) {
      return [value[0], value[1]];
    }
  } catch {}
  return undefined;
}

export type AssetsOptions = { purgeCache?: PurgeCache };

export function createAssetsRoutes(options: AssetsOptions = {}) {
const purgeCache = options.purgeCache ?? purgeWithApi;
const assets = new Hono<{ Bindings: Env; Variables: AccessVariables }>();

// Newest first, filtered by a part of the file name, a page at a time.
assets.get("/", async (c) => {
  const q = c.req.query("q") ?? "";
  const limitParam = Number(c.req.query("limit") ?? defaultPageSize);
  const limit = Number.isInteger(limitParam) ? Math.min(Math.max(limitParam, 1), maxPageSize) : defaultPageSize;
  const cursorParam = c.req.query("cursor");
  const cursor = cursorParam ? decodeCursor(cursorParam) : undefined;
  if (cursorParam && !cursor) return c.json({ error: "invalid cursor" }, 400);

  // status=deleting lists deletions that stopped halfway, so they can be retried
  const status = c.req.query("status") ?? "ready";
  if (status !== "ready" && status !== "deleting") {
    return c.json({ error: "status must be ready or deleting" }, 400);
  }
  const where = ["status = ?"];
  const binds: (string | number)[] = [status];
  if (q) {
    where.push("filename LIKE ? ESCAPE '\\'");
    binds.push(`%${q.replace(/[\\%_]/g, "\\$&")}%`);
  }
  if (cursor) {
    where.push("(created_at, id) < (?, ?)");
    binds.push(cursor[0], cursor[1]);
  }
  const { results } = await c.env.DB.prepare(
    `SELECT * FROM assets WHERE ${where.join(" AND ")} ORDER BY created_at DESC, id DESC LIMIT ?`,
  )
    .bind(...binds, limit + 1)
    .all<AssetRow>();
  const page = results.slice(0, limit);
  return c.json({
    assets: page.map((row) => toResponse(row, c.env.PUBLIC_BASE_URL)),
    nextCursor: results.length > limit ? encodeCursor(page[page.length - 1]) : null,
  });
});

async function findReady(env: Env, id: string): Promise<AssetRow | null> {
  return env.DB.prepare("SELECT * FROM assets WHERE id = ? AND status = 'ready'").bind(id).first<AssetRow>();
}

assets.get("/:id", async (c) => {
  const row = await findReady(c.env, c.req.param("id"));
  if (!row) return c.json({ error: "not found" }, 404);
  return c.json(toResponse(row, c.env.PUBLIC_BASE_URL));
});

// Only the display name changes; the public URL stays as it is.
assets.patch("/:id", async (c) => {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "send a JSON object" }, 400);
  }
  const filename = (body as { filename?: unknown } | null)?.filename;
  if (typeof filename !== "string" || filename.trim() === "") {
    return c.json({ error: "filename must be a non-empty string" }, 400);
  }
  const id = c.req.param("id");
  const result = await c.env.DB.prepare(
    "UPDATE assets SET filename = ? WHERE id = ? AND status = 'ready'",
  )
    .bind(cleanFilename(filename), id)
    .run();
  if (result.meta.changes === 0) return c.json({ error: "not found" }, 404);
  const row = await findReady(c.env, id);
  if (!row) return c.json({ error: "not found" }, 404);
  return c.json(toResponse(row, c.env.PUBLIC_BASE_URL));
});

// Marks the row deleting, removes the object and the cached copy, then the row. The row goes
// only after the cache is purged: until then it stays deleting, listed by status=deleting, so a
// DELETE after fixing the purge (or setting it up) can still purge the URL and finish.
assets.delete("/:id", async (c) => {
  const id = c.req.param("id");
  const row = await c.env.DB.prepare("SELECT * FROM assets WHERE id = ?").bind(id).first<AssetRow>();
  if (!row) return c.json({ error: "not found" }, 404);
  if (row.status === "ready") {
    await c.env.DB.prepare("UPDATE assets SET status = 'deleting' WHERE id = ?").bind(id).run();
  }
  await c.env.BUCKET.delete(row.object_key);
  let cache: "purged" | "not configured";
  try {
    cache = await purgeCache(c.env, publicUrl(row, c.env.PUBLIC_BASE_URL));
  } catch (e) {
    return c.json({ error: `the object is deleted but the cache could not be purged: ${String(e)}` }, 502);
  }
  const url = publicUrl(row, c.env.PUBLIC_BASE_URL);
  if (cache === "not configured") {
    // The object is gone from R2, but a copy cached at the edge may still be served.
    return c.json({ finished: false, cache, url }, 202);
  }
  await c.env.DB.prepare("DELETE FROM assets WHERE id = ?").bind(id).run();
  return c.json({ finished: true, cache, url });
});

assets.post("/", async (c) => {
  const file = await readUploadedFile(c.req.raw);
  if (!(file instanceof File)) return c.json(file.body, file.status);
  const result = await registerImage(c.env, file);
  return c.json(result.body, result.status);
});

return assets;
}

type Failure = { status: 400 | 409 | 413 | 415 | 422 | 500; body: { error: string } };

// Reads the image from a multipart request. The declared length is checked before the body is
// read, since one of the endpoints that call this has no authentication but the upload URL.
export async function readUploadedFile(request: Request): Promise<File | Failure> {
  const declared = Number(request.headers.get("Content-Length") ?? "0");
  // The multipart envelope adds a little to the file itself.
  if (declared > maxUploadBytes + 64 * 1024) {
    return { status: 413, body: { error: "the file is larger than 10 MiB" } };
  }
  let file: File | undefined;
  try {
    const value = (await request.formData()).get("file");
    if (value instanceof File) file = value;
  } catch {}
  if (!file) return { status: 400, body: { error: "send the image as multipart/form-data in the field 'file'" } };
  if (file.size > maxUploadBytes) return { status: 413, body: { error: "the file is larger than 10 MiB" } };
  return file;
}

// Registers an uploaded image: checks the format, removes location data, deduplicates by the
// SHA-256 of the stored bytes, stores the object, then the row. Shared by the admin API and the
// MCP upload URL, so both get the same checks.
export async function registerImage(
  env: Env,
  file: File,
): Promise<{ status: 200 | 201; body: ReturnType<typeof toResponse> & { locationRemoved?: boolean } } | Failure> {
  const original = new Uint8Array(await file.arrayBuffer());
  const format = detectFormat(original);
  if (!format) {
    return { status: 415, body: { error: "only JPEG, PNG, GIF, WebP and AVIF images are accepted" } };
  }

  // Location data is removed before the image is stored; the SHA-256 is of the stored bytes. An
  // image whose location data cannot be removed with certainty is refused, never published.
  let bytes: Uint8Array;
  let locationRemoved: boolean;
  try {
    ({ bytes, removed: locationRemoved } = removeLocation(original, format.format));
  } catch (e) {
    if (e instanceof UnreadableMetadataError) {
      return { status: 422, body: { error: `the image's location data cannot be removed: ${e.message}` } };
    }
    throw e;
  }

  const sha256 = toHex(await crypto.subtle.digest("SHA-256", bytes));
  const publicBaseUrl = env.PUBLIC_BASE_URL;

  const existing = await env.DB.prepare("SELECT * FROM assets WHERE sha256 = ?").bind(sha256).first<AssetRow>();
  if (existing?.status === "ready") return { status: 200, body: toResponse(existing, publicBaseUrl) };
  if (existing) return { status: 409, body: { error: "the same image is being deleted; try again later" } };

  const id = crypto.randomUUID();
  const row: AssetRow = {
    id,
    object_key: `assets/${id}.${format.extension}`,
    filename: cleanFilename(file.name),
    content_type: format.contentType,
    type: "image",
    size_bytes: bytes.byteLength,
    sha256,
    status: "ready",
    created_at: new Date().toISOString(),
  };

  // R2 first, then D1: a failure in between leaves an object without a row, which the
  // reconciliation reports, never a row without its object.
  const stored = await env.BUCKET.put(row.object_key, bytes, {
    httpMetadata: { contentType: row.content_type, cacheControl },
    sha256,
    onlyIf: { etagDoesNotMatch: "*" },
  });
  if (!stored) return { status: 500, body: { error: "an object with the same key already exists" } };

  try {
    await env.DB.prepare(
      `INSERT INTO assets (id, object_key, filename, content_type, type, size_bytes, sha256, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        row.id,
        row.object_key,
        row.filename,
        row.content_type,
        row.type,
        row.size_bytes,
        row.sha256,
        row.status,
        row.created_at,
      )
      .run();
  } catch (e) {
    // The insert may have been committed even though it reported an error (a lost response), so
    // look before removing the object: deleting it under our own row would publish a broken URL.
    const current = await env.DB.prepare("SELECT * FROM assets WHERE sha256 = ?").bind(sha256).first<AssetRow>();
    if (current?.id === row.id) return { status: 201, body: toResponse(current, publicBaseUrl) };
    if (current) {
      // Another upload of the same image won the race; our object is not referenced.
      await env.BUCKET.delete(row.object_key);
      if (current.status === "ready") return { status: 200, body: toResponse(current, publicBaseUrl) };
      return { status: 409, body: { error: "the same image is being deleted; try again later" } };
    }
    // No row: the insert probably did not happen, but it could still be committed late. The
    // object is left for the reconciliation to report rather than risk a row without it.
    throw e;
  }

  // locationRemoved tells the uploader that location data was found and taken out.
  return { status: 201, body: { ...toResponse(row, publicBaseUrl), locationRemoved } };
}
