import { routeFeed } from './feed.js';

const HOSTS = new Set(['reddit.com', 'www.reddit.com', 'old.reddit.com', 'new.reddit.com', 'np.reddit.com', 'm.reddit.com']);
const SORTS = 'new|hot|top|rising|controversial|best';

/**
 * Turn a human Reddit URL into a supported feed (or null). The URL is only PARSED, never fetched:
 * host and path are matched against a fixed allowlist and mapped to fixed Reddit API routes.
 * `outer` is a URLSearchParams whose q/sort/t/limit override the URL's own query string.
 */
export function resolveSource(input, outer = new URLSearchParams()) {
  if (typeof input !== 'string' || input.length === 0 || input.length > 600) return null;
  let u;
  try { u = new URL(/^[a-z]+:\/\//i.test(input) ? input : `https://${input}`); } catch { return null; }
  if (!['https:', 'http:'].includes(u.protocol) || u.username || u.password || u.port) return null;
  if (!HOSTS.has(u.hostname.toLowerCase())) return null;

  const params = new URLSearchParams(u.search);
  for (const k of ['q', 'sort', 't', 'limit']) if (outer.has(k)) params.set(k, outer.get(k));

  let p = u.pathname.replace(/\/{2,}/g, '/').replace(/\.(rss|json)$/i, '').replace(/\/+$/, '');
  let m, route;
  if ((m = p.match(/^\/(?:u|user)\/([^/]+)(?:\/(submitted|comments))?$/i))) {
    route = `/user/${m[1]}${m[2]?.toLowerCase() === 'comments' ? '/comments' : ''}/.rss`;
  } else if ((m = p.match(/^\/r\/([^/]+)\/comments\/([^/]+)(?:\/.*)?$/i))) {
    route = `/r/${m[1]}/comments/${m[2]}/.rss`;
  } else if ((m = p.match(new RegExp(`^\\/r\\/([^/]+)(?:\\/(${SORTS}|comments))?$`, 'i')))) {
    route = `/r/${m[1]}${m[2] ? `/${m[2].toLowerCase()}` : ''}/.rss`;
  } else if (/^\/search$/i.test(p)) {
    route = '/search.rss';
  } else return null;

  const synthetic = new URL(`https://feed.invalid${route}`);
  for (const k of ['q', 'sort', 't', 'limit']) if (params.has(k)) synthetic.searchParams.set(k, params.get(k));
  return routeFeed(synthetic);
}
