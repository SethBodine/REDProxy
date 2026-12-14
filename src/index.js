import { ipAllowed, parseAllowlist } from './ip-allowlist.js';
import { routeFeed, toRss, snapshotsToRss, xml, SELF_PLACEHOLDER } from './feed.js';
import { resolveSource } from './reddit-url.js';
import { config, refreshWindow, backoffSeconds } from './config.js';
import { collectHealth, pingDb } from './health.js';
import { landingPage, healthPage, htmlCsp } from './pages.js';
import { VERSION } from './version.js';
import { FAILURES, STATUS_TEXT, feedKind, classifyUpstream, classifyError, encodeFailure, decodeFailure, describeFailure } from './errors.js';

const LOCK_SECONDS = 90;
const SELF_RE = /(<atom:link href=")[^"]*(" rel="self")/;   // first match only: the channel's own self link
const MAX_INGEST_BODY = 1_000_000;
const SEC_HEADERS = { 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY', 'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'; base-uri 'none'" };
let tokenCache = { token: '', expires: 0, failedUntil: 0, credentials: '' };

class UpstreamError extends Error { constructor(status, retryAfter = 0, failure = null) { super(`Reddit API returned ${status}`); this.failure = failure; this.status = status; this.retryAfter = Number(retryAfter) || 0; } }
class BudgetError extends Error { constructor() { super('Configured Reddit API request budget reached'); } }

const renderOpts = (cfg) => ({ nsfwMedia: cfg.nsfwMedia, blockedHosts: cfg.mediaBlockedHosts, maxTextChars: cfg.itemTextMaxChars, imageMaxWidth: cfg.imageMaxWidth });
const now = () => Math.floor(Date.now() / 1000);
function response(body, status, extra = {}) {
  return new Response(body, { status, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', ...SEC_HEADERS, ...extra } });
}
function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...SEC_HEADERS } });
}
// Upstream headers worth keeping (never cookies or anything else), and the subset we reflect to readers.
const KEEP_HEADERS = /^(etag|last-modified|content-type|content-length|cache-control|date|expires|age|retry-after|server|x-ratelimit-[a-z-]+)$/;
const REFLECT_HEADERS = /^(etag|last-modified|date|x-ratelimit-[a-z-]+)$/;
const headerSafe = (v) => String(v).replace(/[^\x20-\x7E]/g, '').slice(0, 200);
/** Whitelist upstream headers from any iterable of [name, value] pairs. */
function pickHeaders(entries) {
  const out = {};
  for (const [k, v] of entries) {
    const key = String(k).toLowerCase();
    if (KEEP_HEADERS.test(key) && Object.keys(out).length < 25) out[key] = headerSafe(v);
  }
  return out;
}
function parseUpstream(row) { try { return JSON.parse(row?.upstream_headers || '{}'); } catch { return {}; } }
/** Last-Modified: what Reddit said if it sent one, otherwise when we last fetched. */
function effectiveModified(row) {
  const up = Date.parse(parseUpstream(row)['last-modified'] || '');
  return Number.isFinite(up) ? Math.floor(up / 1000) : Number(row.updated_at || now());
}
function htmlResponse(buildBody, status = 200) {
  const nonce = crypto.randomUUID().replace(/-/g, '');
  return new Response(buildBody(nonce), { status, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', ...SEC_HEADERS, 'Content-Security-Policy': htmlCsp(nonce) } });
}
function originOf(request, env) {
  try { return new URL(env.FEED_BASE_URL || request.url).origin; } catch { return new URL(request.url).origin; }
}
function feedHeaders(row, cacheState) {
  const u = Number(row.updated_at || now());
  const h = {
    'Content-Type': 'application/rss+xml; charset=utf-8', 'Cache-Control': 'private, max-age=300',
    'Last-Modified': new Date(effectiveModified(row) * 1000).toUTCString(),
    'X-Feed-Cache': cacheState, 'X-Feed-Cache-Age': String(Math.max(0, now() - u)),
    'X-Feed-Fetched-At': new Date(u * 1000).toUTCString(),
    ...SEC_HEADERS, 'Strict-Transport-Security': 'max-age=31536000; includeSubDomains'
  };
  const upstreamError = Number(row.fail_count) > 0 ? decodeFailure(row.last_error) : null;
  if (upstreamError) h['X-Feed-Upstream-Error'] = upstreamError.code;   // content is served from cache, but Reddit is currently refusing this feed
  if (row.etag) h.ETag = row.etag;   // ETag of OUR rendered feed: the body is transformed, so Reddit's ETag is not valid for it
  for (const [k, v] of Object.entries(parseUpstream(row))) {   // reflect what Reddit sent, clearly labelled
    if (REFLECT_HEADERS.test(k)) h[`X-Upstream-${k.replace(/(^|-)([a-z])/g, (_, d, c) => d + c.toUpperCase())}`] = headerSafe(v);
  }
  return h;
}
function feedResponse(request, env, row, cacheState) {
  const headers = feedHeaders(row, cacheState);
  const inm = request.headers.get('If-None-Match');
  let notModified = false;
  if (inm) notModified = Boolean(row.etag) && inm.split(',').some((t) => t.trim().replace(/^W\//, '') === row.etag);
  else {
    const since = Date.parse(request.headers.get('If-Modified-Since') || '');
    notModified = Number.isFinite(since) && Math.floor(since / 1000) >= effectiveModified(row);
  }
  // Rewrite the self link of whatever is stored (new placeholder form OR a URL baked in by an older version),
  // using a function replacement so characters like $& in a URL are never interpreted.
  const href = xml(selfHref(request, env));
  const body = notModified ? null : String(row.body).replace(SELF_RE, (_m, open, close) => open + href + close);
  return new Response(body, { status: notModified ? 304 : 200, headers });
}
async function etagOf(body) { return `"${(await sha256(body)).slice(0, 32)}"`; }
/** Constant-time string comparison (no early exit on first differing byte). */
export function safeEqual(a, b) {
  a = String(a ?? ''); b = String(b ?? '');
  let diff = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return diff === 0;
}
async function sha256(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
function bearerOk(request, secret) {
  if (!secret || String(secret).length < 24) return false;           // fail closed on unset/weak secrets
  const m = (request.headers.get('Authorization') || '').match(/^Bearer (.+)$/);
  return Boolean(m && safeEqual(m[1], secret));
}
/**
 * The URL a reader actually requested, byte-for-byte, minus any `key=` token. Used for atom:link rel="self"
 * so feed validators see a match, and so access tokens are never echoed into feed bodies.
 */
function selfHref(request, env) {
  const raw = request.url;
  const q = raw.indexOf('?');
  let head = q === -1 ? raw : raw.slice(0, q);
  const params = q === -1 ? [] : raw.slice(q + 1).split('&').filter((p) => p && !/^key=/i.test(p));
  if (env.FEED_BASE_URL) {
    try { const base = new URL(env.FEED_BASE_URL); head = `${base.origin}${new URL(raw).pathname}`; } catch { /* keep request origin */ }
  }
  return params.length ? `${head}?${params.join('&')}` : head;
}

// ---------- Reddit API (mode "api") ----------
async function redditToken(env, cfg) {
  if (!env.REDDIT_CLIENT_ID || !env.REDDIT_CLIENT_SECRET) throw new Error('Reddit OAuth secrets are not configured');
  const credentials = btoa(`${env.REDDIT_CLIENT_ID}:${env.REDDIT_CLIENT_SECRET}`);
  // The cached token is only valid for the exact credentials that produced it, so rotating or
  // removing the Worker secrets takes effect immediately instead of after the token expires.
  if (tokenCache.credentials !== credentials) tokenCache = { token: '', expires: 0, failedUntil: 0, credentials };
  if (tokenCache.token && tokenCache.expires > Date.now() + 30000) return tokenCache.token;
  if (tokenCache.failedUntil > Date.now()) throw new Error('Reddit OAuth recently failed; backing off');
  const r = await fetch('https://www.reddit.com/api/v1/access_token', {
    method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(15000),
    headers: { Authorization: `Basic ${credentials}`, 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': cfg.userAgent },
    body: 'grant_type=client_credentials'
  });
  if (!r.ok) { tokenCache.failedUntil = Date.now() + 60000; throw new Error(`Reddit OAuth returned ${r.status}`); }
  const body = await r.json();
  if (!body.access_token) { tokenCache.failedUntil = Date.now() + 60000; throw new Error('Reddit OAuth response did not include an access token'); }
  tokenCache = { token: body.access_token, expires: Date.now() + Math.max(60, Number(body.expires_in || 3600)) * 1000, failedUntil: 0, credentials };
  return tokenCache.token;
}
async function fetchFeed(feed, env, cfg, selfUrl) {
  const token = await redditToken(env, cfg);
  const r = await fetch(`https://oauth.reddit.com${feed.path}&raw_json=1`, {
    redirect: 'manual', signal: AbortSignal.timeout(15000),
    headers: { Authorization: `Bearer ${token}`, 'User-Agent': cfg.userAgent, Accept: 'application/json' }
  });
  if (r.status === 401) tokenCache.token = '';
  if (!r.ok) {   // includes redirects (redirect: 'manual'). Read Reddit's explanation (e.g. reason: "banned") so we can pass it on.
    const text = (await r.text().catch(() => '')).slice(0, 4096);
    throw new UpstreamError(r.status, r.headers.get('Retry-After'), classifyUpstream({ status: r.status, body: text, location: r.headers.get('Location') || '' }, feedKind(feed.path)));
  }
  const body = toRss(await r.json(), feed.label, selfUrl, feed.webUrl, renderOpts(cfg));   // throws on non-listing bodies
  return { body, upstream: pickHeaders(r.headers) };
}

// ---------- D1 helpers ----------
/** Register/refresh the feed row. At most one write per feed per 10 minutes. */
async function touch(db, feed, ts) {
  await db.prepare(`INSERT INTO feed_cache (feed_key, body, updated_at, path, web_url, label, last_requested_at, request_count) VALUES (?1,'',0,?2,?3,?4,?5,1)
    ON CONFLICT(feed_key) DO UPDATE SET last_requested_at=?5, request_count=request_count+1, path=?2, web_url=?3, label=?4 WHERE feed_cache.last_requested_at < ?5 - 600`)
    .bind(feed.key, feed.path, feed.webUrl, feed.label, ts).run();
}
/** Claim only if: no live lock, not in failure backoff, and STILL stale (avoids duplicate refreshes). */
async function claimRefresh(db, key, ts, window) {
  const r = await db.prepare(`INSERT INTO feed_cache (feed_key, body, updated_at, refresh_lock_until) VALUES (?1, '', 0, ?2)
    ON CONFLICT(feed_key) DO UPDATE SET refresh_lock_until=?2
      WHERE feed_cache.refresh_lock_until < ?3 AND feed_cache.next_attempt_at <= ?3 AND feed_cache.updated_at < ?3 - ?4
    RETURNING feed_key`).bind(key, ts + LOCK_SECONDS, ts, window).first();
  return Boolean(r);
}
async function reserveApiCall(db, cfg) {
  const ts = now();
  const r = await db.prepare(`INSERT INTO api_call_budget (called_at) SELECT ?1 WHERE
    (SELECT COUNT(*) FROM api_call_budget WHERE called_at > ?2) < ?3 AND
    (SELECT COUNT(*) FROM api_call_budget WHERE called_at > ?4) < ?5`).bind(ts, ts - 60, cfg.perMinute, ts - 86400, cfg.perDay).run();
  if (!r.meta?.changes) throw new BudgetError();
}
/** A user feed that 404s may be a suspended account: Reddit sometimes says so on the profile endpoint. Costs one call, once per backoff. */
async function refineMissingUser(db, feed, env, cfg, failure) {
  const m = feed.path.match(/^\/user\/([A-Za-z0-9_-]{1,50})\//);
  if (!m) return failure;
  try {
    await reserveApiCall(db, cfg);
    const token = await redditToken(env, cfg);
    const r = await fetch(`https://oauth.reddit.com/user/${m[1]}/about.json?raw_json=1`, { redirect: 'manual', signal: AbortSignal.timeout(10000), headers: { Authorization: `Bearer ${token}`, 'User-Agent': cfg.userAgent, Accept: 'application/json' } });
    if (r.ok && (await r.json())?.data?.is_suspended === true) return { code: 'suspended', status: 404, detail: 'profile says is_suspended' };
  } catch { /* keep the original answer */ }
  return failure;
}
async function refresh(db, feed, env, cfg, selfUrl, window) {
  const ts = now();
  if (!await claimRefresh(db, feed.key, ts, window)) return false;
  try {
    await reserveApiCall(db, cfg);
    const { body, upstream } = await fetchFeed(feed, env, cfg, selfUrl);
    await db.prepare(`UPDATE feed_cache SET body=?1, updated_at=?2, refresh_lock_until=0, last_error=NULL, fail_count=0, next_attempt_at=0, upstream_headers=?4, etag=?5 WHERE feed_key=?3`)
      .bind(body, now(), feed.key, JSON.stringify(upstream), await etagOf(body)).run();
    return true;
  } catch (e) {
    let failure = e instanceof UpstreamError && e.failure ? e.failure : e instanceof BudgetError ? { code: 'budget', status: 0, detail: '' } : classifyError(e);
    if (failure.code === 'not_found' && e instanceof UpstreamError && e.status === 404 && feedKind(feed.path) === 'user') failure = await refineMissingUser(db, feed, env, cfg, failure);
    if (failure.code === 'budget') {   // our own limiter, not the feed's fault: retry in a minute, no penalty
      await db.prepare(`UPDATE feed_cache SET refresh_lock_until=0, next_attempt_at=?1, last_error=?2 WHERE feed_key=?3`).bind(now() + 60, encodeFailure(failure), feed.key).run();
    } else {
      const row = await db.prepare('SELECT fail_count FROM feed_cache WHERE feed_key=?1').bind(feed.key).first();
      const fails = Number(row?.fail_count || 0) + 1;
      await db.prepare(`UPDATE feed_cache SET refresh_lock_until=0, fail_count=?1, next_attempt_at=?2, last_error=?3 WHERE feed_key=?4`)
        .bind(fails, now() + backoffSeconds(fails, e?.retryAfter, FAILURES[failure.code]?.floor), encodeFailure(failure), feed.key).run();
    }
    throw e;
  }
}

// ---------- Feed serving ----------
const fmtWait = (s) => (s >= 7200 ? `${Math.round(s / 3600)} hours` : s >= 120 ? `${Math.round(s / 60)} minutes` : `${s} seconds`);
/** A plain-text answer that says WHY the feed is unavailable, with a status code that fits and machine-readable headers. */
function failureResponse(row, feed, ts) {
  const f = decodeFailure(row?.last_error);
  if (!f) return null;
  const d = describeFailure(f, feedKind(feed.path));
  const next = Number(row.next_attempt_at || 0);
  const wait = Math.max(30, next > ts ? next - ts : 900);
  const lines = [`${d.http} ${STATUS_TEXT[d.http] || 'Error'}: ${d.message}`, ''];
  if (f.status) lines.push(`Reddit reported: HTTP ${f.status}${f.detail ? ` (${f.detail})` : ''}`);
  lines.push(`Reason code: ${f.code}`, `Next check in about ${fmtWait(wait)}.`);
  return response(lines.join('\n'), d.http, { 'X-Feed-Error': f.code, ...(f.status ? { 'X-Feed-Error-Upstream': String(f.status) } : {}), 'Retry-After': String(wait) });
}
async function serveFeed(feed, request, env, ctx, cfg, window) {
  const db = env.FEEDS_DB;
  const ts = now();
  try { await touch(db, feed, ts); } catch { return response('Cache unavailable', 503); }
  const read = () => db.prepare('SELECT body, updated_at, next_attempt_at, upstream_headers, etag, last_error, fail_count FROM feed_cache WHERE feed_key=?1').bind(feed.key).first();
  let row;
  try { row = await read(); } catch { return response('Cache unavailable', 503); }
  const age = row?.body ? ts - Number(row.updated_at) : Infinity;

  if (age < window) return feedResponse(request, env, row, 'HIT');

  if (cfg.mode === 'snapshot') {   // no outbound Reddit calls: only serve what /ingest captured
    if (age < cfg.maxAge) return feedResponse(request, env, row, 'STALE');
    return failureResponse(row, feed, ts) || response('No snapshot captured yet for this feed', 404, { 'Retry-After': '900' });
  }

  const selfUrl = SELF_PLACEHOLDER;
  if (age < cfg.maxAge) {          // stale-while-revalidate within retention
    ctx.waitUntil(refresh(db, feed, env, cfg, selfUrl, window).catch(() => {}));
    return feedResponse(request, env, row, 'STALE');
  }
  if (row && Number(row.next_attempt_at) > ts) return failureResponse(row, feed, ts) || response('Upstream feed unavailable (backing off)', 502, { 'Retry-After': String(Number(row.next_attempt_at) - ts) });
  try {
    await refresh(db, feed, env, cfg, selfUrl, window);
    row = await read();
    if (row?.body && ts - Number(row.updated_at) < cfg.maxAge) return feedResponse(request, env, row, 'MISS');
    return response('Feed is being refreshed, retry shortly', 503, { 'Retry-After': '30' });
  } catch {
    const failed = await read().catch(() => null);
    return failureResponse(failed, feed, now()) || response('Upstream feed unavailable', 502, { 'Retry-After': '300' });
  }
}

// ---------- Part 2 hooks: capture endpoint + source list for a home-IP fetcher ----------
async function handleIngest(request, env, cfg) {
  if (request.method !== 'POST') return response('Method not allowed', 405, { Allow: 'POST' });
  if (!bearerOk(request, env.INGEST_TOKEN)) return response('Forbidden', 403);
  const text = await request.text();
  if (text.length > MAX_INGEST_BODY * 1.5) return response('Payload too large', 413);
  let p;
  try { p = JSON.parse(text); } catch { return response('Invalid JSON', 400); }
  const feed = resolveSource(p?.source);
  const status = Number(p?.status);
  if (!feed || !Number.isInteger(status) || status < 100 || status > 599) return response('Invalid source or status', 400);
  const body = typeof p.body === 'string' ? p.body : '';
  if (body.length > MAX_INGEST_BODY) return response('Body too large', 413);
  const ts = now();
  const fetchedAt = Math.min(ts, Math.max(ts - 86400, Number.parseInt(p.fetched_at, 10) || ts));
  const headers = pickHeaders(Object.entries(p.headers && typeof p.headers === 'object' ? p.headers : {}));
  const db = env.FEEDS_DB;
  const selfUrl = SELF_PLACEHOLDER;
  await touch(db, feed, ts);

  if (status === 304) {   // upstream confirmed "unchanged": just extend freshness
    await db.prepare(`UPDATE feed_cache SET updated_at=?1, last_error=NULL, fail_count=0 WHERE feed_key=?2 AND body != ''`).bind(fetchedAt, feed.key).run();   // keeps previously stored headers
    return json({ result: 'not_modified' });
  }
  if (status < 200 || status >= 300) {   // record the failure, keep serving the last good feed
    const failure = classifyUpstream({ status, body: body.slice(0, 4096) }, feedKind(feed.path));
    const prev = await db.prepare('SELECT fail_count FROM feed_cache WHERE feed_key=?1').bind(feed.key).first();
    const fails = Number(prev?.fail_count || 0) + 1;
    await db.prepare(`UPDATE feed_cache SET last_error=?1, fail_count=?2, next_attempt_at=?3 WHERE feed_key=?4`)
      .bind(encodeFailure(failure), fails, ts + backoffSeconds(fails, Number(headers['retry-after']), FAILURES[failure.code]?.floor), feed.key).run();
    return json({ result: 'error_recorded', status, reason: failure.code }, 202);
  }

  const hash = await sha256(body);
  const last = await db.prepare('SELECT body_hash FROM snapshots WHERE feed_key=?1 ORDER BY fetched_at DESC, id DESC LIMIT 1').bind(feed.key).first();
  const changed = last?.body_hash !== hash;
  if (changed) {
    await db.prepare(`INSERT INTO snapshots (feed_key, fetched_at, status, etag, last_modified, content_type, headers_json, body_hash, body) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9)`)
      .bind(feed.key, fetchedAt, status, headers.etag || null, headers['last-modified'] || null, headers['content-type'] || null, JSON.stringify(headers), hash, body).run();
    await db.prepare(`DELETE FROM snapshots WHERE feed_key=?1 AND id NOT IN (SELECT id FROM snapshots WHERE feed_key=?1 ORDER BY fetched_at DESC, id DESC LIMIT ?2)`).bind(feed.key, cfg.snapshotKeep).run();
  }
  let rss;
  try {
    rss = toRss(JSON.parse(body), feed.label, selfUrl, feed.webUrl, renderOpts(cfg));      // Reddit listing JSON: same parser as API mode
  } catch {                                                               // anything else: "page changed" items from history
    const { results } = await db.prepare('SELECT status, content_type, headers_json, body_hash, body, fetched_at FROM snapshots WHERE feed_key=?1 ORDER BY fetched_at DESC, id DESC LIMIT ?2').bind(feed.key, cfg.snapshotKeep).all();
    rss = snapshotsToRss(results, feed.label, selfUrl, feed.webUrl);
  }
  await db.prepare(`UPDATE feed_cache SET body=?1, updated_at=?2, last_error=NULL, fail_count=0, next_attempt_at=0, upstream_headers=?4, etag=?5 WHERE feed_key=?3`)
    .bind(rss, fetchedAt, feed.key, JSON.stringify(headers), await etagOf(rss)).run();
  return json({ result: changed ? 'stored' : 'unchanged', hash });
}
async function handleSources(request, env, cfg) {
  if (request.method !== 'GET') return response('Method not allowed', 405, { Allow: 'GET' });
  if (!bearerOk(request, env.INGEST_TOKEN)) return response('Forbidden', 403);
  const { results } = await env.FEEDS_DB.prepare(`SELECT web_url, updated_at, last_requested_at, fail_count, next_attempt_at FROM feed_cache WHERE web_url IS NOT NULL AND last_requested_at > ?1 ORDER BY updated_at ASC LIMIT 1000`).bind(now() - cfg.maxAge).all();
  return json({ sources: results });
}

// ---------- Cache clearing ----------
/**
 * POST /admin/purge?s=<reddit url>   clear ONE feed's cache
 * POST /admin/purge?all=1            clear EVERY feed's cache
 * add &snapshots=1 to also delete stored raw captures. Needs `Authorization: Bearer <ADMIN_TOKEN>`.
 * Clearing keeps the feed registered (so /sources still lists it) and resets backoff, so the next
 * request (api mode) or the next fetcher run (snapshot mode) rebuilds it.
 */
async function handlePurge(request, env, url) {
  if (request.method !== 'POST') return response('Method not allowed', 405, { Allow: 'POST' });
  if (!bearerOk(request, env.ADMIN_TOKEN)) return response('Forbidden', 403);
  const db = env.FEEDS_DB;
  const all = url.searchParams.get('all') === '1';
  const source = url.searchParams.get('s');
  if (all === Boolean(source)) return response('Provide exactly one of s=<reddit url> or all=1', 400);
  const withSnapshots = url.searchParams.get('snapshots') === '1';
  const reset = `UPDATE feed_cache SET body='', updated_at=0, etag=NULL, upstream_headers=NULL, last_error=NULL, fail_count=0, next_attempt_at=0, refresh_lock_until=0`;
  let feedsCleared, snapshotsDeleted = 0;
  if (all) {
    feedsCleared = (await db.prepare(`${reset} WHERE body != ''`).run()).meta.changes;
    if (withSnapshots) snapshotsDeleted = (await db.prepare('DELETE FROM snapshots').run()).meta.changes;
  } else {
    const feed = resolveSource(source);
    if (!feed) return response('Unsupported Reddit URL', 400);
    feedsCleared = (await db.prepare(`${reset} WHERE feed_key=?1`).bind(feed.key).run()).meta.changes;
    if (withSnapshots) snapshotsDeleted = (await db.prepare('DELETE FROM snapshots WHERE feed_key=?1').bind(feed.key).run()).meta.changes;
  }
  return json({ cleared: all ? 'all' : 'one', feeds: feedsCleared, snapshots: snapshotsDeleted });
}

// ---------- Entry points ----------
/** How this request is allowed in: 'IP allowlist', 'access token (key=)', or '' (refused). */
function authVia(request, url, env) {
  if (ipAllowed(request.headers.get('CF-Connecting-IP'), parseAllowlist(env.ALLOWED_IPS))) return 'IP allowlist';
  const t = env.FEED_TOKEN;   // optional alternative for cloud readers whose IPs you cannot allowlist
  return t && String(t).length >= 24 && safeEqual(url.searchParams.get('key'), t) ? 'access token (key=)' : '';
}
async function handleHealth(request, env, cfg, url, via) {
  const format = (url.searchParams.get('format') || '').toLowerCase();
  if (format === 'text') {                       // light check for uptime monitors: a database ping only
    const ok = await pingDb(env.FEEDS_DB);
    return response(ok ? 'ok' : 'database unreachable', ok ? 200 : 503);
  }
  const html = format === 'html' || (format !== 'json' && (request.headers.get('Accept') || '').includes('text/html'));
  const h = await collectHealth(env, cfg, { ip: request.headers.get('CF-Connecting-IP') || null, via });
  const status = h.status === 'error' ? 503 : 200;
  return html ? htmlResponse((nonce) => healthPage(h, nonce), status) : json(h, status);
}
const USAGE = `Unsupported or invalid feed path.

Accepted forms:
  /?s=https://www.reddit.com/r/NAME              same as /feed?s=...
  /feed?s=https://www.reddit.com/r/NAME          subreddit (also r/a+b, /top?t=week, /comments)
  /feed?s=https://www.reddit.com/u/NAME          user (also /user/NAME/comments)
  /feed?s=https://www.reddit.com/r/NAME/comments/ID/   one thread
  /feed?s=https://www.reddit.com/search?q=TERM   search
  /r/NAME, /u/NAME, /search?q=TERM               shortcuts for the same thing
Optional: &limit=1-100  &t=hour|day|week|month|year|all  &refresh=MINUTES`;
const ALLOWED_QUERY = new Set(['q', 'sort', 'limit', 't', 's', 'refresh', 'key', 'format']);

export default {
  async fetch(request, env, ctx) {
    if (request.url.length > 2048) return response('Request URI too long', 414);
    const url = new URL(request.url);
    const cfg = config(env);
    if (!env.FEEDS_DB) return response('D1 binding FEEDS_DB is missing', 503);

    // Machine endpoints authenticate with their own bearer token (a home fetcher has no fixed IP).
    if (url.pathname === '/ingest') return handleIngest(request, env, cfg).catch(() => response('Ingest failed', 500));
    if (url.pathname === '/admin/purge') return handlePurge(request, env, url).catch(() => response('Purge failed', 500));
    if (url.pathname === '/sources') return handleSources(request, env, cfg).catch(() => response('Unavailable', 503));

    const via = authVia(request, url, env);
    if (!via) return response('Forbidden', 403);
    if (request.method !== 'GET') return response('Method not allowed', 405, { Allow: 'GET' });
    if (url.pathname.length > 800 || [...url.searchParams.keys()].length > 10) return response('Request URI too long', 414);
    if ([...url.searchParams.keys()].some((n) => !ALLOWED_QUERY.has(n))) return response('Unsupported query parameter', 400);
    for (const n of ALLOWED_QUERY) if (url.searchParams.getAll(n).length > 1) return response('Duplicate query parameter', 400);
    if (url.pathname === '/health') return handleHealth(request, env, cfg, url, via).catch(() => response('Health check failed', 500));

    let feed = null;
    let source = null;
    const path = url.pathname.replace(/\/+$/, '');
    if (path === '/feed' || path === '') {   // /feed?s=...  or  /?s=...
      source = url.searchParams.get('s');
      if (!source && path === '') return htmlResponse((nonce) => landingPage({ origin: originOf(request, env), version: VERSION, cfg }, nonce));
      if (!source) return response(`Missing s= parameter.\n\n${USAGE}`, 400);
    } else if (url.pathname.startsWith('/s=')) {           // https://host/s=https://reddit.com/u/example
      try { source = decodeURIComponent(url.pathname.slice(3)); } catch { return response('Bad URL encoding', 400); }
    }
    if (source !== null) {
      feed = resolveSource(source, url.searchParams);
      if (!feed) return response(`Unsupported Reddit URL.\n\n${USAGE}`, 400);
    } else {
      feed = routeFeed(url);                                // legacy /r/x/.rss style paths
      // Convenience: a Reddit path appended to this host, e.g. /r/selfhosted, /u/example, /search?q=cats
      if (!feed && /^\/(?:r|u|user)\/|^\/search\/?$/.test(url.pathname)) feed = resolveSource(`https://www.reddit.com${url.pathname}`, url.searchParams);
      if (!feed) return response(USAGE, 404);
    }
    return serveFeed(feed, request, env, ctx, cfg, refreshWindow(cfg, url.searchParams.get('refresh')));
  },

  async scheduled(_event, env, ctx) {
    const cfg = config(env);
    const t = now();
    ctx.waitUntil(env.FEEDS_DB.batch([
      env.FEEDS_DB.prepare(`UPDATE feed_cache SET body='' WHERE body != '' AND updated_at < ?1 AND refresh_lock_until < ?2`).bind(t - cfg.maxAge, t),
      env.FEEDS_DB.prepare(`DELETE FROM feed_cache WHERE MAX(updated_at, last_requested_at) < ?1 AND refresh_lock_until < ?2`).bind(t - cfg.maxAge, t),
      env.FEEDS_DB.prepare('DELETE FROM snapshots WHERE fetched_at < ?1').bind(t - cfg.snapshotRetentionDays * 86400),
      env.FEEDS_DB.prepare('DELETE FROM api_call_budget WHERE called_at < ?1').bind(t - 86400)
    ]));
  }
};
