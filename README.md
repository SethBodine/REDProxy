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

In **Workers & Pages → your Worker → Settings → Build**:

- Connect this GitHub repository using the Cloudflare Workers & Pages GitHub App.
- Production branch: `main`.
- Root directory: repository root.
- Build command: `npm install && npm test && npm audit --audit-level=high`.
- Deploy command: `npx wrangler deploy`.
- **Node version:** the repo pins Node 22 in `.node-version` (the tests need 22.13 or newer). If your build log shows an older Node, set a build variable `NODE_VERSION=22`, which is the one legitimate use of the Build-only section.
- **Variables & Secrets inside the Build section: leave empty.** Nothing in this project is needed at build time. (Cloudflare's docs call this field "Build variables and secrets".)
- Disable automatic production deployment from other branches.
- For this personal private feed service, disable Preview deployments or use a separate preview Worker with no Reddit secrets, no D1 production binding, and no production allowlist.

The Worker name in Cloudflare must match `name` in `wrangler.toml`. The D1 database ID is an account resource identifier, not a credential; replace the placeholder with your own ID before connecting/building. Keep the database ID in your fork's Wrangler config if you prefer, but it is not an API key.

## Where each setting goes (at a glance)

Cloudflare has two sections with almost the same name. The rule that does not depend on exact wording is **position**:

- The section at the **top of the Settings page, "Runtime variables and secrets"**, is what your running Worker can read. **Everything in this README goes there.**
- The **"Variables & Secrets" that sits inside the Build section** is build-only. Cloudflare's docs say build values are accessible only to the build and "will not be accessible at runtime". **Leave it empty.**

(Older Cloudflare docs and dashboards call the runtime section just "Variables & Secrets", so if your labels differ from these, go by position: inside Build means build-only.)

| Where | Dashboard path | What goes there | For this project |
|---|---|---|---|
| **Build settings** | Worker → Settings → **Build** | Branch, build command, deploy command | Set once, as in "Cloudflare Workers Builds settings" above |
| **Build-only variables & secrets** | Worker → Settings → **Build → Variables & Secrets** (inside the Build section) | Values visible **only while the build runs**, never to the deployed Worker | **Leave empty** |
| **Runtime variables and secrets** | Worker → Settings → **Runtime variables and secrets** (own section at the top of the page) | Values your Worker code reads on each request | **Everything below goes here, as type Secret** |
| **Preview settings** | Worker → Settings → **Preview settings** (if shown) | Variables, secrets and bindings used only by preview builds of non-production branches | **Leave unset**; this project disables preview deployments (see build settings) |
| `wrangler.toml` (in the repo) | the file | Worker name, D1 database ID, cron schedule, `keep_vars` | Nothing personal; never add IPs, usernames or credentials |

Symptoms of putting values in the wrong place: every request returns `403 Forbidden` (the allowlist reads as empty) and feeds return `503` with `X-Feed-Error: auth_failed` (no Reddit credentials). Move the values to the top **Runtime variables and secrets** section; if they are already there but ignored, re-save them and redeploy.

Runtime values, all type **Secret** (see step 5 for what each one is):

| Name | Required |
|---|---|
| `ALLOWED_IPS` | yes (unless you use `FEED_TOKEN`) |
| `REDDIT_CLIENT_ID`, `REDDIT_CLIENT_SECRET` | yes while using the Reddit API |
| `REDDIT_USER_AGENT` | recommended |
| `ADMIN_TOKEN` | only if you want the cache-clearing endpoint |
| `INGEST_TOKEN` | only for the home fetcher (post-API mode) |
| `FEED_TOKEN` | only for cloud readers that cannot be IP-allowlisted |

Runtime **Text** variables: **none required.** Every other setting has a default (listed below).

## Cloudflare configuration (not GitHub)

Configure these under **Worker → Settings → Runtime variables and secrets** (the top section, not the one inside Build; see the table above). Do not add user-specific values to this public repository.

### Settings: make anything personal a Secret, leave the rest unset

**You do not need to put any settings in `wrangler.toml`, and you do not need any plain-text variables.** Personal values (`ALLOWED_IPS`, `REDDIT_USER_AGENT`) go in as **Secrets**; they are write-only, never shown in the dashboard again, and never copied into a repository by Cloudflare's "keep wrangler.toml consistent" pull requests. The code reads both exactly the same way as plain variables. Every tunable below has a default, so leave them unset unless you want to change one.

- `ALLOWED_IPS` — **Secret.** Comma-separated IP addresses or CIDRs, e.g. `203.0.113.10,2001:db8:1234::/48`. Empty or invalid denies everything. Required unless you use `FEED_TOKEN`.
- `REDDIT_USER_AGENT` — **Secret** (it usually contains your Reddit username). Follow Reddit's format, e.g. `web:yourapp:1.0 (by u/yourname)`.
- `FEED_BASE_URL` — optional; defaults to the hostname the request arrived on, so normally leave unset.
- `UPSTREAM_MODE` — `api` (default: the Worker calls the Reddit API) or `snapshot` (no Reddit calls; only serves captures pushed to `/ingest`; see "When the API goes away").
- `REFRESH_MIN_SECONDS` — default `3600` (60 min). `REFRESH_FLOOR_SECONDS` — lowest `?refresh=` override, default `900`.
- `CACHE_MAX_AGE_SECONDS` — cached feeds expire after this, default `86400` (24 h).
- `REDDIT_MAX_CALLS_PER_MINUTE` — default 20; set below the limit Reddit granted your app. `REDDIT_MAX_CALLS_PER_DAY` — default 10,000.
- `MEDIA_BLOCKED_HOSTS` — hostnames you never want embedded, comma/space separated, e.g. `tracker.example, ads.example`. A name also blocks its subdomains (`cdn.tracker.example`). Not sensitive, so a plain Text variable is fine. Blocked hosts remain as ordinary links; they are just not loaded inline. Invalid entries are skipped and the rest still apply. Default: empty.
- `ITEM_TEXT_MAX_CHARS` — how much of each post or comment's text goes in the feed. Default `4096`; `0` means titles and media only; maximum `40000`. Longer text is cut with an ellipsis and a note pointing to Reddit.
- `INCLUDE_NSFW_MEDIA` — `true` to embed images/video for NSFW or spoiler posts. Default off: those posts show a short note instead ("Media hidden: this post is marked NSFW. Open it on Reddit to view."). Posts with no media, such as plain text posts, get no note and keep their text. If you set this and still see the note, check that it is under **Runtime** variables (the status page shows "NSFW media: shown"), then clear the cache, because the note is stored in cached feeds.
- `SNAPSHOT_KEEP` (default 10 per feed) and `SNAPSHOT_RETENTION_DAYS` (default 30) — capture retention.

If you do want to change a tunable, add it in the dashboard as **Text**. `wrangler.toml` sets `keep_vars = true`, so deploys do not remove dashboard-set variables.

#### If Cloudflare says "Update wrangler.toml to keep settings consistent"

Workers Builds shows this when the dashboard holds settings that the file does not. It is informational, and the build and deploy still succeed. You can ignore it, or fix it by keeping everything in Secrets as above (secrets are never part of the comparison). If Cloudflare opens an automatic pull request, **read the diff before merging**: it may copy plain-text variable values, which could include your IP, into this public repository. Close it instead if it does.

### Cloudflare secrets

The full list of secrets is in "Where each setting goes" above, with what each one does in step 5 below. Optional tokens must be at least 24 random characters, otherwise they are ignored and the feature stays off. Never use GitHub repository variables/secrets for Reddit credentials in this Workers Builds model. See Cloudflare's docs on [environment variables](https://developers.cloudflare.com/workers/configuration/environment-variables/) and [secrets](https://developers.cloudflare.com/workers/configuration/secrets/).

## Cloudflare setup, step by step

Menu names in the Cloudflare dashboard move around occasionally; the paths below are where these settings live at the time of writing.

**1. Fork the repo** to your own GitHub account (keep it public or private; no secrets are in it).

**2. Create the D1 database.** Dashboard → **Storage & Databases → D1 SQL database → Create database**, name it `personal-reddit-feed-cache`. Copy its **Database ID** into `wrangler.toml` (`database_id`) and commit. The ID is a resource identifier, not a credential.

**3. Create the tables.** Either:

- *Command line (recommended):* `npm install`, `npx wrangler login`, then `npm run db:migrate`. This applies every file in `migrations/` in order and records which have run, so it is safe to re-run after upgrades.
- *No command line:* open the database → **Console**, and paste the contents of `migrations/0001_…sql`, then `0002_…sql`, then `0003_…sql`, one at a time and in that order. Do this once per release that adds a migration.

**4. Create the Worker from Git.** Dashboard → **Workers & Pages → Create → Import a repository** (Workers Builds), pick your fork, then configure as in "Cloudflare Workers Builds settings" above. The Worker name must equal `name` in `wrangler.toml`.

**5. Add the secrets (including your IP list).** Worker → **Settings → Runtime variables and secrets → Add**, choose type **Secret** (not Text) for each:

| Name | Required | What it is |
|---|---|---|
| `ALLOWED_IPS` | yes (unless `FEED_TOKEN`) | Your public IP/CIDR list |
| `REDDIT_USER_AGENT` | recommended | Reddit-format User-Agent with your username |
| `REDDIT_CLIENT_ID` | yes (api mode) | Your Reddit app's client ID |
| `REDDIT_CLIENT_SECRET` | yes (api mode) | Your Reddit app's secret |
| `ADMIN_TOKEN` | to clear caches | 24+ random chars; protects `/admin/purge` |
| `INGEST_TOKEN` | for the home fetcher | 24+ random chars; protects `/ingest` and `/sources` |
| `FEED_TOKEN` | cloud readers only | 24+ random chars; allows `&key=` instead of IP allowlisting |

Generate tokens with `openssl rand -hex 24`. Or from a terminal: `npx wrangler secret put REDDIT_CLIENT_SECRET` (it prompts, so the value never lands in shell history or the repo). Optional tokens that are unset or shorter than 24 characters are ignored and their feature stays off.

**6. Leave plain-text variables empty.** Nothing needs to be set as **Text**: `ALLOWED_IPS` and `REDDIT_USER_AGENT` are already Secrets from step 5, and every other setting has a default (see "Settings" above). This also means there is nothing to copy into `wrangler.toml`. Only add a Text variable if you want to change a tunable such as `REFRESH_MIN_SECONDS`.

**7. Choose how the Worker is reached.** Pick one:

- **Custom domain (recommended).** Worker → **Settings → Domains & Routes → Add → Custom domain**, using a hostname on a zone in your account (for example `rss.example.com`). Keep it proxied (orange cloud) so `CF-Connecting-IP` is trustworthy. Cloudflare recommends custom domains for anything beyond hobby use, and workers.dev requests always pass through Browser Integrity Check, which can block unusual clients such as scripts and some feed readers.
- **workers.dev (quick start).** Set `workers_dev = true` in `wrangler.toml` and redeploy.

> **Gotcha:** `wrangler.toml` wins over the dashboard. This repo ships with `workers_dev = false`, so every deploy **disables** the workers.dev URL, even if you just switched it on in Settings → Domains & Routes. Symptom: HTTP 404 with the body `error code: 1042` (a Cloudflare page, not this Worker: it has none of this Worker's security headers). Fix it in the toml, not the dashboard. A custom domain is unaffected by this setting.

**8. Check the cron trigger.** Worker → **Settings → Trigger Events** should show `17 */6 * * *` (from `wrangler.toml`). It runs the cleanup that expires old cache rows and captures.

**9. Test** from an allowlisted IP. Open the Worker's address in a browser: the home page should load, and the **Status** link should show a green "All systems healthy" banner (or a short list of what needs attention). From a terminal:

```
curl -i "https://rss.example.com/health?format=text"     # prints: ok
curl -i "https://rss.example.com/feed?s=https://www.reddit.com/r/selfhosted"
```

The feed response should be `200`, `application/rss+xml`, with `X-Feed-Cache: MISS`; repeating it should say `HIT`.

For local development, copy `.env.example` to `.dev.vars` (git-ignored) and use throwaway values; never put production secrets in a shared or public place.

## Images and video in feeds

Posts include their media inline. Pictures use **Reddit's own signed image URLs and the sizes Reddit publishes** for them (the same kind of address Reddit's website loads, e.g. `cf.preview.redd.it/...-v0-<id>.jpeg?width=1080&crop=smart&auto=webp&s=<signature>`). Each `<img>` gets `width` and `height` from Reddit's data plus `style="max-width:100%;height:auto"`, so readers that ignore CSS still get a bounded size and ones that honour it shrink the picture to their pane. Reddit lists several sizes per picture (typically 108, 216, 320, 640, 960 and 1080 pixels wide); the feed uses the **largest one not wider than `IMAGE_MAX_WIDTH`**.

- `IMAGE_MAX_WIDTH` — widest picture to embed, in pixels. Default `640`. `1080` matches Reddit's own website; `0` means original size (the full file at its real dimensions, which can be several thousand pixels wide). A picture with no size smaller than the limit uses its smallest file and is held to the limit by its `width`/`height` attributes. Plain Text variable; clear the cache afterwards (feeds already cached keep the size they were built with until they refresh).

**Troubleshooting: images show a black box saying "If you are looking for an image, it was probably deleted."** That is a generic "removed image" placeholder. This Worker only writes image *addresses* into the feed; it never fetches or generates pictures, so the placeholder comes from somewhere between your reader and the image host: either the host refusing the request, or your reader's own image cache/proxy (many readers fetch and store images from their own servers). To find out which, run the included check against your feed:

```
scripts/check-images.sh "https://rss.example.com/feed?s=https://www.reddit.com/r/NAME/"
```

It prints, for the first few images, the HTTP status, content type and size with no Referer and with a foreign Referer. A real photo is usually tens of kilobytes or more; the placeholder is a small file.

| What you see | What it means |
|---|---|
| Real photo both times | The host serves these URLs fine to a plain client. The placeholder is coming from your reader's own image proxy or cache (often its servers are the ones being refused). Look for a reader setting to load images directly, or try another reader. |
| Photo with no Referer, placeholder or 403 with one | The host refuses "hotlinked" requests. Images carry `referrerpolicy="no-referrer"`, which helps in readers that honour it. |
| Placeholder or 403 both times | The host refuses anonymous requests for these URLs (for example some NSFW images). No feed-side setting changes this. |

Earlier versions built plain `i.redd.it/<id>.jpg` addresses for galleries; the signed addresses Reddit supplies are now used instead, and the constructed form only when Reddit supplies none.

| Post type | What the feed contains |
|---|---|
| Image link (Reddit, Imgur, or any host) | Reddit's resized signed copy within `IMAGE_MAX_WIDTH`, or the original file when the limit is `0` |
| Gallery | Every image in the author's order, sized as above, with captions (up to 20) |
| Reddit-hosted video | A `<video>` with the HLS stream first (carries audio where the reader supports it) and the MP4 as fallback (**silent**: Reddit serves audio separately), plus the preview as poster; sized from Reddit's video dimensions |
| GIF / `.gifv` / `.mp4` / `.webm` link | A `<video>` (GIFs and `.gifv` loop muted); Imgur `.gifv` is switched to its MP4 |
| Link post (YouTube, RedGifs, news...) | Reddit's preview image of the page (or the site's own thumbnail), linked to the real target |
| Crosspost | The original post's media |

