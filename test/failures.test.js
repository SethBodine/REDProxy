import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/index.js';
import { classifyUpstream, classifyError, encodeFailure, decodeFailure, describeFailure, feedKind } from '../src/errors.js';
import { makeDb } from './helpers/d1.js';

const INGEST = 'i'.repeat(32);
const ok = (n = 2) => Response.json({ kind: 'Listing', data: { children: Array.from({ length: n }, (_, i) => ({ kind: 't3', data: { name: `t3_${i}`, title: `Post ${i}`, author: 'a', permalink: `/r/x/comments/${i}/`, created_utc: 1700000000 } })) } });
const json = (status, body, headers = {}) => Response.json(body, { status, headers });

/** reddit(url: URL) => Response. The token endpoint answers automatically unless tokenStatus is set. */
function setup({ reddit, env = {}, tokenStatus = 200, creds = 'id' } = {}) {
  const db = makeDb();
  const calls = [];
  globalThis.fetch = async (u) => {
    const url = new URL(String(u));
    calls.push(url);
    if (url.pathname === '/api/v1/access_token') return tokenStatus === 200 ? Response.json({ access_token: 'tok', expires_in: 3600 }) : new Response('no', { status: tokenStatus });
    return reddit(url);
  };
  const pending = [];
  const ctx = { waitUntil: (p) => pending.push(p) };
  const full = { FEEDS_DB: db, ALLOWED_IPS: '203.0.113.9', REDDIT_CLIENT_ID: creds, REDDIT_CLIENT_SECRET: 'sec', REDDIT_USER_AGENT: 'web:t:1 (by u/t)', INGEST_TOKEN: INGEST, ...env };
  const get = async (path, ip = '203.0.113.9') => {
    const r = await worker.fetch(new Request(`https://rss.example${path}`, { headers: { 'CF-Connecting-IP': ip } }), full, ctx);
    await Promise.allSettled(pending.splice(0));
    return r;
  };
  const post = (body) => worker.fetch(new Request('https://rss.example/ingest', { method: 'POST', headers: { Authorization: `Bearer ${INGEST}`, 'CF-Connecting-IP': '198.51.100.1' }, body: JSON.stringify(body) }), full, ctx);
  const listing = () => calls.filter((u) => u.hostname === 'oauth.reddit.com' && !u.pathname.endsWith('/about.json'));
  return { db, get, post, calls, listing, env: full, ctx };
}
const feed = (u) => '/feed?s=' + encodeURIComponent(u);
const row = (t) => t.db.raw.prepare('SELECT * FROM feed_cache').get();

test('banned subreddit: 404 that says banned, headers for tools, long backoff, Reddit not asked again', async () => {
  const t = setup({ reddit: () => json(404, { reason: 'banned', message: 'Not Found', error: 404 }) });
  const r = await t.get(feed('https://reddit.com/r/gone'));
  assert.equal(r.status, 404);
  assert.equal(r.headers.get('x-feed-error'), 'banned');
  assert.equal(r.headers.get('x-feed-error-upstream'), '404');
  assert.ok(Number(r.headers.get('retry-after')) > 11 * 3600, 'a banned subreddit is rechecked in hours, not minutes');
  const body = await r.text();
  assert.match(body, /^404 Not Found: This subreddit has been banned by Reddit\./);
  assert.match(body, /Reddit reported: HTTP 404 \(reason: banned\)/);
  assert.match(body, /Reason code: banned/);
  const again = await t.get(feed('https://reddit.com/r/gone'));
  assert.equal(again.status, 404);
  assert.equal(again.headers.get('x-feed-error'), 'banned');
  assert.equal(t.listing().length, 1, 'no second request to Reddit while backing off');
  assert.equal(row(t).last_error, 'banned|404|reason: banned');
});

