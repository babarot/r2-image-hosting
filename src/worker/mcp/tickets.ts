// One-time upload URLs (docs/adr/001). The token is random and only its SHA-256 is stored, so
// reading the table does not give out usable URLs.

export const ticketLifetimeMs = 10 * 60 * 1000;
// Rows are kept a while after they expire, then removed when a new ticket is issued.
const keepExpiredMs = 24 * 60 * 60 * 1000;

function base64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

async function hash(token: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function issueTicket(db: D1Database, subject: string, now = new Date()): Promise<string> {
  const token = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const expires = new Date(now.getTime() + ticketLifetimeMs);
  await db.batch([
    db
      .prepare("DELETE FROM upload_tickets WHERE expires_at < ?")
      .bind(new Date(now.getTime() - keepExpiredMs).toISOString()),
    db
      .prepare("INSERT INTO upload_tickets (id_hash, subject, created_at, expires_at) VALUES (?, ?, ?, ?)")
      .bind(await hash(token), subject, now.toISOString(), expires.toISOString()),
  ]);
  return token;
}

// Marks the ticket used and returns who it was issued to, or null when it does not exist, has
// expired or was used. Marking and checking are one statement, so two requests with the same
// token cannot both pass. A ticket is used up even when the upload then fails.
export async function useTicket(db: D1Database, token: string, now = new Date()): Promise<string | null> {
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
  const row = await db
    .prepare(
      "UPDATE upload_tickets SET used_at = ?1 WHERE id_hash = ?2 AND used_at IS NULL AND expires_at > ?1 RETURNING subject",
    )
    .bind(now.toISOString(), await hash(token))
    .first<{ subject: string }>();
  return row?.subject ?? null;
}