**Policy: any public HTTPS host is allowed, except hosts on your blocklist** (`MEDIA_BLOCKED_HOSTS`, above). Blocked hosts are still linked, just not loaded inline. A few rules are **not configurable**, because they protect your own network rather than your taste: HTTPS only, no credentials or explicit ports in the URL, no IP-address hosts, and no `localhost` or internal-style names (`.local`, `.internal`, single-label names), so a post cannot make your reader probe devices on your home network. Iframes and scripts are never embedded; third-party embeds such as RedGifs players appear as a linked thumbnail (or a video, where Reddit or the post links to a media file directly).

Because embedded media is fetched by *your reader* directly from the host, an open policy lets any host that appears in a post see your reader's request. If that matters, add the hosts you distrust to `MEDIA_BLOCKED_HOSTS`. Changing the blocklist affects feeds as they re-render, so clear the cache (see "Clearing caches") for it to apply immediately.

### NSFW and mature content: two separate switches

Showing NSFW pictures depends on **two independent things**, and only the first is set by this project:

1. **Whether the feed shows NSFW/spoiler media: `INCLUDE_NSFW_MEDIA`.** Set the plain Text variable `INCLUDE_NSFW_MEDIA=true` under **Runtime variables and secrets**, then clear the cache (the "media hidden" note is stored inside cached feeds). That is all: it is **not** a Reddit setting, **not** a request header and **not** a query parameter. Without it, posts that have media and are marked NSFW or as a spoiler show "Media hidden: this post is marked NSFW. Open it on Reddit to view." Posts with no media (plain text, plain links) never get this note and keep their text. The status page shows "NSFW media: shown" or "hidden", which is the quickest way to confirm the Worker is reading the variable.
2. **Whether Reddit's API returns NSFW posts to your app at all.** Reddit's "show mature content" choice is a preference on a logged-in *account*, and this Worker uses app-only credentials, which have no account. There is no header or setting in this project that changes it. To check what Reddit gives your credentials, request an NSFW subreddit's listing with the same two `curl` calls used to test your keys and look for posts with `"over_18": true`. If Reddit refuses or returns nothing, the limit is on Reddit's side and would need account-based login, which this project does not do. If *search* results omit NSFW posts, Reddit may need an extra search parameter; open an issue rather than assuming.

