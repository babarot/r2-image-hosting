-- One-time upload URLs issued to MCP clients. Only the SHA-256 of the URL's token is stored.
CREATE TABLE upload_tickets (
  id_hash TEXT PRIMARY KEY,
  subject TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT
);

CREATE INDEX upload_tickets_expires_at ON upload_tickets (expires_at);
