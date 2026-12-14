import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/index.js';
import { makeDb } from './helpers/d1.js';

const TOKEN = 't'.repeat(32);
const INGEST = 'i'.repeat(32);
const listing = (n = 2, extra = {}) => ({ kind: 'Listing', data: { children: Array.from({ length: n }, (_, i) => ({ kind: 't3', data: { id: `p${i}`, name: `t3_p${i}`, title: `Post ${i} & <b>`, author: 'a', permalink: `/r/x/comments/p${i}/`, created_utc: 1700000000 + i, selftext: 'hello\u0001 ]]> world', subreddit: 'x', score: 5, num_comments: 2, ...extra } })) } });

function setup({ env = {}, reddit } = {}) {
  const db = makeDb();
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push(String(url));
    if (new URL(String(url)).pathname === '/api/v1/access_token') return Response.json({ access_token: 'tok', expires_in: 3600 });
    return reddit ? reddit(String(url)) : Response.json(listing());
  };
  const pending = [];
  const ctx = { waitUntil: (p) => pending.push(p) };
  const fullEnv = { FEEDS_DB: db, ALLOWED_IPS: '203.0.113.9', REDDIT_CLIENT_ID: 'id', REDDIT_CLIENT_SECRET: 'sec', INGEST_TOKEN: INGEST, ...env };
  const get = async (path, { ip = '203.0.113.9', headers = {} } = {}) => {
    const res = await worker.fetch(new Request(`https://rss.example${path}`, { headers: { 'CF-Connecting-IP': ip, ...headers } }), fullEnv, ctx);
    await Promise.allSettled(pending.splice(0));
    return res;
  };
  const post = async (path, body, auth = `Bearer ${INGEST}`) => {
    const res = await worker.fetch(new Request(`https://rss.example${path}`, { method: 'POST', headers: { Authorization: auth, 'CF-Connecting-IP': '198.51.100.1' }, body: JSON.stringify(body) }), fullEnv, ctx);
    return res;
  };
  const hostOf = (u) => { try { return new URL(u).hostname; } catch { return ''; } };
  const listingCalls = () => calls.filter((c) => hostOf(c) === 'oauth.reddit.com');
  return { db, get, post, calls, listingCalls, env: fullEnv, ctx };
}

test('?s= builds a feed from a Reddit URL, then serves from cache', async () => {
  const t = setup();
  const r1 = await t.get('/feed?s=' + encodeURIComponent('https://reddit.com/u/Example'));
  assert.equal(r1.status, 200);
  assert.match(r1.headers.get('content-type'), /rss\+xml/);
  const xml = await r1.text();
  assert.match(xml, /Post 0 &amp; &lt;b&gt;/);
  assert.doesNotMatch(xml, /\u0001/);
  assert.doesNotMatch(xml, /\]\]> world/);
  assert.equal(t.listingCalls().length, 1);
  assert.match(t.listingCalls()[0], /oauth\.reddit\.com\/user\/example\/submitted\.json/);
  const r2 = await t.get('/feed?s=' + encodeURIComponent('https://old.reddit.com/user/example/'));
  assert.equal(r2.headers.get('x-feed-cache'), 'HIT');
  assert.equal(t.listingCalls().length, 1, 'different spellings of the same feed must share one upstream call');
  const r3 = await t.get('/user/example/.rss');
  assert.equal(r3.headers.get('x-feed-cache'), 'HIT');
});

test('/s=<url> path form works', async () => {
  const t = setup();
  const r = await t.get('/s=' + encodeURIComponent('https://reddit.com/r/selfhosted/top?t=week'));
  assert.equal(r.status, 200);
  assert.match(t.listingCalls()[0], /\/r\/selfhosted\/top\.json\?limit=25&t=week/);
});

test('rejects non-Reddit and malformed sources without any upstream call', async () => {
  const t = setup();
  for (const s of ['https://evil.example/r/x', 'https://reddit.com.evil.example/r/x', 'file:///etc/passwd', 'https://reddit.com/r/x/top?t=bogus']) {
    assert.equal((await t.get('/feed?s=' + encodeURIComponent(s))).status, 400, s);
  }
  assert.equal((await t.get('/feed')).status, 400);
  assert.equal(t.calls.length, 0);
});