**Other things to know.** Whether a reader displays `<video>` depends on the reader; most show images, and some strip video tags, in which case use the "Open on Reddit" link. Feeds cached before an upgrade, or before you change `IMAGE_MAX_WIDTH`, `INCLUDE_NSFW_MEDIA`, `ITEM_TEXT_MAX_CHARS` or `MEDIA_BLOCKED_HOSTS`, pick the change up when they next refresh (within the freshness window), or immediately after you clear the cache (see "Clearing caches").

## Home page and status page

Both pages need the same access as feeds (allowed IP, or `key=` if you enabled `FEED_TOKEN`).

**Home page (`/`)** explains what the service does and builds a feed link for you: paste a Reddit address, optionally set the item count and refresh interval, and copy the result. It also lists the supported address types and the settings that matter (refresh window, text limit).

**Status page (`/health`)** shows:

- overall state: healthy, working with warnings, or a problem;
- feeds registered, feeds with content, items cached, cache size;
- Reddit calls used in the last minute and last 24 hours against your limits;
- how many cached feeds are older than the refresh window, refreshing, backing off or failing;
- the 25 most recently requested feeds with item count, size, age and state (including the last error);
- database connection and **schema check**: if a migration was not applied it names the missing table and columns and returns `503`;
- configuration, and **whether each secret is set** (never the values or your IP list);
- the address Cloudflare sees for you, to debug IPv4/IPv6 allowlist mismatches.