test('private, quarantined and unknown 403 reasons are told apart; odd reason strings are sanitised', async () => {
  const cases = [['private', 'private', /is private/], ['quarantined', 'quarantined', /quarantined/], ['gold_only', 'forbidden', /refused access/], ['gold|only\nx', 'forbidden', /refused access/]];
  for (const [reason, code, text] of cases) {
    const t = setup({ reddit: () => json(403, { reason, message: 'Forbidden', error: 403 }) });
    const r = await t.get(feed('https://reddit.com/r/x'));
    assert.equal(r.status, 403, reason);
    assert.equal(r.headers.get('x-feed-error'), code, reason);
    const body = await r.text();
    assert.match(body, text);
    assert.doesNotMatch(body, /\|/, 'stored separator never leaks into output');
    assert.equal(body.split('\n').filter((l) => /^Reddit reported/.test(l)).length, 1, 'one line only: no injection through the reason');
  }
  const priv = setup({ reddit: () => json(403, { reason: 'private' }) });
  await priv.get(feed('https://reddit.com/r/x'));
  assert.ok(row(priv).next_attempt_at - Date.now() / 1000 > 5 * 3600);
});

test('a subreddit that does not exist (Reddit redirects to a search) is a clear 404, not an "unexpected redirect"', async () => {
  const t = setup({ reddit: () => new Response(null, { status: 302, headers: { Location: 'https://oauth.reddit.com/subreddits/search.json?q=nosuch' } }) });
  const r = await t.get(feed('https://reddit.com/r/nosuch'));
  assert.equal(r.status, 404);
  assert.equal(r.headers.get('x-feed-error'), 'not_found');
  assert.match(await r.text(), /was not found/);
  const other = setup({ reddit: () => new Response(null, { status: 301, headers: { Location: 'https://example.net/' } }) });
  assert.equal((await other.get(feed('https://reddit.com/r/x'))).headers.get('x-feed-error'), 'redirected');
});

test('missing user: "suspended" when the profile says so; otherwise honestly "deleted or suspended, Reddit does not say which"', async () => {
  const mk = (about) => setup({ reddit: (u) => (u.pathname.endsWith('/about.json') ? about(u) : json(404, { message: 'Not Found', error: 404 })) });
  const susp = mk(() => json(200, { kind: 't2', data: { name: 'bad', is_suspended: true } }));
  const r1 = await susp.get(feed('https://reddit.com/u/bad'));
  assert.equal(r1.status, 404);
  assert.equal(r1.headers.get('x-feed-error'), 'suspended');
  assert.match(await r1.text(), /suspended by Reddit/);
  assert.equal(susp.calls.filter((u) => u.pathname === '/user/bad/about.json').length, 1);
  assert.equal(susp.db.raw.prepare('SELECT COUNT(*) n FROM api_call_budget').get().n, 2, 'the extra lookup is counted against the call budget');
  await susp.get(feed('https://reddit.com/u/bad'));
  assert.equal(susp.calls.filter((u) => u.pathname === '/user/bad/about.json').length, 1, 'the profile is not asked again while backing off');

  for (const about of [() => json(404, { message: 'Not Found' }), () => json(200, { data: { name: 'x', is_suspended: false } }), () => { throw new Error('network'); }]) {
    const t = mk(about);
    const r = await t.get(feed('https://reddit.com/u/gone'));
    assert.equal(r.status, 404);
    assert.equal(r.headers.get('x-feed-error'), 'not_found');
    assert.match(await r.text(), /deleted or suspended, or never existed; Reddit does not say which/);
  }
  const sub = setup({ reddit: () => json(404, { message: 'Not Found' }) });
  assert.doesNotMatch(await (await sub.get(feed('https://reddit.com/r/x'))).text(), /user/i, 'subreddit wording for subreddits');
});

