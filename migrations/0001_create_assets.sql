-- Assets are registered by writing the object to R2 first and inserting the row as ready after
-- it, so a row is never left half written; deleting marks the row first, then removes the object.
CREATE TABLE assets (
  id TEXT PRIMARY KEY,
  object_key TEXT NOT NULL UNIQUE,
  filename TEXT NOT NULL,
  content_type TEXT NOT NULL,
  type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL CHECK (size_bytes >= 0),
  -- SHA-256 of the stored bytes, after the location metadata is removed
  sha256 TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL CHECK (status IN ('ready', 'deleting')),
  created_at TEXT NOT NULL
);

CREATE INDEX idx_assets_created ON assets (created_at DESC, id);

-- Old URLs of migrated images. Several old URLs can point to one asset, and the rows go away
-- with the asset.
CREATE TABLE migration_urls (
  old_url TEXT PRIMARY KEY,
  asset_id TEXT NOT NULL REFERENCES assets (id) ON DELETE CASCADE,
  -- SHA-256 of the old file before the location metadata was removed
  original_sha256 TEXT NOT NULL,
  verified_at TEXT
);