test('access: IP allowlist, optional token, weak token rejected', async () => {
  const s = '/feed?s=' + encodeURIComponent('https://reddit.com/r/x');
  let t = setup();
  assert.equal((await t.get(s, { ip: '192.0.2.1' })).status, 403);
  t = setup({ env: { FEED_TOKEN: TOKEN } });
  assert.equal((await t.get(s, { ip: '192.0.2.1' })).status, 403);
  assert.equal((await t.get(s + '&key=' + TOKEN, { ip: '192.0.2.1' })).status, 200);
  assert.equal((await t.get(s + '&key=wrong', { ip: '192.0.2.2' })).status, 403);
  t = setup({ env: { FEED_TOKEN: 'short' } });
  assert.equal((await t.get(s + '&key=short', { ip: '192.0.2.1' })).status, 403);
});

test('failed refresh enters backoff and stops calling Reddit', async () => {
  const t = setup({ reddit: () => new Response('nope', { status: 500 }) });
  const s = '/feed?s=' + encodeURIComponent('https://reddit.com/r/broken');
  const first = await t.get(s);
  assert.equal(first.status, 503, 'a Reddit server error is temporary: 503, not a permanent-looking 404');
  assert.equal(first.headers.get('x-feed-error'), 'reddit_down');
  assert.equal(t.listingCalls().length, 1);
  const r = await t.get(s);
  assert.equal(r.status, 503);
  assert.equal(r.headers.get('x-feed-error'), 'reddit_down');
  assert.ok(Number(r.headers.get('retry-after')) > 0);
  assert.equal(t.listingCalls().length, 1, 'must not hit Reddit again while backing off');
  const row = t.db.raw.prepare('SELECT fail_count, next_attempt_at FROM feed_cache').get();
  assert.equal(row.fail_count, 1);
  assert.ok(row.next_attempt_at > Date.now() / 1000);
});

test('429 Retry-After is honoured in the backoff', async () => {
  const t = setup({ reddit: () => new Response('slow down', { status: 429, headers: { 'Retry-After': '1200' } }) });
  await t.get('/feed?s=' + encodeURIComponent('https://reddit.com/r/busy'));
  const row = t.db.raw.prepare('SELECT next_attempt_at FROM feed_cache').get();
  assert.ok(row.next_attempt_at - Date.now() / 1000 > 1100);
});

test('stale cache is served while it revalidates; an error body never replaces a good cache', async () => {
  let mode = 'ok';
  const t = setup({ reddit: () => mode === 'ok' ? Response.json(listing(3)) : Response.json({ message: 'Forbidden', error: 403 }) });
  const s = '/feed?s=' + encodeURIComponent('https://reddit.com/r/x');
  await t.get(s);
  const good = t.db.raw.prepare('SELECT body FROM feed_cache').get().body;
  t.db.raw.prepare('UPDATE feed_cache SET updated_at = updated_at - 4000').run();
  mode = 'bad';
  const r = await t.get(s);
  assert.equal(r.headers.get('x-feed-cache'), 'STALE');
  assert.equal(t.listingCalls().length, 2);
  assert.equal(t.db.raw.prepare('SELECT body FROM feed_cache').get().body, good, 'good body preserved');
  assert.equal(t.db.raw.prepare('SELECT fail_count FROM feed_cache').get().fail_count, 1);
});

test('rows older than 24h are not served as cache', async () => {
  const t = setup();
  const s = '/feed?s=' + encodeURIComponent('https://reddit.com/r/x');
  await t.get(s);
  t.db.raw.prepare('UPDATE feed_cache SET updated_at = updated_at - 90000').run();
  const r = await t.get(s);
  assert.equal(r.headers.get('x-feed-cache'), 'MISS');
  assert.equal(t.listingCalls().length, 2);
});