Browsers get the page; scripts get JSON. Use `?format=json`, `?format=html` or `?format=text` to force one. `?format=text` is a light database ping that returns `ok` (or `503`), suited to uptime monitors; the full page counts every cached feed, so avoid polling it every few seconds. The page is self-contained (no external requests) and follows your light or dark setting.

## When a feed cannot be fetched (and why)

Instead of a vague error, the Worker reports **why** Reddit would not give the feed, with a status code that fits, a plain-English explanation, and headers for tools:

```
HTTP/2 404
X-Feed-Error: banned
X-Feed-Error-Upstream: 404
Retry-After: 43200

404 Not Found: This subreddit has been banned by Reddit.

Reddit reported: HTTP 404 (reason: banned)
Reason code: banned
Next check in about 12 hours.
```

| `X-Feed-Error` | Answer | Meaning | Asked again after |
|---|---|---|---|
| `banned` | 404 | Reddit says the subreddit or account is banned | 12 h |
| `deleted` | 404 | Reddit says the user deleted their account | 12 h |
| `suspended` | 404 | Reddit says the account is suspended | 12 h |
| `not_found` | 404 | Does not exist, was deleted or removed. For a **user**, Reddit does not say whether the account was deleted or suspended, and the message says so. | 12 h |
| `private` | 403 | Private subreddit | 6 h |
| `quarantined` | 403 | Quarantined (Reddit serves it only to logged-in users who opted in) | 6 h |
| `forbidden` | 403 | Reddit refused for another reason (its `reason` is shown) | 1 h |
| `legal_block` | 451 | Blocked for legal reasons | 12 h |
| `rate_limited` | 503 | Reddit is limiting this service; honours `Retry-After` | 5 min, growing |
| `reddit_down` | 503 | Reddit returned a server error or timed out | 5 min, growing |
| `auth_failed` | 503 | The Worker could not sign in to Reddit: check the credentials are in **Runtime** variables and secrets | 5 min, growing |
| `budget` | 503 | Your own call limit (`REDDIT_MAX_CALLS_PER_MINUTE/DAY`) was reached | 1 min |
| `redirected` / `unexpected` | 502 | Reddit answered in a way the Worker did not expect | 5 min, growing |

