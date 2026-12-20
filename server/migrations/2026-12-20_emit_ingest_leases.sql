-- Only one receiving Worker processes/uploads a race at a time.
CREATE TABLE IF NOT EXISTS emit_ingest_leases (
  race_id TEXT PRIMARY KEY,
  token TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