test('?refresh= can lengthen the window but is clamped to the floor (15 min) on the low end', async () => {
  const s = '/feed?s=' + encodeURIComponent('https://reddit.com/r/x');
  const aged = async (secs, query) => {
    const t = setup();
    await t.get(s);
    t.db.raw.prepare('UPDATE feed_cache SET updated_at = updated_at - ?').run(secs);
    return (await t.get(s + query)).headers.get('x-feed-cache');
  };
  assert.equal(await aged(1000, ''), 'HIT');            // 17 min old, default window is 60 min
  assert.equal(await aged(1000, '&refresh=1'), 'STALE'); // 1 min requested -> clamped to 15 min floor, so stale
  assert.equal(await aged(600, '&refresh=1'), 'HIT');    // 10 min old is inside the 15 min floor
  assert.equal(await aged(4000, ''), 'STALE');           // 67 min old, default window 60 min
  assert.equal(await aged(4000, '&refresh=120'), 'HIT'); // longer window honoured
});

test('per-minute call budget stops bursts across many feeds', async () => {
  const t = setup({ env: { REDDIT_MAX_CALLS_PER_MINUTE: '2' } });
  const statuses = [];
  for (const n of ['a', 'b', 'c', 'd']) statuses.push((await t.get('/feed?s=' + encodeURIComponent(`https://reddit.com/r/${n}`))).status);
  assert.deepEqual(statuses.slice(0, 2), [200, 200]);
  assert.equal(t.listingCalls().length, 2, 'budget must cap upstream calls');
  assert.ok(statuses.slice(2).every((s) => s >= 500));
});

test('If-Modified-Since returns 304', async () => {
  const t = setup();
  const s = '/feed?s=' + encodeURIComponent('https://reddit.com/r/x');
  const r1 = await t.get(s);
  const r2 = await t.get(s, { headers: { 'If-Modified-Since': r1.headers.get('last-modified') } });
  assert.equal(r2.status, 304);
});

test('ingest: auth required, listing JSON becomes a feed in snapshot mode with no upstream calls', async () => {
  const t = setup({ env: { UPSTREAM_MODE: 'snapshot' } });
  const src = 'https://reddit.com/r/x';
  const payload = { source: src, status: 200, headers: { etag: '"abc"', 'content-type': 'application/json', 'set-cookie': 'secret' }, body: JSON.stringify(listing(2)) };
  assert.equal((await t.post('/ingest', payload, 'Bearer wrong')).status, 403);
  assert.equal((await t.get('/feed?s=' + encodeURIComponent(src))).status, 404);   // registered, nothing captured yet
  const res = await t.post('/ingest', payload);
  assert.equal(res.status, 200);
  assert.equal((await res.json()).result, 'stored');
  const feed = await t.get('/feed?s=' + encodeURIComponent(src));
  assert.equal(feed.status, 200);
  assert.match(await feed.text(), /Post 1/);
  assert.equal(t.calls.length, 0, 'snapshot mode never calls Reddit');
  const snap = t.db.raw.prepare('SELECT headers_json, etag FROM snapshots').get();
  assert.equal(snap.etag, '"abc"');
  assert.doesNotMatch(snap.headers_json, /set-cookie/i, 'only whitelisted headers are stored');
  assert.equal((await (await t.post('/ingest', payload)).json()).result, 'unchanged');
  assert.equal(t.db.raw.prepare('SELECT COUNT(*) n FROM snapshots').get().n, 1);
});

test('ingest: non-listing bodies become "page changed" items; failures keep the last good feed', async () => {
  const t = setup({ env: { UPSTREAM_MODE: 'snapshot' } });
  const src = 'https://reddit.com/r/x';
  for (const html of ['<html><script>x()</script><p>v1 &amp; stuff</p></html>', '<html><p>v2</p></html>']) {
    assert.equal((await t.post('/ingest', { source: src, status: 200, headers: { 'content-type': 'text/html' }, body: html })).status, 200);
  }
  let xml = await (await t.get('/feed?s=' + encodeURIComponent(src))).text();
  assert.equal((xml.match(/<item>/g) || []).length, 2);
  assert.doesNotMatch(xml, /x\(\)/);
  const before = t.db.raw.prepare('SELECT body FROM feed_cache').get().body;
  assert.equal((await t.post('/ingest', { source: src, status: 403, headers: {}, body: 'blocked' })).status, 202);
  assert.equal(t.db.raw.prepare('SELECT body FROM feed_cache').get().body, before);
  assert.equal((await t.post('/ingest', { source: src, status: 304, headers: {}, body: '' })).status, 200);
});