**Reddit's wording is trusted over its status code**, because the same event comes back under different codes: reported examples are a banned account as `403` or `404` ("This account has been banned"), a banned subreddit as `502` ("r/x is banned"), and `404` for "This user has deleted their account." The Worker reads Reddit's `reason` and `message`, and only falls back to the status code when Reddit says nothing specific. It answers with one consistent code of its own and keeps Reddit's original in `X-Feed-Error-Upstream` and the "Reddit reported" line. Only short plain-text or JSON error bodies are searched for those words; an HTML error page that happens to contain "banned" is not, and a genuine `502` stays a temporary `reddit_down`. A `403` from this service can still mean *you* were refused at the allowlist; `X-Feed-Error` tells the two apart. If a response does not say why (for example a bare `404` for a missing user), the message says it cannot tell.

- **If cached content exists**, readers keep getting it with a normal `200`, plus `X-Feed-Upstream-Error: <code>` so you can see the feed is stale because Reddit is refusing it.
- The **status page** lists the reason for each failing feed in words and a "Why feeds are failing" count by reason; `/health` JSON has the same under `failures` and `recent[].failure`.
- Suspended users cost one extra Reddit call (the profile lookup), made once per backoff period and counted against your call budget.
- In **snapshot mode** the fetcher reports Reddit's answer to `/ingest`; the same reasons and waits apply, and `/sources` includes `next_attempt_at` so the fetcher skips feeds that are still waiting.

