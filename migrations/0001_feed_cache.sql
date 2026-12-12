CREATE TABLE IF NOT EXISTS feed_cache (
  feed_key TEXT PRIMARY KEY,
  body TEXT NOT NULL,
  updated_at INTEGER NOT NULL DEFAULT 0,
  refresh_lock_until INTEGER NOT NULL DEFAULT 0,
  last_error TEXT
);
CREATE INDEX IF NOT EXISTS idx_feed_cache_updated_at ON feed_cache(updated_at);

CREATE TABLE IF NOT EXISTS api_call_budget (
  called_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_api_call_budget_called_at ON api_call_budget(called_at);