test('ingest validates input and enforces snapshot retention', async () => {
  const t = setup({ env: { SNAPSHOT_KEEP: '3' } });
  const src = 'https://reddit.com/r/x';
  assert.equal((await t.post('/ingest', { source: 'https://evil.example/', status: 200, body: '{}' })).status, 400);
  assert.equal((await t.post('/ingest', { source: src, status: 'x', body: '{}' })).status, 400);
  assert.equal((await t.post('/ingest', { source: src, status: 200, body: 'x'.repeat(1_100_000) })).status, 413);
  for (let i = 0; i < 6; i++) await t.post('/ingest', { source: src, status: 200, headers: {}, body: JSON.stringify(listing(1, { title: `v${i}` })) });
  assert.equal(t.db.raw.prepare('SELECT COUNT(*) n FROM snapshots').get().n, 3);
  const noToken = setup({ env: { INGEST_TOKEN: undefined } });
  assert.equal((await noToken.post('/ingest', { source: src, status: 200, body: '{}' })).status, 403, 'unset token fails closed');
});

test('/sources lists requested feeds for the home fetcher (token only)', async () => {
  const t = setup({ env: { UPSTREAM_MODE: 'snapshot' } });
  await t.get('/feed?s=' + encodeURIComponent('https://reddit.com/r/one'));
  await t.get('/feed?s=' + encodeURIComponent('https://reddit.com/u/two'));
  const res = await worker.fetch(new Request('https://rss.example/sources', { headers: { Authorization: `Bearer ${INGEST}` } }), t.env, t.ctx);
  const { sources } = await res.json();
  assert.deepEqual(sources.map((s) => s.web_url).sort(), ['https://www.reddit.com/r/one/new/', 'https://www.reddit.com/user/two/']);
  const denied = await worker.fetch(new Request('https://rss.example/sources'), t.env, t.ctx);
  assert.equal(denied.status, 403);
});

test('scheduled cleanup expires old cache bodies, idle feeds and old snapshots', async () => {
  const t = setup();
  await t.get('/feed?s=' + encodeURIComponent('https://reddit.com/r/x'));
  await t.get('/feed?s=' + encodeURIComponent('https://reddit.com/r/y'));
  const old = Math.floor(Date.now() / 1000) - 90000;
  t.db.raw.prepare("UPDATE feed_cache SET updated_at=?, last_requested_at=? WHERE web_url LIKE '%/r/y/%'").run(old, old);
  t.db.raw.prepare("UPDATE feed_cache SET updated_at=? WHERE web_url LIKE '%/r/x/%'").run(old);
  await worker.scheduled({}, t.env, t.ctx);
  const rows = t.db.raw.prepare('SELECT web_url, body FROM feed_cache').all();
  assert.equal(rows.length, 1, 'idle feed row removed');
  assert.equal(rows[0].body, '', 'expired body blanked but registry kept while still requested');
});

// ---------- credentials, header reflection, cache clearing ----------
const ADMIN = 'a'.repeat(32);

test('credentials come only from env: without them the Worker never calls Reddit and leaks nothing', async () => {
  const t = setup({ env: { REDDIT_CLIENT_ID: undefined, REDDIT_CLIENT_SECRET: undefined } });
  const r = await t.get('/feed?s=' + encodeURIComponent('https://reddit.com/r/x'));
  assert.equal(r.status, 503);
  assert.equal(r.headers.get('x-feed-error'), 'auth_failed');
  assert.equal(t.calls.length, 0, 'no outbound request without configured secrets');
  assert.doesNotMatch(await r.text(), /secret|client/i);
});

test('secrets are sent to Reddit as Basic auth only, and never appear in responses or cached bodies', async () => {
  const t = setup({ env: { REDDIT_CLIENT_ID: 'my-client-id-123', REDDIT_CLIENT_SECRET: 'my-client-secret-456' } });
  let seenAuth;
  const orig = globalThis.fetch;
  globalThis.fetch = async (url, init) => { if (new URL(String(url)).pathname === '/api/v1/access_token') seenAuth = init.headers.Authorization; return orig(url, init); };
  const r = await t.get('/feed?s=' + encodeURIComponent('https://reddit.com/r/x'));
  assert.equal(seenAuth, `Basic ${btoa('my-client-id-123:my-client-secret-456')}`);
  const everything = JSON.stringify([...r.headers]) + await r.text() + JSON.stringify(t.db.raw.prepare('SELECT * FROM feed_cache').all());
  assert.doesNotMatch(everything, /my-client-secret-456|my-client-id-123|tok/);
});

