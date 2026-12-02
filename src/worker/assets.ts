import { Hono } from "hono";
import type { AccessVariables } from "./access";
import { detectFormat } from "./formats";
import { checkLocation, UnreadableMetadataError } from "./metadata";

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

function toResponse(row: AssetRow, publicBaseUrl: string) {
  const url = `${publicBaseUrl}/${row.object_key}`;
  return {
    id: row.id,
    filename: row.filename,
    contentType: row.content_type,
    sizeBytes: row.size_bytes,
    url,
    markdown: `![${altText(row.filename)}](${url})`,
  };
}

export const assets = new Hono<{ Bindings: Env; Variables: AccessVariables }>();

assets.post("/", async (c) => {
  const declared = Number(c.req.header("Content-Length") ?? "0");
  // The multipart envelope adds a little to the file itself.
  if (declared > maxUploadBytes + 64 * 1024) {
    return c.json({ error: "the file is larger than 10 MiB" }, 413);
  }

  let file: File | undefined;
  try {
    const form = await c.req.formData();
    const value = form.get("file");
    if (value instanceof File) file = value;
  } catch {
    return c.json({ error: "send the image as multipart/form-data in the field 'file'" }, 400);
  }
  if (!file) {
    return c.json({ error: "send the image as multipart/form-data in the field 'file'" }, 400);
  }
  if (file.size > maxUploadBytes) {
    return c.json({ error: "the file is larger than 10 MiB" }, 413);
  }

  const bytes = new Uint8Array(await file.arrayBuffer());
  const format = detectFormat(bytes);
  if (!format) {
    return c.json({ error: "only JPEG, PNG, GIF, WebP and AVIF images are accepted" }, 415);
  }

  // Location data is removed before publishing in a later version. Until then an image that
  // carries it, or whose metadata cannot be read, is refused rather than published.
  try {
    const location = checkLocation(bytes, format.format);
    if (location.unreadable.length > 0) {
      return c.json({ error: `the image's metadata cannot be read: ${location.unreadable[0]}` }, 422);
    }
    if (location.hasLocation) {
      return c.json({ error: "the image has location data; remove it before uploading" }, 422);
    }
  } catch (e) {
    if (e instanceof UnreadableMetadataError) {
      return c.json({ error: `the image's metadata cannot be read: ${e.message}` }, 422);
    }
    throw e;
  }

  const sha256 = toHex(await crypto.subtle.digest("SHA-256", bytes));
  const publicBaseUrl = c.env.PUBLIC_BASE_URL;

  const existing = await c.env.DB.prepare("SELECT * FROM assets WHERE sha256 = ?")
    .bind(sha256)
    .first<AssetRow>();
  if (existing?.status === "ready") return c.json(toResponse(existing, publicBaseUrl), 200);
  if (existing) return c.json({ error: "the same image is being deleted; try again later" }, 409);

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
  const stored = await c.env.BUCKET.put(row.object_key, bytes, {
    httpMetadata: { contentType: row.content_type, cacheControl },
    sha256,
    onlyIf: { etagDoesNotMatch: "*" },
  });
  if (!stored) return c.json({ error: "an object with the same key already exists" }, 500);

  try {
    await c.env.DB.prepare(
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
    const current = await c.env.DB.prepare("SELECT * FROM assets WHERE sha256 = ?")
      .bind(sha256)
      .first<AssetRow>();
    if (current?.id === row.id) return c.json(toResponse(current, publicBaseUrl), 201);
    if (current) {
      // Another upload of the same image won the race; our object is not referenced.
      await c.env.BUCKET.delete(row.object_key);
      if (current.status === "ready") return c.json(toResponse(current, publicBaseUrl), 200);
      return c.json({ error: "the same image is being deleted; try again later" }, 409);
    }
    // No row at all: the insert did not happen. Leaving the object is harmless (the
    // reconciliation reports it), so it is removed only as a courtesy.
    await c.env.BUCKET.delete(row.object_key).catch(() => {});
    throw e;
  }

  return c.json(toResponse(row, publicBaseUrl), 201);
});
