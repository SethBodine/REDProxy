import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import worker from '../src/index.js';
import { VERSION } from '../src/version.js';
import { toRss } from '../src/feed.js';
import { config } from '../src/config.js';
import { makeDb } from './helpers/d1.js';

const TOKEN = 't'.repeat(32);
const listing = (n = 2) => ({ kind: 'Listing', data: { children: Array.from({ length: n }, (_, i) => ({ kind: 't3', data: { id: `p${i}`, name: `t3_p${i}`, title: `Post ${i}`, author: 'a', permalink: `/r/x/comments/p${i}/`, created_utc: 1700000000, selftext: 'hi' } })) } });

function setup({ env = {}, dbOpts } = {}) {
  const db = makeDb(dbOpts);
  globalThis.fetch = async (url) => (new URL(String(url)).pathname === '/api/v1/access_token' ? Response.json({ access_token: 'tok', expires_in: 3600 }) : Response.json(listing()));
  const pending = [];
  const ctx = { waitUntil: (p) => pending.push(p) };
  const full = { FEEDS_DB: db, ALLOWED_IPS: '203.0.113.9', REDDIT_CLIENT_ID: 'id', REDDIT_CLIENT_SECRET: 'sec', REDDIT_USER_AGENT: 'web:test:1 (by u/t)', ...env };
  const get = async (path, { ip = '203.0.113.9', headers = {} } = {}) => {
    const r = await worker.fetch(new Request(`https://rss.example${path}`, { headers: { 'CF-Connecting-IP': ip, ...headers } }), full, ctx);
    await Promise.allSettled(pending.splice(0));
    return r;
  };
  return { db, get, env: full };
}
const feed = (u) => '/feed?s=' + encodeURIComponent(u);
const nonceOf = (res) => res.headers.get('content-security-policy').match(/'nonce-([a-f0-9]+)'/)[1];

