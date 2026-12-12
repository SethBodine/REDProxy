-- Upstream response headers captured on refresh/ingest, and a content ETag for our rendered feed.
ALTER TABLE feed_cache ADD COLUMN upstream_headers TEXT;
ALTER TABLE feed_cache ADD COLUMN etag TEXT;
