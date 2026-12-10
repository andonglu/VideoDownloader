CREATE TABLE IF NOT EXISTS licenses (
  key TEXT PRIMARY KEY,
  tier TEXT NOT NULL CHECK(tier IN ('member','premium')),
  expires_at INTEGER,
  revoked INTEGER NOT NULL DEFAULT 0,
  note TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  activated_at INTEGER,
  last_seen_at INTEGER
);