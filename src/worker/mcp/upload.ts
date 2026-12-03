// The endpoint behind the one-time upload URLs (docs/adr/001). The URL is its only
// authentication, so the ticket is used up before anything else, and the size is checked before
// the body is read.
import { readUploadedFile, registerImage } from "../assets";
import { useTicket } from "./tickets";

const json = (body: unknown, status: number) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

export async function handleUpload(req: Request, env: Env, token: string): Promise<Response> {
  if (req.method !== "POST") return json({ error: "method not allowed" }, 405);
  // Browsers send Origin; curl and the AI clients' HTTP tools do not. A page must not be able to
  // spend or use a URL it learned.
  if (req.headers.get("Origin")) return json({ error: "uploads from web pages are not accepted" }, 403);
  // Without a declared length the size could only be checked after reading the body. curl and
  // other HTTP clients send it for a file upload.
  if (!req.headers.get("Content-Length")) return json({ error: "Content-Length is required" }, 411);
  const subject = await useTicket(env.DB, token);
  if (!subject) return json({ error: "this upload URL has expired or was used; ask for a new one" }, 404);
  const file = await readUploadedFile(req);
  if (!(file instanceof File)) return json(file.body, file.status);
  const result = await registerImage(env, file);
  return json(result.body, result.status);
}