// ---------- post text limit ----------
const textPost = (selftext, opts) => toRss({ data: { children: [{ kind: 't3', data: { name: 't3_t', title: 'T', permalink: '/r/x/comments/t/', selftext } }] } }, 'L', 'https://s.example/f', '', opts);
test('text: default 4096 characters, then an ellipsis and a note; exactly-at-limit text is untouched', () => {
  const long = textPost('a'.repeat(10000));
  assert.ok(long.includes(`<p>${'a'.repeat(4096)}\u2026</p>`));
  assert.doesNotMatch(long, /a{4097}/);
  assert.match(long, /Text shortened to 4096 characters/);
  const exact = textPost('a'.repeat(4096));
  assert.match(exact, /<p>a{4096}<\/p>/);
  assert.doesNotMatch(exact, /shortened/);
});
test('text: custom limit, zero disables text, emoji at the cut never leaves half a character', () => {
  assert.match(textPost('b'.repeat(500), { maxTextChars: 100 }), /<p>b{100}\u2026<\/p>[\s\S]*shortened to 100/);
  const none = textPost('hello world', { maxTextChars: 0 });
  assert.doesNotMatch(none, /hello world|shortened/);
  const emoji = textPost('\u{1F600}'.repeat(3000), { maxTextChars: 4097 });   // odd cut lands mid surrogate pair
  assert.doesNotMatch(emoji, /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
});
test('text: ITEM_TEXT_MAX_CHARS parsing and bounds', () => {
  assert.equal(config({}).itemTextMaxChars, 4096);
  assert.equal(config({ ITEM_TEXT_MAX_CHARS: '1500' }).itemTextMaxChars, 1500);
  assert.equal(config({ ITEM_TEXT_MAX_CHARS: '0' }).itemTextMaxChars, 0);
  assert.equal(config({ ITEM_TEXT_MAX_CHARS: 'abc' }).itemTextMaxChars, 4096);
  assert.equal(config({ ITEM_TEXT_MAX_CHARS: '99999999' }).itemTextMaxChars, 40000);
});
test('text: the Worker applies ITEM_TEXT_MAX_CHARS to served feeds', async () => {
  const t = setup({ env: { ITEM_TEXT_MAX_CHARS: '1' } });
  globalThis.fetch = async (u) => (new URL(String(u)).pathname === '/api/v1/access_token' ? Response.json({ access_token: 'k', expires_in: 3600 }) : Response.json({ data: { children: [{ kind: 't3', data: { name: 't3_a', title: 'T', permalink: '/r/x/comments/a/', selftext: 'abcdef' } }] } }));
  const xml = await (await t.get(feed('https://reddit.com/r/x'))).text();
  assert.match(xml, /<p>a\u2026<\/p>/);
});

// ---------- landing page ----------
test('landing page: HTML, themed, nonce-based CSP, no external resources, examples use this host, requires access', async () => {
  const t = setup();
  const r = await t.get('/');
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type'), /text\/html/);
  const html = await r.text();
  const n = nonceOf(r);
  assert.match(r.headers.get('content-security-policy'), /default-src 'none'/);
  assert.ok(html.includes(`<style nonce="${n}">`));
  assert.ok(html.includes(`<script nonce="${n}">`));
  assert.match(html, /Reddit Feed Cache/);
  assert.match(html, /https:\/\/rss\.example\/r\/selfhosted/);
  assert.match(html, /placeholder="60"/);
  assert.match(html, /prefers-color-scheme:dark/);
  assert.doesNotMatch(html, /<link |<script src|<img |src="http|href="https?:\/\/(?!www\.reddit\.com)/, 'self-contained: nothing loaded from elsewhere');
  assert.notEqual(nonceOf(await t.get('/')), n, 'fresh nonce per response');
  assert.equal((await t.get('/', { ip: '192.0.2.1' })).status, 403);
});
test('landing page: token access works and the token is never written into the HTML', async () => {
  const t = setup({ env: { FEED_TOKEN: TOKEN } });
  const r = await t.get('/?key=' + TOKEN, { ip: '192.0.2.77' });
  assert.equal(r.status, 200);
  assert.ok(!(await r.text()).includes(TOKEN), 'token never appears in the page');
});
test('landing page: honours FEED_BASE_URL in its examples', async () => {
  const t = setup({ env: { FEED_BASE_URL: 'https://feeds.example.net' } });
  assert.match(await (await t.get('/')).text(), /https:\/\/feeds\.example\.net\/r\/selfhosted/);
});

// ---------- health ----------
test('health JSON (default): database, schema, cache, items, bytes and Reddit call counts are real', async () => {
  const t = setup();
  await t.get(feed('https://reddit.com/r/aaa'));
  await t.get(feed('https://reddit.com/r/bbb'));
  const r = await t.get('/health');
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type'), /application\/json/);
  const h = await r.json();
  assert.equal(h.status, 'ok');
  assert.equal(h.version, VERSION);
  assert.equal(h.database.connected, true);
  assert.equal(h.schema.ok, true);
  assert.equal(h.cache.feeds, 2);
  assert.equal(h.cache.withContent, 2);
  assert.equal(h.cache.items, 4, '2 feeds x 2 posts');
  assert.ok(h.cache.bytes > 500);
  assert.equal(h.budget.lastMinute, 2);
  assert.equal(h.budget.perMinuteLimit, 20);
  assert.equal(h.recent.length, 2);
  assert.equal(h.recent[0].items, 2);
  assert.equal(h.viewer.ip, '203.0.113.9');
  assert.equal(h.viewer.via, 'IP allowlist');
  assert.equal(h.config.itemTextMaxChars, 4096);
});
test('health HTML for browsers (Accept or format=html); light text check for monitors', async () => {
  const t = setup();
  await t.get(feed('https://reddit.com/r/aaa'));
  const byAccept = await t.get('/health', { headers: { Accept: 'text/html,application/xhtml+xml' } });
  assert.match(byAccept.headers.get('content-type'), /text\/html/);
  const html = await byAccept.text();
  assert.match(html, /All systems healthy/);
  assert.match(html, /feeds registered/);
  assert.match(html, /items cached/);
  assert.match(html, /Recently requested feeds/);
  assert.match(html, /up to date/);
  assert.ok(html.includes(`<style nonce="${nonceOf(byAccept)}">`));
  assert.match((await (await t.get('/health?format=html')).text()), /Status/);
  const txt = await t.get('/health?format=text');
  assert.equal(txt.status, 200);
  assert.equal(await txt.text(), 'ok');
  assert.match((await t.get('/health?format=json', { headers: { Accept: 'text/html' } })).headers.get('content-type'), /json/);
});
test('health needs access like every other page', async () => {
  const t = setup({ env: { FEED_TOKEN: TOKEN } });
  for (const q of ['', '?format=text', '?format=html']) assert.equal((await t.get('/health' + q, { ip: '192.0.2.1' })).status, 403);
  assert.equal((await t.get('/health?key=' + TOKEN, { ip: '192.0.2.1' })).status, 200);
  assert.equal((await (await t.get('/health?key=' + TOKEN, { ip: '192.0.2.1' })).json()).viewer.via, 'access token (key=)');
});
test('health never reveals secret values or the allowlist, only whether things are set', async () => {
  const secrets = { REDDIT_CLIENT_SECRET: 'SECRET-VALUE-abc123', REDDIT_CLIENT_ID: 'CLIENTID-xyz789', REDDIT_USER_AGENT: 'web:ua-private:1 (by u/privateuser)', FEED_TOKEN: 'F'.repeat(30), INGEST_TOKEN: 'I'.repeat(30), ADMIN_TOKEN: 'A'.repeat(30), ALLOWED_IPS: '203.0.113.9,198.51.100.0/24' };
  const t = setup({ env: secrets });
  const json = await (await t.get('/health')).text();
  const html = await (await t.get('/health?format=html')).text();
  for (const body of [json, html]) {
    for (const v of ['SECRET-VALUE-abc123', 'CLIENTID-xyz789', 'ua-private', 'privateuser', 'F'.repeat(30), 'I'.repeat(30), 'A'.repeat(30), '198.51.100']) assert.ok(!body.includes(v), `leaked ${v.slice(0, 12)}`);
  }
  const c = JSON.parse(json).configured;
  assert.deepEqual(c, { allowedIpEntries: 2, redditCredentials: true, userAgent: true, feedToken: true, ingestToken: true, adminToken: true, feedBaseUrl: false });
});
test('health warns about misplaced or missing configuration', async () => {
  const t = setup({ env: { REDDIT_CLIENT_ID: undefined, REDDIT_CLIENT_SECRET: undefined, REDDIT_USER_AGENT: undefined } });
  const h = await (await t.get('/health')).json();
  assert.equal(h.status, 'warning');
  assert.ok(h.warnings.some((w) => /Reddit credentials/.test(w) && /Runtime/.test(w)));
  assert.ok(h.warnings.some((w) => /User-Agent/.test(w)));
});
test('health detects migrations that were not applied and answers 503 with the missing columns', async () => {
  const t = setup({ dbOpts: { skip: ['0003'] } });
  const r = await t.get('/health');
  assert.equal(r.status, 503);
  const h = await r.json();
  assert.equal(h.status, 'error');
  assert.equal(h.schema.ok, false);
  assert.deepEqual(h.schema.missing, [{ table: 'feed_cache', columns: ['upstream_headers', 'etag'] }]);
  assert.match(h.hint, /migrat/i);
  const html = await (await t.get('/health?format=html')).text();
  assert.match(html, /Problem detected/);
  assert.match(html, /migrations missing/);
  assert.match(html, /<code>etag<\/code>/);
  const none = setup({ dbOpts: { skip: ['0002', '0003'] } });
  assert.equal((await none.get('/health')).status, 503);
});
test('health survives a database outage: 503, details, no crash', async () => {
  const broken = { prepare: () => ({ bind() { return this; }, first: async () => { throw new Error('D1 down'); }, all: async () => { throw new Error('D1 down'); }, run: async () => { throw new Error('D1 down'); } }) };
  const t = setup({ env: { FEEDS_DB: broken } });
  const r = await t.get('/health');
  assert.equal(r.status, 503);
  const h = await r.json();
  assert.equal(h.database.connected, false);
  assert.ok(h.errors.length >= 1);
  const txt = await t.get('/health?format=text');
  assert.equal(txt.status, 503);
  assert.equal(await txt.text(), 'database unreachable');
});
test('health HTML escapes stored values (labels, URLs, errors)', async () => {
  const t = setup();
  t.db.raw.prepare(`INSERT INTO feed_cache (feed_key, body, updated_at, web_url, label, last_requested_at, fail_count, last_error) VALUES ('k', '<item></item>', 1, ?, ?, 5, 2, ?)`)
    .run('https://www.reddit.com/r/<img src=x onerror=alert(1)>/', '<script>alert(1)</script>', '</td><script>evil()</script>');
  const html = await (await t.get('/health?format=html')).text();
  assert.doesNotMatch(html, /<script>alert|<img src=x|<script>evil/);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
});
test('VERSION constant matches package.json', () => {
  assert.equal(VERSION, JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version);
});

test('wording: failing-feed warning and durations are pluralised properly; hidden elements stay hidden', async () => {
  const t = setup();
  for (const n of ['a', 'b']) await t.get(feed(`https://reddit.com/r/${n}`));
  t.db.raw.prepare("UPDATE feed_cache SET fail_count=1 WHERE web_url LIKE '%/r/a/%'").run();
  assert.ok((await (await t.get('/health')).json()).warnings.includes('1 feed has failed its last refresh (see the table below).'));
  t.db.raw.prepare('UPDATE feed_cache SET fail_count=1').run();
  assert.ok((await (await t.get('/health')).json()).warnings.includes('2 feeds have failed their last refresh (see the table below).'));
  const html = await (await t.get('/')).text();
  assert.match(html, /\[hidden\]\{display:none!important\}/);
  assert.match(html, /every <b>1 hour<\/b>/);
});
