# Personal Reddit Feed Cache

A personal-use Reddit RSS proxy/cache running on Cloudflare Workers and D1. It calls Reddit's OAuth API directly, caches feed responses, and supports IP/CIDR access control. It is **not** intended to be an open or multi-tenant proxy.

Licensed under the MIT License.

## Hosting and deployment model

This repository is designed to be public on GitHub. **There are no API keys, credentials, allowed client IPs, or Cloudflare deployment tokens in the repository.** Reddit's client ID and secret exist only as Cloudflare Worker **Secrets** that you set yourself; the code reads them from `env` at request time and never logs, stores, caches or returns them (a test enforces this). `wrangler.toml` deliberately contains no `[vars]` block. The production Worker is built and deployed by Cloudflare Workers Builds after you connect the repository.

Recommended flow:

1. GitHub pull requests run tests, dependency checks, secret scanning, and CodeQL. They do not deploy production and do not receive Cloudflare credentials.
2. Merge reviewed changes into the protected `main` branch.
3. Cloudflare Workers Builds pulls `main`, runs the configured build/test command, and deploys the Worker.
4. Runtime variables and secrets are managed separately in the Cloudflare dashboard.

Use Cloudflare's Git integration rather than a GitHub Actions deploy job. This avoids placing a Cloudflare API token in GitHub at all. Cloudflare supports automatic deployments from a selected Git branch. See [Cloudflare Workers Builds](https://developers.cloudflare.com/workers/ci-cd/builds/git-integration/) and [GitHub integration](https://developers.cloudflare.com/workers/ci-cd/builds/git-integration/github-integration/).

### Cloudflare Workers Builds settings

In **Workers & Pages → your Worker → Settings → Builds**:

- Connect this GitHub repository using the Cloudflare Workers & Pages GitHub App.
- Production branch: `main`.
- Root directory: repository root.
- Build command: `npm install && npm test && npm audit --audit-level=high`.
- Deploy command: `npx wrangler deploy`.
- Disable automatic production deployment from other branches.
- For this personal private feed service, disable Preview deployments or use a separate preview Worker with no Reddit secrets, no D1 production binding, and no production allowlist.

The Worker name in Cloudflare must match `name` in `wrangler.toml`. The D1 database ID is an account resource identifier, not a credential; replace the placeholder with your own ID before connecting/building. Keep the database ID in your fork's Wrangler config if you prefer, but it is not an API key.

## Cloudflare configuration (not GitHub)

Configure these under **Worker → Settings → Variables and Secrets**. Do not add user-specific values to this public repository.

### Plaintext runtime variables

- `ALLOWED_IPS` — comma-separated IP addresses or CIDRs, e.g. `203.0.113.10,2001:db8:1234::/48`. Empty or invalid configuration denies requests. Required unless you use `FEED_TOKEN` (below). The documentation addresses are examples and will not allow real traffic.
- `REDDIT_USER_AGENT` — descriptive application User-Agent following Reddit's developer guidance.
- `FEED_BASE_URL` — optional canonical public HTTPS origin for RSS self-links.
- `UPSTREAM_MODE` — `api` (default: the Worker calls the Reddit API) or `snapshot` (the Worker makes **no** Reddit calls and only serves captures pushed to `/ingest`; see "When the API goes away").
- `REFRESH_MIN_SECONDS` — default freshness window, default `3600` (60 min).
- `REFRESH_FLOOR_SECONDS` — lowest value a `?refresh=` override can use, default `900` (15 min).
- `CACHE_MAX_AGE_SECONDS` — cached feeds expire after this, default `86400` (24 h).
- `REDDIT_MAX_CALLS_PER_MINUTE` — default 20; set below the limit Reddit has granted your app.
- `REDDIT_MAX_CALLS_PER_DAY` — default 10,000; set to your own conservative budget.
- `SNAPSHOT_KEEP` (default 10 per feed) and `SNAPSHOT_RETENTION_DAYS` (default 30) — capture retention.

