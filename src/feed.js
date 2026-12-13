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

export const DEFAULT_TEXT_CHARS = 4096;   // chars of post/comment text per item; override with ITEM_TEXT_MAX_CHARS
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
// ---------- Media (images, galleries, video, link thumbnails) ----------
// Policy: any public HTTPS host may be embedded EXCEPT hosts on the operator's blocklist (MEDIA_BLOCKED_HOSTS).
// Always refused regardless of configuration, because they target the reader's own network rather than taste:
// non-HTTPS, credentials in the URL, explicit ports, IP-address hosts, and localhost/internal-style names.
const INTERNAL_SUFFIX = /\.(?:local|localhost|internal|lan|home|corp|intranet|test|invalid)$/;
function isPublicHostname(h) {
  if (!h || h.startsWith('[') || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(h)) return false;   // IPv6 / IPv4 literals
  if (!h.includes('.') || h === 'localhost' || INTERNAL_SUFFIX.test(h)) return false;
  return /^[a-z0-9.-]+$/.test(h);
}
const isBlockedHost = (h, blocked) => blocked.some((b) => h === b || h.endsWith(`.${b}`));
/** Return a normalised URL if it may be embedded, else ''. */
export function mediaUrl(value, blocked = []) {
  try {
    const u = new URL(String(value || ''));
    const host = u.hostname.toLowerCase();
    if (u.protocol !== 'https:' || u.username || u.password || u.port) return '';
    if (!isPublicHostname(host) || isBlockedHost(host, blocked)) return '';
    return u.toString();
  } catch { return ''; }
}
const MIME_EXT = { 'image/jpg': 'jpg', 'image/jpeg': 'jpg', 'image/png': 'png', 'image/gif': 'gif', 'image/webp': 'webp' };
const IMAGE_EXT = /\.(?:jpe?g|png|gif|webp|avif|bmp)$/i;
const VIDEO_EXT = /\.(?:mp4|webm|mov|m4v)$/i;
const MAX_GALLERY = 20;

/** Crossposts keep their media on the parent post. */
function mediaSource(d) {
  const hasMedia = (x) => x && typeof x === 'object' && (x.is_gallery || x.media || x.secure_media || x.preview || x.post_hint);
  if (hasMedia(d)) return d;
  const parent = Array.isArray(d.crosspost_parent_list) ? d.crosspost_parent_list[0] : null;
  return hasMedia(parent) ? parent : d;
}
// ---- sizing: use the dimensions and renditions Reddit publishes for each picture ----
export const DEFAULT_IMAGE_WIDTH = 640;   // override with IMAGE_MAX_WIDTH; 0 = original size
const unesc = (u) => String(u || '').replace(/&amp;/g, '&');   // responses fetched without raw_json=1 HTML-escape URLs, which breaks their signature
const rend = (url, w, h) => ({ url: unesc(url), w: Number(w) > 0 ? Number(w) : 0, h: Number(h) > 0 ? Number(h) : 0 });
/** The largest rendition not wider than maxW (0 = no limit, so the largest). If every one is wider, the smallest. */
function pickRendition(list, maxW, mu) {
  const all = list.map((c) => ({ ...c, url: mu(c.url) })).filter((c) => c.url);
  if (!all.length) return null;
  const widest = (a, b) => (b.w > a.w ? b : a);
  if (!(maxW > 0)) return all.reduce(widest);
  const fitting = all.filter((c) => c.w > 0 && c.w <= maxW);
  if (fitting.length) return fitting.reduce(widest);
  const known = all.filter((c) => c.w > 0);
  return known.length ? known.reduce((a, b) => (b.w < a.w ? b : a)) : all[0];
}
/** width/height to write: Reddit's own numbers, scaled down (never up) to maxW, keeping the aspect ratio. */
function dims(w, h, maxW) {
  w = Number(w); h = Number(h);
  if (!(w > 0 && h > 0)) return null;
  if (maxW > 0 && w > maxW) return { w: maxW, h: Math.max(1, Math.round((h * maxW) / w)) };
  return { w, h };
}
const FIT_STYLE = 'max-width:100%;height:auto';   // readers that honour CSS shrink to their pane; the attributes cover those that do not
const sizeAttrs = (s) => (s ? ` width="${s.w}" height="${s.h}"` : '');
// referrerpolicy: do not send the reader's address as the Referer, which image hosts sometimes use to refuse "hotlinked" requests
const img = (src, alt, size) => `<img src="${xml(src)}" alt="${xml(alt)}"${sizeAttrs(size)} style="${FIT_STYLE}" referrerpolicy="no-referrer"/>`;
const imgOf = (c, alt, maxW) => img(c.url, alt, dims(c.w, c.h, maxW));
const wrapLink = (href, inner) => (href ? `<a href="${xml(href)}">${inner}</a>` : inner);
const videoTag = (src, type, poster, loop, size) => `<p><video controls preload="none"${poster ? ` poster="${xml(poster)}"` : ''}${sizeAttrs(size)} style="${FIT_STYLE}"${loop ? ' loop muted playsinline' : ''}><source src="${xml(src)}" type="${type}"/></video></p>`;

