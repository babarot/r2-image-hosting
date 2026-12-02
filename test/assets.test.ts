import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { maxUploadBytes } from "../src/worker/assets";
import {
  avif,
  gif,
  jpegExif,
  jpegXmp,
  png,
  pngXmp,
  jpegExtendedXmpForeignChunk,
  jpegExtendedXmpGap,
  jpegExtendedXmpSplit,
  jpegXmpBytes,
  utf16le,
  webpExif,
  xmp,
  xmpDefaultNamespace,
} from "./fixtures";
import { accessToken, app, request, testEnv } from "./helpers";

beforeEach(async () => {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM migration_urls"),
    env.DB.prepare("DELETE FROM assets"),
  ]);
});

function upload(bytes: Uint8Array, name = "architecture.png") {
  const form = new FormData();
  form.append("file", new File([bytes], name));
  return request("/api/assets", { method: "POST", body: form });
}

type Uploaded = {
  id: string;
  filename: string;
  contentType: string;
  sizeBytes: number;
  url: string;
  markdown: string;
};

describe("POST /api/assets", () => {
  it("stores an image in R2 and D1 and answers with its URL and Markdown", async () => {
    const res = await upload(png());
    expect(res.status).toBe(201);
    const body = await res.json<Uploaded>();
    expect(body.contentType).toBe("image/png");
    expect(body.url).toBe(`https://media.example/assets/${body.id}.png`);
    expect(body.markdown).toBe(`![architecture](${body.url})`);

    const object = await env.BUCKET.get(`assets/${body.id}.png`);
    expect(object?.httpMetadata?.contentType).toBe("image/png");
    expect(object?.httpMetadata?.cacheControl).toBe("public, max-age=31536000, immutable");

    const row = await env.DB.prepare("SELECT status, sha256 FROM assets WHERE id = ?")
      .bind(body.id)
      .first<{ status: string; sha256: string }>();
    expect(row?.status).toBe("ready");
    expect(row?.sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it("names the object by the detected format, not by the file name", async () => {
    const res = await upload(png(), "photo.jpg");
    const body = await res.json<Uploaded>();
    expect(body.url).toMatch(/\.png$/);
  });

  it("returns the existing asset for the same image", async () => {
    const first = await (await upload(png())).json<Uploaded>();
    const res = await upload(png(), "again.png");
    expect(res.status).toBe(200);
    expect((await res.json<Uploaded>()).id).toBe(first.id);
  });

  it("answers 409 while the same image is being deleted", async () => {
    const first = await (await upload(png())).json<Uploaded>();
    await env.DB.prepare("UPDATE assets SET status = 'deleting' WHERE id = ?").bind(first.id).run();
    expect((await upload(png())).status).toBe(409);
  });

  it("refuses files that are not images", async () => {
    const res = await upload(new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'/>"), "a.svg");
    expect(res.status).toBe(415);
  });

  it("refuses files over 10 MiB", async () => {
    const big = new Uint8Array(maxUploadBytes + 1);
    big.set(png());
    expect((await upload(big)).status).toBe(413);
  });

  it("refuses a request without the file field", async () => {
    const res = await request("/api/assets", { method: "POST", body: new FormData() });
    expect(res.status).toBe(400);
  });

  it.each([
    ["JPEG Exif", jpegExif(true)],
    ["JPEG XMP", jpegXmp(true)],
    ["PNG XMP", pngXmp(true)],
    ["WebP Exif", webpExif(true)],
    ["GIF XMP", gif(xmp(true))],
    ["XMP without a prefix", jpegXmpBytes(new TextEncoder().encode(xmpDefaultNamespace))],
    ["UTF-16 XMP", jpegXmpBytes(utf16le(xmp(true)))],
    ["JPEG extended XMP split inside a name", jpegExtendedXmpSplit()],
    ["JPEG extended XMP with another GUID's chunk in between", jpegExtendedXmpForeignChunk()],
  ])("refuses an image with location data in %s", async (_, bytes) => {
    expect((await upload(bytes)).status).toBe(422);
  });

  it.each([
    ["JPEG Exif", jpegExif(false)],
    ["JPEG XMP", jpegXmp(false)],
    // macOS screenshots carry XMP like this
    ["PNG XMP", pngXmp(false)],
    ["WebP Exif", webpExif(false)],
    ["GIF XMP", gif(xmp(false))],
    ["AVIF", avif(false)],
  ])("accepts an image with metadata but no location in %s", async (_, bytes) => {
    expect((await upload(bytes)).status).toBe(201);
  });

  it.each([
    ["compressed XMP in PNG", png(["iTXt", new Uint8Array([...new TextEncoder().encode("XML:com.adobe.xmp"), 0, 1, 0, 0, 0, 120, 156])])],
    ["ImageMagick's raw Exif profile in PNG", png(["zTXt", new Uint8Array([...new TextEncoder().encode("Raw profile type exif"), 0, 0, 120, 156])])],
    ["an Exif item in AVIF", avif(true)],
    ["ImageMagick's Raw profile type APP1 in PNG", png(["tEXt", new Uint8Array([...new TextEncoder().encode("Raw profile type APP1"), 0, 0x30])])],
    ["JPEG extended XMP chunks with a gap", jpegExtendedXmpGap()],
    ["compressed Exif in a PNG zxIf chunk", png(["zxIf", new Uint8Array([0, 120, 156])])],
  ])("refuses metadata it cannot read: %s", async (_, bytes) => {
    expect((await upload(bytes)).status).toBe(422);
  });
});

describe("when D1 reports an error for an insert it committed", () => {
  it("keeps the object and answers with the new asset", async () => {
    // Commit the insert, then throw as if the response had been lost.
    const db = env.DB;
    const lossy = {
      prepare(sql: string) {
        const stmt = db.prepare(sql);
        if (!sql.trimStart().startsWith("INSERT")) return stmt;
        return {
          bind: (...args: unknown[]) => ({
            run: async () => {
              await stmt.bind(...args).run();
              throw new Error("Network connection lost");
            },
          }),
        };
      },
    } as unknown as D1Database;
    const form = new FormData();
    form.append("file", new File([png()], "lost.png"));
    const res = await app.request(
      "https://admin.example/api/assets",
      { method: "POST", body: form, headers: { "Cf-Access-Jwt-Assertion": await accessToken() } },
      { ...testEnv, DB: lossy },
    );
    expect(res.status).toBe(201);
    const body = await res.json<Uploaded>();
    expect(await env.BUCKET.head(`assets/${body.id}.png`)).not.toBeNull();
  });
});