test('temporary problems are 503 with a reason, and Retry-After from Reddit is honoured', async () => {
  const rl = setup({ reddit: () => new Response('slow down', { status: 429, headers: { 'Retry-After': '1200' } }) });
  const r1 = await rl.get(feed('https://reddit.com/r/x'));
  assert.equal(r1.status, 503);
  assert.equal(r1.headers.get('x-feed-error'), 'rate_limited');
  assert.ok(Number(r1.headers.get('retry-after')) >= 1100);
  const down = setup({ reddit: () => new Response('oops', { status: 500 }) });
  const r2 = await down.get(feed('https://reddit.com/r/x'));
  assert.equal(r2.status, 503);
  assert.equal(r2.headers.get('x-feed-error'), 'reddit_down');
  assert.ok(Number(r2.headers.get('retry-after')) <= 600, 'temporary errors are retried soon');
  const auth = setup({ reddit: () => ok(), tokenStatus: 401, creds: 'bad-creds-1' });
  const r3 = await auth.get(feed('https://reddit.com/r/x'));
  assert.equal(r3.status, 503);
  assert.equal(r3.headers.get('x-feed-error'), 'auth_failed');
  assert.match(await r3.text(), /operator needs to check the API credentials/);
  const shape = setup({ reddit: () => json(200, { message: 'weird' }) });
  assert.equal((await shape.get(feed('https://reddit.com/r/x'))).headers.get('x-feed-error'), 'unexpected');
});

test('call budget exhaustion says so (503) without counting as a feed failure', async () => {
  const t = setup({ reddit: () => ok(), env: { REDDIT_MAX_CALLS_PER_MINUTE: '1' }, creds: 'budget-creds' });
  assert.equal((await t.get(feed('https://reddit.com/r/a'))).status, 200);
  const r = await t.get(feed('https://reddit.com/r/b'));
  assert.equal(r.status, 503);
  assert.equal(r.headers.get('x-feed-error'), 'budget');
  assert.equal(t.db.raw.prepare("SELECT fail_count FROM feed_cache WHERE web_url LIKE '%/r/b/%'").get().fail_count, 0);
});

test('cached content keeps being served when Reddit starts refusing, with a header saying why', async () => {
  let banned = false;
  const t = setup({ reddit: () => (banned ? json(404, { reason: 'banned' }) : ok(3)), creds: 'stale-creds' });
  const s = feed('https://reddit.com/r/x');
  assert.equal((await t.get(s)).status, 200);
  t.db.raw.prepare('UPDATE feed_cache SET updated_at = updated_at - 4000').run();
  banned = true;
  await t.get(s);                                     // stale copy served; background refresh discovers the ban
  const r = await t.get(s);
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('x-feed-cache'), 'STALE');
  assert.equal(r.headers.get('x-feed-upstream-error'), 'banned');
  assert.match(await r.text(), /Post 2/);
});

test('recovery: when Reddit serves the feed again the error is cleared', async () => {
  let state = 'banned';
  const t = setup({ reddit: () => (state === 'banned' ? json(404, { reason: 'banned' }) : ok()), creds: 'recover-creds' });
  const s = feed('https://reddit.com/r/x');
  assert.equal((await t.get(s)).status, 404);
  state = 'fine';
  t.db.raw.prepare('UPDATE feed_cache SET next_attempt_at = 0').run();   // the backoff has elapsed
  const r = await t.get(s);
  assert.equal(r.status, 200);
  assert.equal(row(t).last_error, null);
  assert.equal(row(t).fail_count, 0);
});

test('status page and JSON explain failures: breakdown by reason, per-feed reason in words', async () => {
  const t = setup({ reddit: (u) => (u.pathname.includes('/r/priv') ? json(403, { reason: 'private' }) : u.pathname.includes('/r/ban') ? json(404, { reason: 'banned' }) : ok()), creds: 'health-creds' });
  for (const n of ['priv', 'ban', 'good']) await t.get(feed(`https://reddit.com/r/${n}`));
  const h = await (await t.get('/health')).json();
  assert.deepEqual(Object.fromEntries(h.failures.map((f) => [f.code, f.feeds])), { private: 1, banned: 1 });
  const banned = h.recent.find((r) => /ban/.test(r.webUrl));
  assert.equal(banned.failure.code, 'banned');
  assert.equal(banned.kind, 'subreddit');
  const html = await (await t.get('/health?format=html')).text();
  assert.match(html, /Why feeds are failing/);
  assert.match(html, /This subreddit has been banned by Reddit\./);
  assert.match(html, /private \(HTTP 403\)/);
});