### Cloudflare secrets

Set `REDDIT_CLIENT_ID` and `REDDIT_CLIENT_SECRET` as Worker **Secrets**, not plaintext variables. Two optional secrets (each must be at least 24 random characters, otherwise they are ignored and the feature stays off): `FEED_TOKEN` lets a reader whose IP you cannot allowlist (e.g. a cloud RSS service) use `&key=<token>`; `INGEST_TOKEN` authenticates the `/ingest` and `/sources` endpoints used by the home fetcher. Never use GitHub repository variables/secrets for Reddit credentials in this Workers Builds model.

Cloudflare runtime variables and secrets are configured independently of the source repository. See [Cloudflare environment variables](https://developers.cloudflare.com/workers/configuration/environment-variables/) and [secrets](https://developers.cloudflare.com/workers/configuration/secrets/).

## Cloudflare setup, step by step

Menu names in the Cloudflare dashboard move around occasionally; the paths below are where these settings live at the time of writing.

**1. Fork the repo** to your own GitHub account (keep it public or private; no secrets are in it).

**2. Create the D1 database.** Dashboard → **Storage & Databases → D1 SQL database → Create database**, name it `personal-reddit-feed-cache`. Copy its **Database ID** into `wrangler.toml` (`database_id`) and commit. The ID is a resource identifier, not a credential.

**3. Create the tables.** Either:

- *Command line (recommended):* `npm install`, `npx wrangler login`, then `npm run db:migrate`. This applies every file in `migrations/` in order and records which have run, so it is safe to re-run after upgrades.
- *No command line:* open the database → **Console**, and paste the contents of `migrations/0001_…sql`, then `0002_…sql`, then `0003_…sql`, one at a time and in that order. Do this once per release that adds a migration.

**4. Create the Worker from Git.** Dashboard → **Workers & Pages → Create → Import a repository** (Workers Builds), pick your fork, then configure as in "Cloudflare Workers Builds settings" above. The Worker name must equal `name` in `wrangler.toml`.

**5. Add the secrets.** Worker → **Settings → Variables and Secrets → Add**, choose type **Secret** (not Text) for each:

| Name | Required | What it is |
|---|---|---|
| `REDDIT_CLIENT_ID` | yes (api mode) | Your Reddit app's client ID |
| `REDDIT_CLIENT_SECRET` | yes (api mode) | Your Reddit app's secret |
| `ADMIN_TOKEN` | to clear caches | 24+ random chars; protects `/admin/purge` |
| `INGEST_TOKEN` | for the home fetcher | 24+ random chars; protects `/ingest` and `/sources` |
| `FEED_TOKEN` | cloud readers only | 24+ random chars; allows `&key=` instead of IP allowlisting |

Generate tokens with `openssl rand -hex 24`. Or from a terminal: `npx wrangler secret put REDDIT_CLIENT_SECRET` (it prompts, so the value never lands in shell history or the repo). Optional tokens that are unset or shorter than 24 characters are ignored and their feature stays off.

**6. Add the plain-text variables** (same page, type **Text**): at minimum `ALLOWED_IPS` (your public IP or CIDR) and `REDDIT_USER_AGENT` (for example `web:yourapp:1.0 (by u/yourname)`). Everything else has a default; see the variable list above. `wrangler.toml` sets `keep_vars = true` so a deploy does not wipe the variables you set in the dashboard.

**7. Attach a domain.** `workers_dev` is disabled on purpose. Worker → **Settings → Domains & Routes → Add → Custom domain**, using a hostname on a zone in your account (for example `rss.example.com`). Keep it proxied (orange cloud) so `CF-Connecting-IP` is trustworthy.

**8. Check the cron trigger.** Worker → **Settings → Trigger Events** should show `17 */6 * * *` (from `wrangler.toml`). It runs the cleanup that expires old cache rows and captures.

**9. Test** from an allowlisted IP:

```
curl -i "https://rss.example.com/health"
curl -i "https://rss.example.com/feed?s=https://www.reddit.com/r/selfhosted"
```

The second response should be `200`, `application/rss+xml`, with `X-Feed-Cache: MISS`; repeating it should say `HIT`.

For local development, copy `.env.example` to `.dev.vars` (git-ignored) and use throwaway values; never put production secrets in a shared or public place.

## Headers reflected from Reddit

Responses carry what Reddit told us, clearly labelled, plus our own validators:

| Header | Meaning |
|---|---|
| `Last-Modified` | Reddit's `Last-Modified` if it sent one, otherwise when we last fetched |
| `ETag` | ETag of **our rendered feed** (we transform Reddit's JSON, so Reddit's ETag would not be valid for our body) |
| `X-Upstream-Last-Modified`, `X-Upstream-Etag`, `X-Upstream-Date` | Reddit's values, passed through unchanged |
| `X-Upstream-X-Ratelimit-*` | Reddit's rate-limit counters, useful to see your remaining budget |
| `X-Feed-Cache` | `HIT`, `STALE` (served while refreshing) or `MISS` (fetched now) |
| `X-Feed-Cache-Age`, `X-Feed-Fetched-At` | Age of the cached copy and when it was fetched |

Only whitelisted headers are stored or reflected; cookies and anything else Reddit sends are dropped. Readers that send `If-None-Match` or `If-Modified-Since` get `304`. Reddit may send few or none of these on its API responses, in which case the `X-Upstream-*` headers are simply absent and `Last-Modified` falls back to our fetch time; inspect a real response with `curl -i` to see what you actually get. In snapshot mode the headers shown are the ones your fetcher captured.

## Clearing caches

Set the `ADMIN_TOKEN` secret first. All calls are `POST` with a bearer token:

```
# one feed (any spelling of the Reddit URL; it is resolved to the same cache row)
curl -X POST -H "Authorization: Bearer $ADMIN_TOKEN" \
  "https://rss.example.com/admin/purge?s=https://www.reddit.com/r/selfhosted"

# every feed
curl -X POST -H "Authorization: Bearer $ADMIN_TOKEN" \
  "https://rss.example.com/admin/purge?all=1"

# add &snapshots=1 to also delete stored raw captures (default keeps them)
```

The response is JSON, for example `{"cleared":"one","feeds":1,"snapshots":0}`. Exactly one of `s=` or `all=1` is required. Clearing empties the cached feed and resets its failure backoff but keeps it registered, so the next request rebuilds it (api mode) or the next fetcher run recaptures it (snapshot mode). After `all=1` in api mode, feeds refill gradually as readers poll, limited by the call budget; this is deliberate so a purge cannot trigger a burst against Reddit.

**Without an admin token**, use the D1 Console (database → Console) or `wrangler`:

```
-- one feed
UPDATE feed_cache SET body='', updated_at=0, etag=NULL, upstream_headers=NULL, fail_count=0, next_attempt_at=0
  WHERE web_url = 'https://www.reddit.com/r/selfhosted/new/';
-- everything
UPDATE feed_cache SET body='', updated_at=0, etag=NULL, upstream_headers=NULL, fail_count=0, next_attempt_at=0;
-- forget a feed entirely
DELETE FROM feed_cache WHERE web_url = 'https://www.reddit.com/r/selfhosted/new/';
```

`wrangler d1 execute FEEDS_DB --remote --command "<sql>"` runs the same statements. Find a feed's stored `web_url` with `SELECT web_url FROM feed_cache;`.

## Access-control behaviour

- Feed routes and `/health` require an allowed client IP, or a valid `key=` matching `FEED_TOKEN` if you enabled it. `/ingest` and `/sources` ignore IPs and require `Authorization: Bearer <INGEST_TOKEN>`; they fail closed when the secret is unset or short. Tokens are compared in constant time and are never stored in cached feed bodies.
- The allowlist is fail-closed: missing, empty, malformed, or unmatched values deny access.
- The Worker checks the Cloudflare edge-provided `CF-Connecting-IP` header. Deploy behind Cloudflare and do not expose the Worker through an untrusted proxy that can forge this header.
- `workers_dev = false` disables the default `workers.dev` endpoint. Configure a Cloudflare-proxied custom hostname/route and keep it proxied.
- This is an IP restriction, not user authentication. Anyone sharing an allowed NAT/VPN egress IP can access the feeds. Keep the allowlist narrow and rotate it when your egress changes.
- `?s=` values are only **parsed**, never fetched: the host must be a Reddit hostname and the path must match a supported pattern, then it is mapped onto a fixed Reddit API route. Lookalike hosts, embedded credentials and ports are rejected.

## Using it

Paste any supported Reddit URL into a feed address:

```
https://rss.example.com/feed?s=https://reddit.com/u/example
https://rss.example.com/feed?s=https://www.reddit.com/r/selfhosted/top/?t=week
https://rss.example.com/s=https://reddit.com/r/selfhosted          (path form)
https://rss.example.com/feed?s=...&refresh=120&limit=50             (optional)
```

Supported: subreddits (`/r/x`, multis like `/r/a+b`, `/new|hot|top|rising|controversial|best`), subreddit comments, single threads, users (`/u/x`, `/user/x/comments`), and `/search?q=`. `old.`, `np.`, `new.` and `m.` hosts and `.rss`/`.json` suffixes are normalised, so every spelling of the same feed shares **one** cache row and one Reddit call. The older `/r/{sub}/.rss` style paths still work.

`limit` is 1–100 (default 25; keep it modest on the Workers free plan, which allows very little CPU per request). `t=hour|day|week|month|year|all` applies to top/controversial. `refresh=<minutes>` overrides the freshness window, clamped between `REFRESH_FLOOR_SECONDS` and the cache retention.

## Cache and upstream protection

- Freshness window: 60 minutes by default, per-feed override via `?refresh=` (never below the floor).
- Retention: cached feeds older than 24 hours are not served as cache; a scheduled cleanup blanks old bodies and drops feeds nobody has requested for 24 hours.
- Each feed is tracked in D1 (`last_requested_at`, last refresh, failures). Registration costs at most one write per feed per 10 minutes.
- **Failure backoff:** a failed refresh sets `next_attempt_at` (5 min, doubling to a 6 h cap, and honouring Reddit's `Retry-After`). A broken, private or banned subreddit therefore cannot be retried on every poll.
- A refresh only starts if the lock is free, the feed is out of backoff, **and** it is still stale at claim time, so concurrent readers cannot cause duplicate calls.
- A D1 request ledger caps Reddit calls per minute and per rolling 24 hours across all feeds. Hundreds of feeds polled at once will warm up gradually over a few polling cycles rather than bursting.
- Responses that are not a Reddit listing (error JSON, HTML) are rejected and never replace a good cached feed. Stale cache is served while refreshing and during upstream failures, within the retention window.
- Feed building is defensive: control characters and lone surrogates are removed, all values escaped, `]]>` neutralised, URLs restricted to http(s), one malformed item is skipped without breaking the feed, and output is capped well under D1's row limit. Conditional requests (`If-Modified-Since`) return `304`.
- The upstream host is fixed to Reddit OAuth and redirects are not followed.

## When the API goes away (Part 2)

Set `UPSTREAM_MODE=snapshot`. The Worker then makes no Reddit requests. A small fetcher on a machine with a normal home IP does the fetching and pushes raw captures (status, whitelisted headers, body) to `/ingest`:

```
WORKER_URL=https://rss.example.com INGEST_TOKEN=... USER_AGENT="yourapp/1.0 (you@example.com)" node scripts/fetcher.mjs
```

- The Worker learns your feed list from what your reader requests (`GET /sources`); there is no separate list to maintain.
- The fetcher only fetches feeds older than `MIN_AGE_SECONDS` (3600), at most `MAX_PER_RUN` (40) per run, with an 8-second jittered delay, conditional requests (ETag / Last-Modified), and an identifying User-Agent. On HTTP 429 or 403 it **stops** and stays paused for at least an hour.
- Reddit listing JSON is rendered with the same parser as API mode. Any other body (HTML, an error page, a different site) becomes a "page changed" item containing the status, headers and a text excerpt; the last `SNAPSHOT_KEEP` distinct captures form the feed.
- Failed or blocked fetches are recorded but never replace the last good feed. Captures are retained 30 days, so feeds keep serving after the source stops answering.

Caveats: this script is untested against live Reddit (it was tested against a mock). Reddit may block or require authentication for unauthenticated JSON, and Reddit's terms restrict scraping, so keep volume low and treat it as best effort. Check what still responds from your own IP before relying on it.

## Security controls and OWASP Top 10:2025 mapping

Security is addressed through concrete controls, tests, and documented deployment requirements. No software can truthfully claim that it eliminates every OWASP risk; this project is deliberately small and uses a managed platform to reduce its attack surface.

| OWASP category | Controls in this project / deployment |
|---|---|
| A01 Broken Access Control | Fail-closed IP/CIDR allowlist before route handling; method/path allowlisting; no arbitrary proxy destinations; no public `workers.dev` endpoint. IP filtering is not identity authentication. |
| A02 Security Misconfiguration | Minimal Worker routes; explicit methods; `nosniff`; no secrets in config; secure deployment checklist; disable preview deployments or isolate them. |
| A03 Software Supply Chain Failures | Lockfile and `npm ci`; automated dependency audit; Dependabot for npm and Actions; Gitleaks; CodeQL; Cloudflare Git integration scoped to this repository. Review and pin Actions to full commit SHAs before production use if you require strict supply-chain pinning. |
| A04 Cryptographic Failures | HTTPS to Reddit and Cloudflare; OAuth credentials stored as Cloudflare Secrets; no credentials in responses or source. |
| A05 Injection | Prepared/bound D1 statements; strict feed path parsing; output XML escaping and invalid-character removal; fixed upstream origin. |
| A06 Insecure Design | Personal-use threat model; allowlisted access; cache/request budgets; fixed provider routing; stale-cache failure strategy; no open proxy or multi-tenant account model. |
| A07 Authentication Failures | Reddit OAuth bearer token; no custom password/session system. Client access is restricted by IP, with the limitation documented. |
| A08 Software or Data Integrity Failures | Source-controlled production branch; PR checks; dependency lock; no deployment credentials in PR workflows; Cloudflare builds the reviewed branch. |
| A09 Security Logging and Alerting Failures | Cloudflare Workers observability/logging can be enabled in the dashboard. Monitor denied requests, upstream failures, and rate-limit exhaustion; logs should not include secrets or full feed content. |
| A10 Mishandling of Exceptional Conditions | Timeouts; bounded upstream request budgets; fail-closed allowlist; controlled 4xx/5xx responses; stale cache only within retention; invalid XML sanitisation. |

See the [OWASP Top 10:2025](https://owasp.org/Top10/2025/).

## Public repository protections

Before enabling Cloudflare's production Git connection:

- Protect `main`; require pull requests and passing CI checks.
- Prevent force-push and deletion of `main`.
- Limit repository and Cloudflare GitHub App access to this repository only.
- Keep Cloudflare production secrets and `ALLOWED_IPS` in Cloudflare.
- Do not deploy PR or fork code with production bindings/secrets.
- Review Dependabot and security alerts; keep Wrangler and Actions updated.
- Enable GitHub secret scanning/push protection if available for the repository.
- Use Cloudflare's least-privilege GitHub App installation; do not create a broad personal access token.

## Tests

`npm test` runs offline unit tests. No Reddit or Cloudflare credentials are needed. CI also runs dependency auditing, Wrangler configuration validation, secret scanning, and CodeQL.

## License

MIT. See [LICENSE](LICENSE).
