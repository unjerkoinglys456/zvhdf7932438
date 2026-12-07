CREATE TABLE IF NOT EXISTS pages (
  url        TEXT PRIMARY KEY,
  kind       TEXT NOT NULL DEFAULT 'text',   -- 'text' (pastebin/page) or 'shop'
  channel_id TEXT NOT NULL,
  text       TEXT,
  errors     INTEGER NOT NULL DEFAULT 0,
  added_at   TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  last_checked INTEGER,  -- unix seconds of the last check attempt
  interval_sec INTEGER NOT NULL DEFAULT 300  -- 60-600, in 30-second steps
);
