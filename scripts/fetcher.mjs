#!/usr/bin/env node
/**
 * Part 2 helper: run this on a machine with a normal (home) IP once the Reddit API is gone.
 * It asks your Worker which feeds you actually subscribe to (/sources), fetches ONLY the stale ones
 * slowly and politely, and pushes raw status + headers + body to the Worker's /ingest endpoint.
 * The Worker (UPSTREAM_MODE=snapshot) then builds the RSS from those captures.
 *
 *   WORKER_URL=https://rss.example INGEST_TOKEN=... node scripts/fetcher.mjs
 *
 * Optional: USER_AGENT, MIN_AGE_SECONDS (3600), MAX_PER_RUN (40), DELAY_SECONDS (8, +0-50% jitter),
 *           STATE_FILE (.fetcher-state.json), REDDIT_ORIGIN (https://www.reddit.com), DRY_RUN=1
 * Run it from cron/systemd/launchd every 15-30 minutes; it does nothing for feeds that are still fresh.
 */
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { resolveSource } from '../src/reddit-url.js';

const env = process.env;
const WORKER = (env.WORKER_URL || '').replace(/\/$/, '');
const TOKEN = env.INGEST_TOKEN || '';
const ORIGIN = env.REDDIT_ORIGIN || 'https://www.reddit.com';
const UA = env.USER_AGENT || 'personal-feed-cache/0.2 (personal use; contact: set USER_AGENT)';
const MIN_AGE = Number(env.MIN_AGE_SECONDS || 3600);
const MAX_PER_RUN = Number(env.MAX_PER_RUN || 40);
const DELAY = Number(env.DELAY_SECONDS || 8);
const STATE_FILE = env.STATE_FILE || '.fetcher-state.json';
if (!WORKER || TOKEN.length < 24) { console.error('Set WORKER_URL and INGEST_TOKEN (>= 24 chars).'); process.exit(2); }

const state = existsSync(STATE_FILE) ? JSON.parse(readFileSync(STATE_FILE, 'utf8')) : { blockedUntil: 0, feeds: {} };
const save = () => writeFileSync(STATE_FILE, JSON.stringify(state, null, 1));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const nowSec = () => Math.floor(Date.now() / 1000);
const auth = { Authorization: `Bearer ${TOKEN}` };

if (state.blockedUntil > nowSec()) { console.log(`Backing off until ${new Date(state.blockedUntil * 1000).toISOString()}`); process.exit(0); }

const list = await fetch(`${WORKER}/sources`, { headers: auth, signal: AbortSignal.timeout(20000) });
if (!list.ok) { console.error(`/sources returned ${list.status}`); process.exit(1); }
const { sources } = await list.json();
// Skip feeds still inside the Worker's backoff (a banned or private subreddit is not asked again for hours); already oldest-first
const due = sources.filter((s) => nowSec() - Number(s.updated_at || 0) >= MIN_AGE && Number(s.next_attempt_at || 0) <= nowSec()).slice(0, MAX_PER_RUN);
console.log(`${sources.length} feeds known, ${due.length} due`);

let done = 0;
for (const src of due) {
  const feed = resolveSource(src.web_url);   // re-validated locally: the Worker cannot steer us to arbitrary hosts
  if (!feed) { console.warn(`skip (unsupported): ${src.web_url}`); continue; }
  const st = state.feeds[feed.key] || {};
  const headers = { 'User-Agent': UA, Accept: 'application/json' };
  if (st.etag) headers['If-None-Match'] = st.etag;
  if (st.lastModified) headers['If-Modified-Since'] = st.lastModified;

  let res, body = '';
  try {
    res = await fetch(`${ORIGIN}${feed.path}&raw_json=1`, { headers, redirect: 'manual', signal: AbortSignal.timeout(20000) });
    body = res.status === 304 ? '' : await res.text();
  } catch (e) { console.warn(`fetch failed for ${src.web_url}: ${e.message}`); continue; }

  // A 403 that carries a `reason` (private, quarantined, banned...) is Reddit explaining THIS feed, not blocking us:
  // record it and carry on. A 403 without one (e.g. an HTML "blocked" page) or a 429 means stop.
  const reason = (() => { try { return String(JSON.parse(body).reason || ''); } catch { return ''; } })();
  const aboutThisFeed = res.status === 403 && /^[a-z0-9_]{3,32}$/.test(reason);
  if (res.status === 429 || (res.status === 403 && !aboutThisFeed)) {   // we are being told to stop: stop the whole run and wait
    const wait = Math.max(3600, Number(res.headers.get('retry-after')) || 0);
    state.blockedUntil = nowSec() + wait; save();
    console.warn(`HTTP ${res.status} from Reddit; pausing ${Math.round(wait / 60)} min`);
    break;
  }
  if (res.ok) state.feeds[feed.key] = { etag: res.headers.get('etag') || undefined, lastModified: res.headers.get('last-modified') || undefined };

  const payload = { source: src.web_url, status: res.status, fetched_at: nowSec(), headers: Object.fromEntries(res.headers), body: body.slice(0, 1_000_000) };
  if (env.DRY_RUN) console.log(`[dry] ${res.status} ${feed.path} (${body.length} bytes)`);
  else {
    const r = await fetch(`${WORKER}/ingest`, { method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify(payload), signal: AbortSignal.timeout(30000) });
    console.log(`${res.status} ${feed.path} -> ingest ${r.status}`);
  }
  done++; save();
  if (done < due.length) await sleep((DELAY + Math.random() * DELAY * 0.5) * 1000);
}
save();
