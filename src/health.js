import { parseAllowlist } from './ip-allowlist.js';
import { VERSION } from './version.js';
import { decodeFailure, feedKind } from './errors.js';

// Every table/column the current code needs. A missing one means a migration has not been applied.
const REQUIRED = {
  feed_cache: ['feed_key', 'body', 'updated_at', 'refresh_lock_until', 'last_error', 'path', 'web_url', 'label', 'last_requested_at', 'request_count', 'fail_count', 'next_attempt_at', 'upstream_headers', 'etag'],
  api_call_budget: ['called_at'],
  snapshots: ['id', 'feed_key', 'fetched_at', 'status', 'etag', 'last_modified', 'content_type', 'headers_json', 'body_hash', 'body']
};
const ITEMS = "((LENGTH(body) - LENGTH(REPLACE(body, '<item>', ''))) / 6)";
const secretOk = (v) => typeof v === 'string' && v.length >= 24;

/** Cheap liveness check used by /health?format=text. */
export async function pingDb(db) {
  try { await db.prepare('SELECT 1 AS ok').first(); return true; } catch { return false; }
}

/**
 * Everything the health page shows. Never returns secret values: only whether each secret is set,
 * and the NUMBER of allowlist entries. Each section is isolated so one failure cannot hide the rest.
 */
