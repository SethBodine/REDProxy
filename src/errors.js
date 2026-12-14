/**
 * Why a feed cannot be fetched, in terms a person (and a feed reader) can act on.
 * Reddit says what it can: a status code and, for subreddits, usually a `reason` ("banned", "private", "quarantined").
 * Where Reddit does not say (a missing user may be deleted OR suspended), the message says so rather than guessing.
 */
const HOUR = 3600;

// code -> { http: status we answer with, floor: minimum seconds before we ask Reddit again }
export const FAILURES = {
  banned:       { http: 404, floor: 12 * HOUR },
  suspended:    { http: 404, floor: 12 * HOUR },
  not_found:    { http: 404, floor: 12 * HOUR },
  private:      { http: 403, floor: 6 * HOUR },
  quarantined:  { http: 403, floor: 6 * HOUR },
  forbidden:    { http: 403, floor: 1 * HOUR },
  legal_block:  { http: 451, floor: 12 * HOUR },
  rate_limited: { http: 503, floor: 0 },
  reddit_down:  { http: 503, floor: 0 },
  auth_failed:  { http: 503, floor: 0 },
  budget:       { http: 503, floor: 0 },
  redirected:   { http: 502, floor: 0 },
  unexpected:   { http: 502, floor: 0 }
};

export const STATUS_TEXT = { 403: 'Forbidden', 404: 'Not Found', 451: 'Unavailable For Legal Reasons', 502: 'Bad Gateway', 503: 'Service Unavailable' };

const clean = (s, n) => String(s ?? '').replace(/[\u0000-\u001f\u007f|]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);
const reasonOf = (v) => String(v ?? '').toLowerCase().replace(/[^a-z0-9_]/g, '').slice(0, 32);

export function feedKind(path) {
  const p = String(path || '');
  if (p.startsWith('/user/')) return 'user';
  if (p.startsWith('/r/')) return 'subreddit';
  if (p.startsWith('/comments/')) return 'thread';
  return 'search';
}

const failure = (code, status = 0, detail = '') => ({ code, status, detail: clean(detail, 120) });

/** Turn a non-2xx Reddit answer into a failure. `body` is the (possibly JSON) response text. */
export function classifyUpstream({ status, body = '', location = '' }, kind) {
  let reason = '';
  try { reason = reasonOf(JSON.parse(String(body).slice(0, 4096))?.reason); } catch { /* not JSON: fine */ }
  const detail = reason ? `reason: ${reason}` : '';
  if (status >= 300 && status < 400) {
    // Reddit sends a request for a subreddit that does not exist to its subreddit search page
    return /\/subreddits\/search/i.test(location) && kind === 'subreddit' ? failure('not_found', status, 'Reddit redirected to a subreddit search') : failure('redirected', status);
  }
  if (status === 404) return reason === 'banned' ? failure('banned', status, detail) : failure('not_found', status, detail);
  if (status === 403) {
    if (reason === 'private') return failure('private', status, detail);
    if (reason === 'quarantined') return failure('quarantined', status, detail);
    if (reason === 'banned') return failure('banned', status, detail);
    return failure('forbidden', status, detail);
  }
  if (status === 401) return failure('auth_failed', status);
  if (status === 429) return failure('rate_limited', status);
  if (status === 451) return failure('legal_block', status);
  if (status >= 500) return failure('reddit_down', status);
  return failure('unexpected', status, detail);
}

/** Failures that are not an HTTP answer from Reddit (OAuth trouble, timeouts, a body that is not a listing). */
export function classifyError(e) {
  const msg = String(e?.message || '');
  if (/^Reddit OAuth/.test(msg)) return failure('auth_failed');
  if (e?.name === 'TimeoutError' || e?.name === 'AbortError') return failure('reddit_down', 0, 'timed out');
  if (/Unexpected upstream response shape/.test(msg)) return failure('unexpected', 200, 'response was not a listing');
  return failure('unexpected');
}

// Stored in the existing feed_cache.last_error column as "code|redditStatus|detail" (no schema change).
export const encodeFailure = (f) => `${f.code}|${f.status || 0}|${clean(f.detail, 120)}`;
export function decodeFailure(text) {
  if (typeof text !== 'string') return null;
  const [code, status, ...rest] = text.split('|');
  return FAILURES[code] ? { code, status: Number(status) || 0, detail: rest.join('|') } : null;
}

const NOUN = { subreddit: 'subreddit', user: 'user', thread: 'thread', search: 'search', feed: 'feed' };
/** Human wording for a failure. `kind` is feedKind() (or 'feed' when unknown). */
export function describeFailure(f, kind = 'feed') {
  const n = NOUN[kind] || 'feed';
  const m = {
    banned: `This ${n} has been banned by Reddit.`,
    suspended: 'This user account has been suspended by Reddit.',
    not_found: kind === 'user'
      ? 'This user was not found. The account may be deleted or suspended, or never existed; Reddit does not say which.'
      : `This ${n} was not found. It may have been deleted or removed, or never existed.`,
    private: `This ${n} is private. Reddit only shows it to approved members.`,
    quarantined: `This ${n} is quarantined. Reddit only serves it to logged-in users who have opted in.`,
    forbidden: `Reddit refused access to this ${n}.`,
    legal_block: `Reddit has blocked this ${n} for legal reasons.`,
    rate_limited: 'Reddit is limiting how often this service may ask. It will try again later.',
    reddit_down: 'Reddit returned a server error or did not answer. It will try again later.',
    auth_failed: 'This service could not sign in to Reddit. The operator needs to check the API credentials.',
    budget: 'This service has reached its configured Reddit call limit. The feed will refresh shortly.',
    redirected: 'Reddit redirected the request somewhere unexpected.',
    unexpected: 'Reddit returned a response this service could not understand.'
  }[f.code] || 'The feed could not be fetched.';
  return { http: FAILURES[f.code]?.http || 502, message: m, floor: FAILURES[f.code]?.floor || 0 };
}