test('snapshot mode: the fetcher reports what Reddit said; readers get the reason; backoff reaches /sources; recovery clears it', async () => {
  const t = setup({ reddit: () => ok(), env: { UPSTREAM_MODE: 'snapshot' } });
  const src = 'https://reddit.com/r/gone';
  assert.equal((await t.get(feed(src))).status, 404, 'registered, nothing captured yet');
  const res = await t.post({ source: src, status: 404, headers: {}, body: JSON.stringify({ reason: 'banned', message: 'Not Found', error: 404 }) });
  assert.equal(res.status, 202);
  assert.equal((await res.json()).reason, 'banned');
  const r = await t.get(feed(src));
  assert.equal(r.status, 404);
  assert.equal(r.headers.get('x-feed-error'), 'banned');
  const sources = await (await worker.fetch(new Request('https://rss.example/sources', { headers: { Authorization: `Bearer ${INGEST}` } }), t.env, t.ctx)).json();
  assert.ok(sources.sources[0].next_attempt_at - Date.now() / 1000 > 11 * 3600, 'the fetcher is told when to come back');
  const blocked = await t.post({ source: 'https://reddit.com/r/other', status: 403, headers: {}, body: '<html>blocked</html>' });
  assert.equal((await blocked.json()).reason, 'forbidden');
  assert.equal((await t.post({ source: src, status: 200, headers: {}, body: JSON.stringify({ kind: 'Listing', data: { children: [] } }) })).status, 200);
  assert.equal((await t.get(feed(src))).status, 200);
  assert.equal(t.db.raw.prepare("SELECT last_error FROM feed_cache WHERE web_url LIKE '%/r/gone/%'").get().last_error, null);
});

test('errors.js: round trip, decoding is strict, classification covers the Reddit shapes, kinds from paths', () => {
  const f = { code: 'banned', status: 404, detail: 'reason: banned' };
  assert.deepEqual(decodeFailure(encodeFailure(f)), f);
  assert.equal(decodeFailure('Reddit API returned 500'), null, 'legacy free-text errors are ignored');
  assert.equal(decodeFailure('nonsense|404|x'), null);
  assert.equal(decodeFailure(null), null);
  assert.deepEqual(decodeFailure('forbidden|403|a|b'), { code: 'forbidden', status: 403, detail: 'a|b' });
  assert.equal(classifyUpstream({ status: 404, body: 'not json' }, 'subreddit').code, 'not_found');
  assert.equal(classifyUpstream({ status: 403, body: '{"reason":"quarantined"}' }, 'subreddit').code, 'quarantined');
  assert.equal(classifyUpstream({ status: 403, body: '{"reason":"banned"}' }, 'subreddit').code, 'banned');
  assert.equal(classifyUpstream({ status: 451 }, 'user').code, 'legal_block');
  assert.equal(classifyUpstream({ status: 401 }, 'user').code, 'auth_failed');
  assert.equal(classifyUpstream({ status: 418 }, 'user').code, 'unexpected');
  assert.equal(classifyError(Object.assign(new Error('x'), { name: 'TimeoutError' })).code, 'reddit_down');
  assert.equal(classifyError(new Error('Reddit OAuth returned 401')).code, 'auth_failed');
  assert.deepEqual(['/user/a/submitted.json?l=1', '/r/a/new.json', '/comments/abc.json', '/search.json?q=x'].map(feedKind), ['user', 'subreddit', 'thread', 'search']);
  assert.equal(describeFailure({ code: 'not_found' }, 'thread').message, 'This thread was not found. It may have been deleted or removed, or never existed.');
  assert.equal(describeFailure({ code: 'who_knows' }).http, 502);
});