/** Builds the media HTML for a post (empty string when the post has none). */
function buildMedia(post, title, opts = {}) {
  const d = mediaSource(post);
  const mu = (v) => mediaUrl(v, opts.blockedHosts || []);
  const maxW = Number.isFinite(opts.imageMaxWidth) ? opts.imageMaxWidth : DEFAULT_IMAGE_WIDTH;
  const preview = d.preview?.images?.[0];
  // Reddit's own signed renditions of the post's picture: the full-size source plus the smaller sizes it lists
  const previewPick = preview?.source
    ? pickRendition([rend(preview.source.url, preview.source.width, preview.source.height), ...(Array.isArray(preview.resolutions) ? preview.resolutions : []).map((r) => rend(r?.url, r?.width, r?.height))], maxW, mu)
    : null;
  const previewSrc = previewPick?.url || '';
  const target = !post.is_self && !post.body ? httpUrl(d.url || post.url) : '';

  // 1. Gallery: every image in the author's order. Reddit's signed URLs first (they carry the sizes and are what Reddit itself loads);
  //    a constructed i.redd.it URL only if Reddit supplied none.
  if (d.is_gallery && Array.isArray(d.gallery_data?.items) && d.media_metadata && typeof d.media_metadata === 'object') {
    const out = [];
    for (const item of d.gallery_data.items.slice(0, MAX_GALLERY)) {
      const id = String(item?.media_id || '');
      const meta = d.media_metadata[id];
      if (!/^[a-z0-9]+$/i.test(id) || !meta || (meta.status && meta.status !== 'valid')) continue;
      const s = meta.s && typeof meta.s === 'object' ? meta.s : {};
      const animated = String(meta.e || '').toLowerCase() === 'animatedimage';
      const full = rend(animated ? (s.gif || s.u) : s.u, s.x, s.y);
      const smaller = animated || !Array.isArray(meta.p) ? [] : meta.p.map((q) => rend(q?.u, q?.x, q?.y));
      let c = pickRendition([full, ...smaller], maxW, mu);
      if (!c) {
        const ext = MIME_EXT[String(meta.m || '').toLowerCase()];
        const fallback = ext && mu(`https://i.redd.it/${id}.${ext}`);
        if (fallback) c = { url: fallback, w: Number(s.x) || 0, h: Number(s.y) || 0 };
      }
      if (!c) continue;
      out.push(`<p>${imgOf(c, item.caption || title, maxW)}${item.caption ? `<br/><small>${xml(clean(item.caption).slice(0, 500))}</small>` : ''}</p>`);
    }
    if (out.length) return out.join('');
  }

  // 2. Reddit-hosted video / Reddit's converted GIFs and RedGifs-style previews. HLS carries audio where supported; MP4 fallback is silent.
  const rv = d.secure_media?.reddit_video || d.media?.reddit_video || d.preview?.reddit_video_preview;
  if (rv && typeof rv === 'object') {
    const mp4 = mu(rv.fallback_url), hls = mu(rv.hls_url);
    if (mp4 || hls) {
      const sources = `${hls ? `<source src="${xml(hls)}" type="application/vnd.apple.mpegurl"/>` : ''}${mp4 ? `<source src="${xml(mp4)}" type="video/mp4"/>` : ''}`;
      return `<p><video controls preload="none"${previewSrc ? ` poster="${xml(previewSrc)}"` : ''}${sizeAttrs(dims(rv.width, rv.height, maxW))} style="${FIT_STYLE}"${rv.is_gif ? ' loop muted playsinline' : ''}>${sources}</video></p>`;
    }
  }

  // 3. GIF posts that Reddit also offers as MP4
  const gifSrc = preview?.variants?.mp4?.source;
  const gifMp4 = mu(unesc(gifSrc?.url));
  if (gifMp4) return videoTag(gifMp4, 'video/mp4', previewSrc, true, dims(gifSrc.width, gifSrc.height, maxW));

  // 4. The post's own link is a media file on any host (i.redd.it, imgur, redgifs CDN, ...)
  const directUrl = mu(d.url);
  if (directUrl) {
    const path = new URL(directUrl).pathname;
    const host = new URL(directUrl).hostname;
    if (/\.gifv$/i.test(path)) return videoTag(directUrl.replace(/\.gifv(?=$|[?#])/i, '.mp4'), 'video/mp4', previewSrc, true);   // imgur .gifv is an MP4
    if (VIDEO_EXT.test(path)) return videoTag(directUrl, /\.webm$/i.test(path) ? 'video/webm' : 'video/mp4', previewSrc, false);
    if (host !== 'v.redd.it' && (IMAGE_EXT.test(path) || d.post_hint === 'image')) {
      // With a size limit, use Reddit's resized signed copy (smaller download); with no limit, the original file.
      if (previewPick && maxW > 0) return `<p>${imgOf(previewPick, title, maxW)}</p>`;
      const src = preview?.source;
      return `<p>${img(directUrl, title, host === 'i.redd.it' ? dims(src?.width, src?.height, maxW) : null)}</p>`;
    }
  }

  // 5. Link posts (YouTube, RedGifs, news...): the best picture we have, linked to the real target
  if (previewPick) return `<p>${wrapLink(target, imgOf(previewPick, title, maxW))}</p>`;
  const oembed = d.secure_media?.oembed || d.media?.oembed;
  const oembedThumb = mu(oembed?.thumbnail_url);
  if (oembedThumb) return `<p>${wrapLink(target, img(oembedThumb, title, dims(oembed.thumbnail_width, oembed.thumbnail_height, maxW)))}</p>`;

  // 6. Last resort: the small thumbnail, when it is an actual URL ("self"/"default" are not)
  const thumb = mu(d.thumbnail);
  if (thumb) return `<p>${wrapLink(target, img(thumb, title, dims(d.thumbnail_width, d.thumbnail_height, maxW)))}</p>`;
  return '';
}

/**
 * NSFW/spoiler posts: hide the media, but ONLY when there is media to hide (text-only posts get no note),
 * and say why in plain reader-facing words. The operator switch is INCLUDE_NSFW_MEDIA (see the status page).
 */
function renderMedia(post, title, opts = {}) {
  const d = mediaSource(post);
  const html = buildMedia(post, title, opts);
  if (!html) return '';
  const nsfw = post.over_18 || d.over_18;
  const spoiler = post.spoiler || d.spoiler;
  if ((nsfw || spoiler) && !opts.nsfwMedia) return `<p><small>Media hidden: this post is marked ${nsfw ? 'NSFW' : 'as a spoiler'}. Open it on Reddit to view.</small></p>`;
  return html;
}

function renderItem(d, opts = {}) {
  const permalink = typeof d.permalink === 'string' && d.permalink.startsWith('/') ? `https://www.reddit.com${d.permalink}` : '';
  const title = clean(d.title || (d.body ? `Comment by ${d.author || '[deleted]'}` : 'Reddit item')).slice(0, 300);
  const fullText = clean(d.selftext || d.body || '');
  const maxText = Number.isFinite(opts.maxTextChars) ? Math.max(0, opts.maxTextChars) : DEFAULT_TEXT_CHARS;
  const truncated = fullText.length > maxText;
  const text = truncated ? `${clean(fullText.slice(0, maxText)).trimEnd()}\u2026` : fullText;   // clean() drops a surrogate pair cut in half
  const external = !d.is_self && !d.body ? httpUrl(d.url) : '';
  const guid = d.name || permalink || `${d.id || title}`;
  const parts = [];
  if (maxText > 0 && text) parts.push(`<p>${xml(text).replace(/\n/g, '<br/>')}</p>`);
  if (truncated && maxText > 0) parts.push(`<p><small>Text shortened to ${maxText} characters. Read the rest on Reddit.</small></p>`);
  try { const media = renderMedia(d, title, opts); if (media) parts.push(media); } catch { /* media is optional: never break the item */ }
  if (external && external !== permalink) parts.push(`<p><a href="${xml(external)}">Linked content</a></p>`);
  if (permalink) parts.push(`<p><a href="${xml(permalink)}">Open on Reddit</a></p>`);
  const meta = [d.score != null ? `${d.score} points` : '', d.num_comments != null ? `${d.num_comments} comments` : ''].filter(Boolean).join(' · ');
  if (meta) parts.push(`<p><small>${xml(meta)}</small></p>`);
  return `<item><title>${xml(title)}</title>${permalink ? `<link>${xml(permalink)}</link>` : ''}<guid isPermaLink="false">${xml(guid)}</guid><pubDate>${dateRss(d.created_utc)}</pubDate><dc:creator>${xml(d.author || '[deleted]')}</dc:creator>${d.subreddit ? `<category>${xml(d.subreddit)}</category>` : ''}<description>${cdata(parts.join(''))}</description></item>`;
}
function wrap(items, label, selfUrl, webUrl) {
  return `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:atom="http://www.w3.org/2005/Atom"><channel><title>${xml(label)}</title><link>${xml(webUrl || 'https://www.reddit.com/')}</link><description>Cached personal Reddit feed</description><lastBuildDate>${new Date().toUTCString()}</lastBuildDate><atom:link href="${xml(selfUrl)}" rel="self" type="application/rss+xml"/>${items.join('')}</channel></rss>`;
}
export function toRss(data, label, selfUrl, webUrl, opts = {}) {
  assertListing(data);
  const out = [];
  let bytes = 0;
  for (const child of listingItems(data)) {
    if (!child || child.kind === 'more' || !child.data || typeof child.data !== 'object') continue;
    try {
      const item = renderItem(child.data, opts);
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
