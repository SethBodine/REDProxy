// ---------- XML safety ----------
const XML_INVALID = /[^\u0009\u000A\u000D\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu;
export function xml(value) {
  return String(value ?? '').replace(XML_INVALID, '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}
// Lone surrogates survive the regex above on some engines; drop them explicitly.
function clean(value) {
  return String(value ?? '').replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '');
}
const cdata = (html) => `<![CDATA[${html.replace(/\]\]>/g, ']]]]><![CDATA[>')}]]>`;

/** Cached bodies carry this instead of a URL; the Worker swaps in the exact URL each reader requested. */
export const SELF_PLACEHOLDER = 'https://self.invalid/__feed_self__';

const MAX_ITEM_TEXT = 20000;        // chars of post/comment text per item
const MAX_FEED_BYTES = 900 * 1024;  // stay well under D1's 2 MB row limit

// ---------- Routing: map a request onto fixed Reddit API paths only ----------
const validSort = new Set(['new', 'hot', 'top', 'rising', 'controversial', 'best']);
const validTime = new Set(['hour', 'day', 'week', 'month', 'year', 'all']);
const SUB = '[A-Za-z0-9_]{1,50}(?:\\+[A-Za-z0-9_]{1,50}){0,9}'; // r/a or multi r/a+b+c
const SUB_RE = new RegExp(`^\\/r\\/(${SUB})(?:\\/(new|hot|top|rising|controversial|best|comments))?\\/\\.rss$`);
const THREAD_RE = /^\/r\/([A-Za-z0-9_]{1,50})\/comments\/([a-z0-9]{5,12})\/\.rss$/i;
const USER_RE = /^\/user\/([A-Za-z0-9_-]{1,50})(?:\/(comments))?\/\.rss$/;

export function routeFeed(url) {
  const p = url.pathname;
  const q = url.searchParams;
  const limit = Math.max(1, Math.min(100, Number.parseInt(q.get('limit') || '25', 10) || 25));
  const web = 'https://www.reddit.com';
  let path, label, webUrl, m;
  if (p === '/search.rss') {
    const query = q.get('q');
    if (!query || query.length > 200) return null;
    const sort = q.get('sort') || 'new';
    if (!['relevance', 'hot', 'top', 'new', 'comments'].includes(sort)) return null;
    path = `/search.json?q=${encodeURIComponent(query)}&sort=${sort}&limit=${limit}`;
    label = `Reddit search: ${query}`;
    webUrl = `${web}/search/?q=${encodeURIComponent(query)}&sort=${sort}`;
  } else if ((m = p.match(THREAD_RE))) {
    const id = m[2].toLowerCase();
    path = `/comments/${id}.json?limit=${limit}`;
    label = `Reddit comments: ${id}`;
    webUrl = `${web}/comments/${id}/`;
  } else if ((m = p.match(SUB_RE))) {
    const sub = m[1].toLowerCase();
    const section = m[2] || 'new';
    if (section === 'comments') {
      path = `/r/${sub}/comments.json?limit=${limit}`;
      webUrl = `${web}/r/${sub}/comments/`;
    } else {
      const timed = section === 'top' || section === 'controversial';
      const time = q.get('t') || 'week';
      if (!validTime.has(time)) return null;
      path = `/r/${sub}/${section}.json?limit=${limit}${timed ? `&t=${time}` : ''}`;
      webUrl = `${web}/r/${sub}/${section}/${timed ? `?t=${time}` : ''}`;
    }
    label = `r/${sub} ${section}`;
  } else if ((m = p.match(USER_RE))) {
    const name = m[1].toLowerCase();
    path = `/user/${name}/${m[2] ? 'comments' : 'submitted'}.json?limit=${limit}`;
    label = `Reddit user: ${name}${m[2] ? ' comments' : ''}`;
    webUrl = `${web}/user/${name}/${m[2] ? 'comments/' : ''}`;
  } else return null;
  // `path` is the canonical identity: different spellings of the same feed share one cache row.
  return { path, label, limit, webUrl, key: path };
}

// ---------- Rendering ----------
function listingItems(data) {
  const lists = Array.isArray(data) ? data : [data];
  return lists.flatMap((x) => (Array.isArray(x?.data?.children) ? x.data.children : []));
}
/** Throw on anything that is not a Reddit listing so an error body never replaces a good cache. */
export function assertListing(data) {
  const lists = Array.isArray(data) ? data : [data];
  if (!lists.length || !lists.every((x) => x && typeof x === 'object' && Array.isArray(x?.data?.children))) {
    throw new Error('Unexpected upstream response shape');
  }
}
function dateRss(seconds) {
  const n = Number(seconds);
  const d = new Date((Number.isFinite(n) && n > 0 ? n : Date.now() / 1000) * 1000);
  return Number.isNaN(d.getTime()) ? new Date().toUTCString() : d.toUTCString();
}
function httpUrl(value) {
  try { const u = new URL(String(value)); return u.protocol === 'https:' || u.protocol === 'http:' ? u.toString() : ''; } catch { return ''; }
}
function renderItem(d) {
  const permalink = typeof d.permalink === 'string' && d.permalink.startsWith('/') ? `https://www.reddit.com${d.permalink}` : '';
  const title = clean(d.title || (d.body ? `Comment by ${d.author || '[deleted]'}` : 'Reddit item')).slice(0, 300);
  const text = clean(d.selftext || d.body || '').slice(0, MAX_ITEM_TEXT);
  const external = !d.is_self && !d.body ? httpUrl(d.url) : '';
  const guid = d.name || permalink || `${d.id || title}`;
  const parts = [];
  if (text) parts.push(`<p>${xml(text).replace(/\n/g, '<br/>')}</p>`);
  if (external && external !== permalink) parts.push(`<p><a href="${xml(external)}">Linked content</a></p>`);
  if (permalink) parts.push(`<p><a href="${xml(permalink)}">Open on Reddit</a></p>`);
  const meta = [d.score != null ? `${d.score} points` : '', d.num_comments != null ? `${d.num_comments} comments` : ''].filter(Boolean).join(' · ');
  if (meta) parts.push(`<p><small>${xml(meta)}</small></p>`);
  return `<item><title>${xml(title)}</title>${permalink ? `<link>${xml(permalink)}</link>` : ''}<guid isPermaLink="false">${xml(guid)}</guid><pubDate>${dateRss(d.created_utc)}</pubDate><dc:creator>${xml(d.author || '[deleted]')}</dc:creator>${d.subreddit ? `<category>${xml(d.subreddit)}</category>` : ''}<description>${cdata(parts.join(''))}</description></item>`;
}
function wrap(items, label, selfUrl, webUrl) {
  return `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:atom="http://www.w3.org/2005/Atom"><channel><title>${xml(label)}</title><link>${xml(webUrl || 'https://www.reddit.com/')}</link><description>Cached personal Reddit feed</description><lastBuildDate>${new Date().toUTCString()}</lastBuildDate><atom:link href="${xml(selfUrl)}" rel="self" type="application/rss+xml"/>${items.join('')}</channel></rss>`;
}
export function toRss(data, label, selfUrl, webUrl) {
  assertListing(data);
  const out = [];
  let bytes = 0;
  for (const child of listingItems(data)) {
    if (!child || child.kind === 'more' || !child.data || typeof child.data !== 'object') continue;
    try {
      const item = renderItem(child.data);
      bytes += item.length;
      if (bytes > MAX_FEED_BYTES) break;     // keep the newest items, drop the tail
      out.push(item);
    } catch { /* one malformed item must not break the feed */ }
  }
  return wrap(out, label, selfUrl, webUrl);
}

// ---------- Non-listing captures (HTML, errors, anything else) -> "page changed" items ----------
function excerpt(body) {
  return clean(String(body).replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim()).slice(0, 2000);
}
export function snapshotsToRss(snaps, label, selfUrl, webUrl) {
  const items = snaps.map((s) => {
    let headers = {};
    try { headers = JSON.parse(s.headers_json || '{}'); } catch { /* ignore */ }
    const headerText = Object.entries(headers).slice(0, 20).map(([k, v]) => `${k}: ${String(v).slice(0, 200)}`).join('\n');
    const html = `<p>HTTP ${xml(s.status)} · ${xml(s.content_type || 'unknown type')}</p><p>${xml(excerpt(s.body))}</p><pre>${xml(headerText)}</pre>`;
    return `<item><title>${xml(`${label} changed`)}</title>${webUrl ? `<link>${xml(webUrl)}</link>` : ''}<guid isPermaLink="false">${xml(`${s.body_hash}`)}</guid><pubDate>${dateRss(s.fetched_at)}</pubDate><description>${cdata(html)}</description></item>`;
  });
  return wrap(items, label, selfUrl, webUrl);
}