test('reflects Reddit headers: Last-Modified/ETag/Date/rate limits, with our own ETag and 304 support', async () => {
  const t = setup({ reddit: () => Response.json(listing(), { headers: { 'Last-Modified': 'Tue, 01 Dec 2026 10:00:00 GMT', ETag: '"reddit-etag"', Date: 'Sat, 12 Dec 2026 01:00:00 GMT', 'X-Ratelimit-Remaining': '97.0', 'Set-Cookie': 'session=abc', 'X-Evil': 'x' } }) });
  const s = '/feed?s=' + encodeURIComponent('https://reddit.com/r/x');
  const r = await t.get(s);
  assert.equal(r.headers.get('last-modified'), 'Tue, 01 Dec 2026 10:00:00 GMT');
  assert.equal(r.headers.get('x-upstream-last-modified'), 'Tue, 01 Dec 2026 10:00:00 GMT');
  assert.equal(r.headers.get('x-upstream-etag'), '"reddit-etag"');
  assert.equal(r.headers.get('x-upstream-date'), 'Sat, 12 Dec 2026 01:00:00 GMT');
  assert.equal(r.headers.get('x-upstream-x-ratelimit-remaining'), '97.0');
  assert.equal(r.headers.get('set-cookie'), null);
  assert.equal(r.headers.get('x-evil'), null);
  assert.equal(r.headers.get('x-upstream-x-evil'), null);
  const etag = r.headers.get('etag');
  assert.match(etag, /^"[0-9a-f]{32}"$/);
  assert.notEqual(etag, '"reddit-etag"', 'our ETag describes our transformed body');
  assert.equal((await t.get(s, { headers: { 'If-None-Match': etag } })).status, 304);
  assert.equal((await t.get(s, { headers: { 'If-None-Match': '"other"' } })).status, 200);
});

test('falls back to our fetch time for Last-Modified when Reddit sends none', async () => {
  const t = setup();
  const r = await t.get('/feed?s=' + encodeURIComponent('https://reddit.com/r/x'));
  assert.equal(r.headers.get('x-upstream-last-modified'), null);
  const lm = Date.parse(r.headers.get('last-modified'));
  assert.ok(Math.abs(lm - Date.now()) < 5000);
  assert.ok(r.headers.get('x-feed-fetched-at'));
});

test('ingested captures reflect the headers the fetcher saw', async () => {
  const t = setup({ env: { UPSTREAM_MODE: 'snapshot' } });
  const src = 'https://reddit.com/r/x';
  await t.post('/ingest', { source: src, status: 200, headers: { etag: '"snap-etag"', 'last-modified': 'Mon, 30 Nov 2026 09:00:00 GMT', date: 'Sat, 12 Dec 2026 02:00:00 GMT' }, body: JSON.stringify(listing()) });
  const r = await t.get('/feed?s=' + encodeURIComponent(src));
  assert.equal(r.headers.get('last-modified'), 'Mon, 30 Nov 2026 09:00:00 GMT');
  assert.equal(r.headers.get('x-upstream-etag'), '"snap-etag"');
});

const purge = (t, query, token = ADMIN, method = 'POST') =>
  worker.fetch(new Request(`https://rss.example/admin/purge${query}`, { method, headers: { Authorization: `Bearer ${token}`, 'CF-Connecting-IP': '198.51.100.1' } }), t.env, t.ctx);