**Checking what Reddit really says.** To see Reddit's actual answers for particular subreddits or users (useful if a reason is classified differently than you expect), run:

```
REDDIT_CLIENT_ID=... REDDIT_CLIENT_SECRET=... scripts/probe-reddit.sh r/SomeSub u/someuser
```

For each name it prints the HTTP status, content type, any redirect and the first part of the body, for both the listing and the profile/about request. Your credentials are read from the environment (not typed on the command line) and the token is never printed, so the output is safe to share after a quick look. If a response is classified wrongly, the output of this script is exactly what is needed to fix it.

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

- Feed routes, the home page and `/health` require an allowed client IP, or a valid `key=` matching `FEED_TOKEN` if you enabled it. `/ingest` and `/sources` ignore IPs and require `Authorization: Bearer <INGEST_TOKEN>`; they fail closed when the secret is unset or short. Tokens are compared in constant time and are never stored in cached feed bodies.
- The allowlist is fail-closed: missing, empty, malformed, or unmatched values deny access.
- The Worker checks the Cloudflare edge-provided `CF-Connecting-IP` header. Deploy behind Cloudflare and do not expose the Worker through an untrusted proxy that can forge this header.
- `workers_dev = false` disables the default `workers.dev` endpoint. Configure a Cloudflare-proxied custom hostname/route and keep it proxied.
- This is an IP restriction, not user authentication. Anyone sharing an allowed NAT/VPN egress IP can access the feeds. Keep the allowlist narrow and rotate it when your egress changes.
- `?s=` values are only **parsed**, never fetched: the host must be a Reddit hostname and the path must match a supported pattern, then it is mapped onto a fixed Reddit API route. Lookalike hosts, embedded credentials and ports are rejected.

