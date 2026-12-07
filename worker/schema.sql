CREATE TABLE IF NOT EXISTS pages (
  url        TEXT PRIMARY KEY,
  channel_id TEXT NOT NULL,
  text       TEXT,
  errors     INTEGER NOT NULL DEFAULT 0,
  added_at   TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  last_checked INTEGER   -- unix seconds of the last successful check
);