test('purge ?s= clears exactly one feed, resets backoff, and the next request rebuilds it', async () => {
  const t = setup({ env: { ADMIN_TOKEN: ADMIN } });
  const a = 'https://reddit.com/r/aaa', b = 'https://reddit.com/r/bbb';
  await t.get('/feed?s=' + encodeURIComponent(a));
  await t.get('/feed?s=' + encodeURIComponent(b));
  assert.equal(t.listingCalls().length, 2);
  t.db.raw.prepare("UPDATE feed_cache SET fail_count=3, next_attempt_at=99999999999 WHERE web_url LIKE '%/r/aaa/%'").run();
  const res = await purge(t, '?s=' + encodeURIComponent(a + '/'));    // different spelling, same feed
  assert.deepEqual(await res.json(), { cleared: 'one', feeds: 1, snapshots: 0 });
  const rows = Object.fromEntries(t.db.raw.prepare('SELECT web_url, body, fail_count, next_attempt_at, etag, upstream_headers FROM feed_cache').all().map((r) => [r.web_url, r]));
  const ra = rows['https://www.reddit.com/r/aaa/new/'], rb = rows['https://www.reddit.com/r/bbb/new/'];
  assert.equal(ra.body, ''); assert.equal(ra.fail_count, 0); assert.equal(ra.next_attempt_at, 0); assert.equal(ra.etag, null);
  assert.notEqual(rb.body, '', 'other feeds untouched');
  assert.equal((await t.get('/feed?s=' + encodeURIComponent(b))).headers.get('x-feed-cache'), 'HIT');
  assert.equal((await t.get('/feed?s=' + encodeURIComponent(a))).headers.get('x-feed-cache'), 'MISS');
  assert.equal(t.listingCalls().length, 3, 'only the purged feed was refetched');
});

test('purge all=1 clears every feed; snapshots=1 also deletes captures; auth and params enforced', async () => {
  const t = setup({ env: { ADMIN_TOKEN: ADMIN } });
  for (const n of ['a', 'b', 'c']) await t.get('/feed?s=' + encodeURIComponent(`https://reddit.com/r/${n}`));
  await t.post('/ingest', { source: 'https://reddit.com/r/a', status: 200, headers: {}, body: JSON.stringify(listing()) });
  assert.equal((await purge(t, '?all=1', 'wrong')).status, 403);
  assert.equal((await purge(t, '?all=1', ADMIN, 'GET')).status, 405);
  assert.equal((await purge(t, '')).status, 400);
  assert.equal((await purge(t, '?all=1&s=' + encodeURIComponent('https://reddit.com/r/a'))).status, 400, 'ambiguous request refused');
  assert.equal((await purge(t, '?s=' + encodeURIComponent('https://evil.example/r/a'))).status, 400);
  assert.equal(t.db.raw.prepare("SELECT COUNT(*) n FROM feed_cache WHERE body != ''").get().n, 3, 'nothing cleared by rejected requests');
  const res = await (await purge(t, '?all=1')).json();
  assert.equal(res.feeds, 3);
  assert.equal(t.db.raw.prepare("SELECT COUNT(*) n FROM feed_cache WHERE body != ''").get().n, 0);
  assert.equal(t.db.raw.prepare('SELECT COUNT(*) n FROM snapshots').get().n, 1, 'snapshots kept by default');
  assert.equal(t.db.raw.prepare('SELECT COUNT(*) n FROM feed_cache').get().n, 3, 'feeds stay registered');
  assert.equal((await (await purge(t, '?all=1&snapshots=1')).json()).snapshots, 1);
  assert.equal(t.db.raw.prepare('SELECT COUNT(*) n FROM snapshots').get().n, 0);
});

test('purge fails closed when ADMIN_TOKEN is unset or weak', async () => {
  for (const tok of [undefined, 'short']) {
    const t = setup({ env: { ADMIN_TOKEN: tok } });
    assert.equal((await purge(t, '?all=1', tok || '')).status, 403);
  }
});

test('shortcut paths and trailing slashes work; unknown paths get a helpful 404', async () => {
  const t = setup();
  assert.equal((await t.get('/r/selfhosted')).status, 200);
  assert.match(t.listingCalls()[0], /\/r\/selfhosted\/new\.json/);
  assert.equal((await t.get('/u/Example')).status, 200);
  assert.match(t.listingCalls()[1], /\/user\/example\/submitted\.json/);
  assert.equal((await t.get('/search?q=cats&sort=top')).status, 200);
  assert.match(t.listingCalls()[2], /\/search\.json\?q=cats&sort=top/);
  assert.equal((await t.get('/feed/?s=' + encodeURIComponent('https://reddit.com/r/x'))).status, 200);
  const bad = await t.get('/nonsense');
  assert.equal(bad.status, 404);
  assert.match(await bad.text(), /Accepted forms:[\s\S]*\/feed\?s=/);
  const badSource = await t.get('/feed?s=' + encodeURIComponent('https://evil.example/r/x'));
  assert.equal(badSource.status, 400);
  assert.match(await badSource.text(), /Accepted forms/);
  assert.equal(t.listingCalls().length, 4);
});

