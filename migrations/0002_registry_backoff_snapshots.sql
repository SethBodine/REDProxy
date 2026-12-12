-- Per-feed registry + failure backoff (so a broken feed never hammers Reddit)
ALTER TABLE feed_cache ADD COLUMN path TEXT;
ALTER TABLE feed_cache ADD COLUMN web_url TEXT;
ALTER TABLE feed_cache ADD COLUMN label TEXT;
ALTER TABLE feed_cache ADD COLUMN last_requested_at INTEGER NOT NULL DEFAULT 0;
ALTER TABLE feed_cache ADD COLUMN request_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE feed_cache ADD COLUMN fail_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE feed_cache ADD COLUMN next_attempt_at INTEGER NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS idx_feed_cache_last_requested ON feed_cache(last_requested_at);

-- Raw upstream captures (status, headers, body). Written by the /ingest endpoint
-- (home-IP fetcher) and used to rebuild feeds once the Reddit API is gone.
CREATE TABLE IF NOT EXISTS snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  feed_key TEXT NOT NULL,
  fetched_at INTEGER NOT NULL,
  status INTEGER NOT NULL,
  etag TEXT,
  last_modified TEXT,
  content_type TEXT,
  headers_json TEXT NOT NULL DEFAULT '{}',
  body_hash TEXT NOT NULL,
  body TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_snapshots_feed ON snapshots(feed_key, fetched_at DESC);