export async function collectHealth(env, cfg, viewer = {}) {
  const db = env.FEEDS_DB;
  const t = Math.floor(Date.now() / 1000);
  const errors = [];
  const warnings = [];
  const out = { version: VERSION, generatedAt: new Date(t * 1000).toISOString(), now: t, viewer };
  const section = async (name, fn) => { try { return await fn(); } catch (e) { errors.push(`${name}: ${String(e?.message || e).slice(0, 160)}`); return null; } };

  out.database = { connected: await pingDb(db) };

  out.schema = await section('schema', async () => {
    const missing = [];
    for (const [table, cols] of Object.entries(REQUIRED)) {
      const { results } = await db.prepare(`PRAGMA table_info(${table})`).all();   // table names are constants above
      const have = new Set(results.map((r) => r.name));
      if (!have.size) missing.push({ table, columns: ['(table missing)'] });
      else { const m = cols.filter((c) => !have.has(c)); if (m.length) missing.push({ table, columns: m }); }
    }
    return { ok: missing.length === 0, missing };
  });

  out.cache = await section('cache', async () => {
    const r = await db.prepare(`SELECT COUNT(*) AS feeds,
        COALESCE(SUM(CASE WHEN body != '' THEN 1 ELSE 0 END), 0) AS withContent,
        COALESCE(SUM(CASE WHEN body != '' AND updated_at < ?1 THEN 1 ELSE 0 END), 0) AS stale,
        COALESCE(SUM(CASE WHEN next_attempt_at > ?2 THEN 1 ELSE 0 END), 0) AS backingOff,
        COALESCE(SUM(CASE WHEN fail_count > 0 THEN 1 ELSE 0 END), 0) AS failing,
        COALESCE(SUM(CASE WHEN refresh_lock_until > ?2 THEN 1 ELSE 0 END), 0) AS refreshing,
        COALESCE(SUM(${ITEMS}), 0) AS items,
        COALESCE(SUM(LENGTH(CAST(body AS BLOB))), 0) AS bytes,
        MIN(CASE WHEN body != '' THEN updated_at END) AS oldestUpdate,
        MAX(updated_at) AS newestUpdate,
        MAX(last_requested_at) AS lastRequest
      FROM feed_cache`).bind(t - cfg.minRefresh, t).first();
    return r;
  });

  out.budget = await section('budget', async () => {
    const r = await db.prepare(`SELECT COALESCE(SUM(CASE WHEN called_at > ?1 THEN 1 ELSE 0 END), 0) AS lastMinute, COUNT(*) AS last24h FROM api_call_budget WHERE called_at > ?2`).bind(t - 60, t - 86400).first();
    return { ...r, perMinuteLimit: cfg.perMinute, perDayLimit: cfg.perDay };
  });

  out.snapshots = await section('snapshots', async () =>
    db.prepare(`SELECT COUNT(*) AS captures, COUNT(DISTINCT feed_key) AS feeds, COALESCE(SUM(LENGTH(CAST(body AS BLOB))), 0) AS bytes, MAX(fetched_at) AS newest FROM snapshots`).first());

  out.recent = await section('recent', async () => {
    const { results } = await db.prepare(`SELECT label, path, web_url AS webUrl, updated_at AS updatedAt, last_requested_at AS lastRequestedAt, fail_count AS failCount, next_attempt_at AS nextAttemptAt, last_error AS lastError,
        ${ITEMS} AS items, LENGTH(CAST(body AS BLOB)) AS bytes
      FROM feed_cache WHERE web_url IS NOT NULL ORDER BY last_requested_at DESC LIMIT 25`).all();
    return results.map((r) => ({ ...r, kind: feedKind(r.path), failure: r.failCount > 0 ? decodeFailure(r.lastError) : null }));
  });

  out.failures = await section('failures', async () => {   // why feeds are failing, grouped by reason code
    const { results } = await db.prepare(`SELECT CASE WHEN instr(last_error, '|') > 0 THEN substr(last_error, 1, instr(last_error, '|') - 1) ELSE 'other' END AS code, COUNT(*) AS feeds FROM feed_cache WHERE fail_count > 0 GROUP BY code ORDER BY feeds DESC`).all();
    return results;
  });

  const rules = parseAllowlist(env.ALLOWED_IPS);
  out.config = {
    mode: cfg.mode, refreshMinSeconds: cfg.minRefresh, refreshFloorSeconds: cfg.floor, cacheMaxAgeSeconds: cfg.cacheMaxAge, servedUpToSeconds: cfg.maxAge,
    callsPerMinute: cfg.perMinute, callsPerDay: cfg.perDay, itemTextMaxChars: cfg.itemTextMaxChars, imageMaxWidth: cfg.imageMaxWidth, mediaBlockedHosts: cfg.mediaBlockedHosts.length,
    nsfwMedia: cfg.nsfwMedia, snapshotKeep: cfg.snapshotKeep, snapshotRetentionDays: cfg.snapshotRetentionDays
  };
  out.configured = {   // presence only, never values
    allowedIpEntries: Array.isArray(rules) ? rules.length : 0,
    redditCredentials: Boolean(env.REDDIT_CLIENT_ID && env.REDDIT_CLIENT_SECRET),
    userAgent: Boolean(env.REDDIT_USER_AGENT),
    feedToken: secretOk(env.FEED_TOKEN), ingestToken: secretOk(env.INGEST_TOKEN), adminToken: secretOk(env.ADMIN_TOKEN), feedBaseUrl: Boolean(env.FEED_BASE_URL)
  };

  const c = out.configured;
  if (cfg.mode === 'api' && !c.redditCredentials) warnings.push('Reddit credentials are not set (REDDIT_CLIENT_ID / REDDIT_CLIENT_SECRET). Add them under Runtime variables and secrets, not Build.');
  if (cfg.mode === 'api' && !c.userAgent) warnings.push('REDDIT_USER_AGENT is not set; Reddit asks for an identifying User-Agent.');
  if (cfg.mode === 'snapshot' && !c.ingestToken) warnings.push('Snapshot mode is on but INGEST_TOKEN is missing or shorter than 24 characters, so nothing can be ingested.');
  if (!c.allowedIpEntries && !c.feedToken) warnings.push('No valid ALLOWED_IPS entries and no FEED_TOKEN: every feed request will be refused.');
  if (out.cache?.failing) warnings.push(`${out.cache.failing} ${out.cache.failing === 1 ? 'feed has' : 'feeds have'} failed ${out.cache.failing === 1 ? 'its' : 'their'} last refresh (see the table below).`);
  if (out.budget && out.budget.lastMinute >= out.budget.perMinuteLimit) warnings.push('The per-minute Reddit call limit is currently reached; refreshes are being deferred.');

  const dbOk = out.database.connected && out.schema?.ok === true;
  out.status = !dbOk ? 'error' : (warnings.length || errors.length ? 'warning' : 'ok');
  out.warnings = warnings;
  out.errors = errors;
  if (out.schema && !out.schema.ok) out.hint = 'Apply the database migrations: run `npm run db:migrate`, or paste each file in migrations/ (in order) into the D1 console.';
  return out;
}