test('root path /?s=<url> works like /feed?s=<url>; bare / explains usage', async () => {
  const t = setup();
  const r = await t.get('/?s=' + encodeURIComponent('https://www.reddit.com/r/TessaFowler/'));
  assert.equal(r.status, 200);
  assert.match(t.listingCalls()[0], /\/r\/tessafowler\/new\.json/);
  const bare = await t.get('/');
  assert.equal(bare.status, 200);                                   // bare / is now the landing page
  assert.match(bare.headers.get('content-type'), /text\/html/);
  const noSource = await t.get('/feed');
  assert.equal(noSource.status, 400);
  assert.match(await noSource.text(), /Accepted forms/);
});

test('atom:link rel=self echoes the exact requested URL (validator-friendly), never the token, and is not cached', async () => {
  const t = setup({ env: { FEED_TOKEN: TOKEN } });
  const selfOf = (xml) => xml.match(/<atom:link href="([^"]*)" rel="self"/)[1];
  // two different spellings of the same feed, same cache row, each gets its own URL back
  const a = '/feed?s=https%3A//www.reddit.com/r/Killtony/';
  const b = '/r/killtony';
  const xa = await (await t.get(a)).text();
  assert.equal(selfOf(xa), 'https://rss.example' + a);
  const xb = await (await t.get(b)).text();
  assert.equal(selfOf(xb), 'https://rss.example' + b);
  assert.equal(t.listingCalls().length, 1, 'still one upstream call');
  const stored = t.db.raw.prepare("SELECT body FROM feed_cache WHERE body != ''").get().body;
  assert.doesNotMatch(stored, /rss\.example/, 'cached body holds a placeholder, not a request URL');
  // token users: key= removed from the self link and from the body entirely
  const xk = await (await t.get(a + '&key=' + TOKEN, { ip: '192.0.2.50' })).text();
  assert.equal(selfOf(xk), 'https://rss.example' + a);
  assert.ok(!xk.includes(TOKEN), 'token never appears in the feed body');
  // & in the query is escaped for XML
  const xq = await (await t.get('/feed?s=' + encodeURIComponent('https://reddit.com/r/Killtony') + '&limit=5')).text();
  assert.match(selfOf(xq), /&amp;limit=5$/);
});

test('FEED_BASE_URL overrides the origin in the self link', async () => {
  const t = setup({ env: { FEED_BASE_URL: 'https://red.example.org' } });
  const xml = await (await t.get('/r/killtony')).text();
  assert.match(xml, /rel="self"/);
  assert.match(xml, /<atom:link href="https:\/\/red\.example\.org\/r\/killtony"/);
});

test('feeds cached by an older version (self link already baked in) are corrected at serve time', async () => {
  const t = setup();
  const s = '/feed?s=' + encodeURIComponent('https://reddit.com/r/x');
  await t.get(s);
  const legacy = t.db.raw.prepare("SELECT body FROM feed_cache WHERE body != ''").get().body
    .replace(/(<atom:link href=")[^"]*(" rel="self")/, '$1https://old.example/feed?s=OLD$2');
  assert.match(legacy, /old\.example/);
  t.db.raw.prepare('UPDATE feed_cache SET body = ?').run(legacy);
  const res = await t.get(s + '&limit=25');   // fresh cache hit, served from the stale-format body
  const xml = await res.text();
  assert.equal(res.headers.get('x-feed-cache'), 'HIT');
  assert.doesNotMatch(xml, /old\.example/);
  assert.match(xml, /<atom:link href="https:\/\/rss\.example\/feed\?s=https%3A%2F%2Freddit\.com%2Fr%2Fx&amp;limit=25" rel="self"/);
});

test('URLs containing $ patterns are inserted literally in the self link', async () => {
  const t = setup();
  const xml = await (await t.get('/feed?s=' + encodeURIComponent('https://reddit.com/r/x') + "&limit=5&refresh=$&")).text();
  assert.match(xml, /rel="self"/);
  assert.doesNotMatch(xml, /<atom:link href="[^"]*\$`/);
});