## Using it

Paste any supported Reddit URL into a feed address:

```
https://rss.example.com/feed?s=https://reddit.com/u/example      (or just /?s=...)
https://rss.example.com/feed?s=https://www.reddit.com/r/selfhosted/top/?t=week
https://rss.example.com/s=https://reddit.com/r/selfhosted          (path form)
https://rss.example.com/r/selfhosted                                  (shortcut: Reddit path after your host)
https://rss.example.com/u/example                                     (shortcut)
https://rss.example.com/search?q=cats&sort=top                        (shortcut)
https://rss.example.com/feed?s=...&refresh=120&limit=50             (optional)
```

Supported: subreddits (`/r/x`, multis like `/r/a+b`, `/new|hot|top|rising|controversial|best`), subreddit comments, single threads, users (`/u/x`, `/user/x/comments`), and `/search?q=`. `old.`, `np.`, `new.` and `m.` hosts and `.rss`/`.json` suffixes are normalised, so every spelling of the same feed shares **one** cache row and one Reddit call. The older `/r/{sub}/.rss` style paths still work. Anything else returns a `404` (or `400` for a bad `s=`) whose body lists the accepted forms.

The feed's `atom:link rel="self"` echoes the exact URL you requested (so feed validators see a match), with any `key=` token removed. The cached body stores only a placeholder, so one cache row serves every spelling of a feed and tokens are never written to D1. If you use `FEED_BASE_URL`, its origin replaces the request's.

`limit` is 1–100 (default 25; keep it modest on the Workers free plan, which allows very little CPU per request). `t=hour|day|week|month|year|all` applies to top/controversial. `refresh=<minutes>` overrides the freshness window, clamped between `REFRESH_FLOOR_SECONDS` and the cache retention.

## Cache and upstream protection

- Freshness window: 60 minutes by default, per-feed override via `?refresh=` (never below the floor).
- Retention: cached feeds older than 24 hours are not served as cache; a scheduled cleanup blanks old bodies and drops feeds nobody has requested for 24 hours.
- Each feed is tracked in D1 (`last_requested_at`, last refresh, failures). Registration costs at most one write per feed per 10 minutes.
- **Failure backoff:** a failed refresh sets `next_attempt_at`. Temporary problems (Reddit server errors, rate limits) retry after 5 minutes, doubling to a 6 hour cap, and honouring Reddit's `Retry-After`. Feeds Reddit says are gone or off limits wait much longer: 12 hours for banned / not found / suspended, 6 hours for private or quarantined (see "When a feed cannot be fetched"). A dead feed is therefore not re-asked on every poll.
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

**Important caveat: unauthenticated Reddit JSON may no longer work at all.** The fetcher is written for plain `www.reddit.com/....json` requests from a home IP, and it has only ever been tested against a mock. Reports from 2026 say Reddit began answering unauthenticated `.json` requests with `403` (announced 28 May 2026, with further tightening in October), while the official OAuth API kept working. If that is what you see, the fetcher will pause itself on every run (a 403 without a Reddit `reason` is treated as a block) and Part 2 as designed cannot work without authentication. Check what your own IP gets before relying on it, and keep volume low either way, since Reddit's terms restrict scraping.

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
