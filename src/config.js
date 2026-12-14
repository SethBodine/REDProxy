/** All tunables in one place. Every value is an env var with a safe default and hard bounds. */
function int(value, fallback, min, max) {
  const n = Number.parseInt(value ?? '', 10);
  return Math.max(min, Math.min(max, Number.isFinite(n) ? n : fallback));
}

/** Comma/space/semicolon-separated hostnames. Invalid entries are skipped; a leading "*." or "." is ignored. */
export function parseHostList(value) {
  const out = [];
  for (const raw of String(value || '').split(/[\s,;]+/)) {
    const h = raw.trim().toLowerCase().replace(/^\*?\./, '');
    if (/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/.test(h) && out.length < 500 && !out.includes(h)) out.push(h);
  }
  return out;
}

export function config(env) {
  const mode = String(env.UPSTREAM_MODE || 'api').toLowerCase() === 'snapshot' ? 'snapshot' : 'api';
  const minRefresh = int(env.REFRESH_MIN_SECONDS, 3600, 60, 86400);
  const floor = int(env.REFRESH_FLOOR_SECONDS, 900, 60, minRefresh);
  const cacheMaxAge = int(env.CACHE_MAX_AGE_SECONDS, 86400, minRefresh, 30 * 86400);
  const snapshotRetentionDays = int(env.SNAPSHOT_RETENTION_DAYS, 30, 1, 365);
  return {
    mode,
    minRefresh,                       // default freshness window (60 min)
    floor,                            // lowest value a ?refresh= override may use
    cacheMaxAge,                      // api mode: cached rows expire after this (24 h)
    // snapshot mode serves the newest capture for much longer than 24h
    maxAge: mode === 'snapshot' ? snapshotRetentionDays * 86400 : cacheMaxAge,
    perMinute: int(env.REDDIT_MAX_CALLS_PER_MINUTE, 20, 1, 100),
    perDay: int(env.REDDIT_MAX_CALLS_PER_DAY, 10000, 1, 100000),
    snapshotKeep: int(env.SNAPSHOT_KEEP, 10, 1, 50),
    snapshotRetentionDays,
    mediaBlockedHosts: parseHostList(env.MEDIA_BLOCKED_HOSTS),   // hostnames (and their subdomains) never embedded
    itemTextMaxChars: int(env.ITEM_TEXT_MAX_CHARS, 4096, 0, 40000),   // 0 = titles and media only
    imageMaxWidth: int(env.IMAGE_MAX_WIDTH, 640, 0, 8192),   // widest picture to embed, in pixels; 0 = original size
    nsfwMedia: ['1', 'true', 'yes'].includes(String(env.INCLUDE_NSFW_MEDIA || '').toLowerCase()),   // show images/video for NSFW or spoiler posts
    userAgent: env.REDDIT_USER_AGENT || 'web:personal-feed-cache:0.2 (personal use)'
  };
}

/** ?refresh=<minutes> override, clamped to [floor, maxAge]. Never below the floor. */
export function refreshWindow(cfg, requestedMinutes) {
  if (requestedMinutes == null || requestedMinutes === '') return cfg.minRefresh;
  const secs = Number.parseInt(requestedMinutes, 10) * 60;
  if (!Number.isFinite(secs)) return cfg.minRefresh;
  return Math.max(cfg.floor, Math.min(cfg.maxAge, secs));
}

/** Exponential backoff after failures: 5m, 10m, 20m ... capped at 6h; honours Retry-After; never below `floor` (e.g. 12h for a banned subreddit). */
export function backoffSeconds(failCount, retryAfter = 0, floor = 0) {
  const exp = Math.min(6 * 3600, 300 * 2 ** Math.max(0, failCount - 1));
  return Math.max(exp, Number(floor) || 0, Math.min(24 * 3600, Number(retryAfter) || 0));
}