// ---- the cases reported from real Reddit: same event, different status codes, explanation in words ----
const REPORTED = [
  { name: '403 "This account has been banned"', status: 403, body: { message: 'This account has been banned', error: 403 }, path: 'u/bad', code: 'banned', says: /This user account has been banned by Reddit\./ },
  { name: '502 "r/x is banned"', status: 502, body: { message: 'r/gone is banned', error: 502 }, path: 'r/gone', code: 'banned', says: /This subreddit has been banned by Reddit\./ },
  { name: '404 "This user has deleted their account."', status: 404, body: { message: 'This user has deleted their account.', error: 404 }, path: 'u/old', code: 'deleted', says: /This user has deleted their account\./ },
  { name: '404 "This account has been banned"', status: 404, body: { message: 'This account has been banned', error: 404 }, path: 'u/bad2', code: 'banned', says: /This user account has been banned by Reddit\./ }
];
for (const c of REPORTED) {
  test(`reported from Reddit: ${c.name} -> ${c.code}, consistent answer and a long wait`, async () => {
    const t = setup({ reddit: () => json(c.status, c.body), creds: `rep-${c.path}` });
    const r = await t.get(feed(`https://reddit.com/${c.path}`));
    assert.equal(r.status, 404, 'we answer with one consistent code however Reddit varied it');
    assert.equal(r.headers.get('x-feed-error'), c.code);
    assert.equal(r.headers.get('x-feed-error-upstream'), String(c.status), "Reddit's own code stays visible");
    assert.ok(Number(r.headers.get('retry-after')) > 11 * 3600, 'gone for good: not re-asked in minutes');
    const body = await r.text();
    assert.match(body, c.says);
    assert.match(body, new RegExp(`Reddit reported: HTTP ${c.status}`));
    assert.equal(t.listing().length, 1);
    await t.get(feed(`https://reddit.com/${c.path}`));
    assert.equal(t.listing().length, 1, 'no second request to Reddit while waiting');
  });
}

test('the same words are understood whether Reddit sends JSON or plain text, and a user probe is skipped when Reddit already said why', async () => {
  const t = setup({ reddit: () => new Response('This account has been banned', { status: 403 }), creds: 'plain-text-creds' });
  const r = await t.get(feed('https://reddit.com/u/bad'));
  assert.equal(r.headers.get('x-feed-error'), 'banned');
  assert.equal(t.calls.filter((u) => u.pathname.endsWith('/about.json')).length, 0, 'no extra profile lookup needed');
});

test('a genuine Reddit outage is NOT mistaken for a ban: HTML or generic 502/503 stays temporary', async () => {
  for (const make of [
    () => new Response('<html><body><h1>502 Bad Gateway</h1><p>Our private network banned the request</p></body></html>', { status: 502 }),
    () => json(502, { message: 'Bad Gateway', error: 502 }),
    () => json(503, { message: 'Service Unavailable' })
  ]) {
    const t = setup({ reddit: make, creds: `outage-${Math.random()}` });
    const r = await t.get(feed('https://reddit.com/r/x'));
    assert.equal(r.status, 503);
    assert.equal(r.headers.get('x-feed-error'), 'reddit_down');
    assert.ok(Number(r.headers.get('retry-after')) <= 600, 'retried soon');
  }
});

test("Reddit's wording is sanitised: control characters, separators and markup never reach the response or the database", async () => {
  const t = setup({ reddit: () => json(404, { message: 'r/x is banned\r\nX-Injected: yes|<script>alert(1)</script>' }), creds: 'sanitise-creds' });
  const r = await t.get(feed('https://reddit.com/r/x'));
  assert.equal(r.headers.get('x-injected'), null);
  const body = await r.text();
  assert.equal(body.split('\n').filter((l) => /^Reddit reported/.test(l)).length, 1);
  assert.equal(r.headers.get('x-feed-error'), 'banned');
  const stored = row(t).last_error;
  assert.equal(stored.split('|').length, 3, 'exactly code|status|detail');
  assert.doesNotMatch(stored, /[\r\n]/);
});

test('status page shows the deleted and banned wording and counts them', async () => {
  const t = setup({ reddit: (u) => (u.pathname.includes('/user/old/') ? json(404, { message: 'This user has deleted their account.' }) : u.pathname.includes('/user/bad/') ? json(403, { message: 'This account has been banned' }) : ok()), creds: 'page-creds' });
  for (const n of ['u/old', 'u/bad', 'r/fine']) await t.get(feed(`https://reddit.com/${n}`));
  const h = await (await t.get('/health')).json();
  assert.deepEqual(Object.fromEntries(h.failures.map((f) => [f.code, f.feeds])), { deleted: 1, banned: 1 });
  const html = await (await t.get('/health?format=html')).text();
  assert.match(html, /This user has deleted their account\./);
  assert.match(html, /This user account has been banned by Reddit\./);
});
