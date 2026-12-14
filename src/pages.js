import { xml as esc } from './feed.js';
import { describeFailure } from './errors.js';

const CSS = `
:root{--bg:#f6f7f9;--card:#fff;--ink:#16191d;--mute:#5d6672;--line:#e3e6ea;--acc:#ff4500;--ok:#1a7f37;--warn:#9a6700;--bad:#cf222e;--code:#f1f3f5}
@media (prefers-color-scheme:dark){:root{--bg:#0e1013;--card:#171a1f;--ink:#e8eaed;--mute:#9aa4b0;--line:#272c33;--ok:#3fb950;--warn:#d29922;--bad:#f85149;--code:#20242b}}
[hidden]{display:none!important}*{box-sizing:border-box}html{-webkit-text-size-adjust:100%}
body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.55 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
main{max-width:56rem;margin:0 auto;padding:2rem 1rem 3rem}
header{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:.75rem;margin-bottom:1.5rem}
h1{font-size:1.6rem;margin:0}h2{font-size:1.05rem;margin:0 0 .75rem}
.lead{color:var(--mute);margin:.25rem 0 0}
.card{background:var(--card);border:1px solid var(--line);border-radius:.75rem;padding:1.1rem 1.25rem;margin-bottom:1rem}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(7.8rem,1fr));gap:.75rem;margin-bottom:1rem}
.stat{background:var(--card);border:1px solid var(--line);border-radius:.75rem;padding:.8rem 1rem}
.stat b{display:block;font-size:1.5rem;line-height:1.2}.stat span{color:var(--mute);font-size:.85rem}
.pill{display:inline-block;padding:.15rem .7rem;border-radius:99px;font-size:.85rem;font-weight:600;border:1px solid currentColor;text-decoration:none}
.ok{color:var(--ok)}.warn{color:var(--warn)}.bad{color:var(--bad)}.mute{color:var(--mute)}
a{color:var(--acc)}code,pre,output{font:.88rem ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
code{background:var(--code);padding:.1rem .35rem;border-radius:.3rem}
.scroll{overflow-x:auto}table{border-collapse:collapse;width:100%;font-size:.92rem}
th,td{text-align:left;padding:.45rem .6rem;border-bottom:1px solid var(--line);vertical-align:top}th{color:var(--mute);font-weight:600;white-space:nowrap}
tr:last-child td{border-bottom:0}td.n,th.n{text-align:right;white-space:nowrap}
label{display:block;font-size:.85rem;color:var(--mute);margin-bottom:.25rem}
input{width:100%;padding:.6rem .7rem;border:1px solid var(--line);border-radius:.5rem;background:var(--bg);color:var(--ink);font:inherit}
input:focus{outline:2px solid var(--acc);outline-offset:1px}
.row{display:flex;gap:.75rem;flex-wrap:wrap;margin-top:.75rem}.row>div{flex:1 1 8rem}
.out{margin-top:1rem;padding:.7rem .8rem;background:var(--code);border-radius:.5rem;word-break:break-all;min-height:2.6rem}
button,.btn{font:inherit;padding:.45rem .9rem;border-radius:.5rem;border:1px solid var(--line);background:var(--card);color:var(--ink);cursor:pointer;text-decoration:none;display:inline-block}
button:hover,.btn:hover{border-color:var(--acc)}.actions{margin-top:.6rem;display:flex;gap:.5rem;flex-wrap:wrap}
ul{margin:.25rem 0 0;padding-left:1.2rem}li{margin:.2rem 0}footer{color:var(--mute);font-size:.85rem;margin-top:1.5rem}
.banner{border:1px solid currentColor;border-radius:.75rem;padding:.8rem 1.1rem;margin-bottom:1rem;font-weight:600}
`;

function layout(title, body, nonce, script = '') {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><meta name="color-scheme" content="light dark"><title>${esc(title)}</title><style nonce="${nonce}">${CSS}</style></head><body><main>${body}</main>${script ? `<script nonce="${nonce}">${script}</script>` : ''}</body></html>`;
}
export const htmlCsp = (nonce) => `default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;

// ---------- helpers ----------
export function fmtBytes(n) {
  n = Number(n) || 0;
  if (n < 1024) return `${n} B`;
  const u = ['KB', 'MB', 'GB']; let i = -1;
  do { n /= 1024; i++; } while (n >= 1024 && i < u.length - 1);
  return `${n >= 100 ? n.toFixed(0) : n.toFixed(1)} ${u[i]}`;
}
export function fmtAgo(epoch, now) {
  if (!epoch) return 'never';
  const s = Math.max(0, now - Number(epoch));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m ago`;
  return `${Math.floor(s / 86400)}d ${Math.floor((s % 86400) / 3600)}h ago`;
}
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
const fmtDur = (s) => (s % 86400 === 0 && s >= 86400 ? plural(s / 86400, 'day') : s % 3600 === 0 && s >= 3600 ? plural(s / 3600, 'hour') : s % 60 === 0 ? plural(s / 60, 'minute') : plural(s, 'second'));
const num = (n) => Number(n || 0).toLocaleString('en-US');
const yn = (b) => (b ? '<span class="ok">set</span>' : '<span class="mute">not set</span>');

// ---------- landing page ----------
export function landingPage({ origin, version, cfg }, nonce) {
  const o = esc(origin);
  const rows = [
    ['Subreddit', 'https://www.reddit.com/r/selfhosted', 'also <code>r/a+b</code>, <code>/top?t=week</code>, <code>/comments</code>'],
    ['User', 'https://www.reddit.com/u/example', 'also <code>/user/NAME/comments</code>'],
    ['One thread', 'https://www.reddit.com/r/selfhosted/comments/abc123/', 'the post and its top comments'],
    ['Search', 'https://www.reddit.com/search?q=rss', 'add <code>&amp;sort=top</code>']
  ].map(([k, u, n]) => `<tr><td>${k}</td><td><code>${esc(u)}</code></td><td class="mute">${n}</td></tr>`).join('');
  const body = `
<header><div><h1>Reddit Feed Cache</h1><p class="lead">Any Reddit page as an RSS feed. Cached, rate-limited and kind to Reddit.</p></div><a class="pill" id="statuslink" href="/health">Status</a></header>
<section class="card"><h2>Make a feed</h2>
<label for="src">Reddit address</label><input id="src" type="url" inputmode="url" autocomplete="off" spellcheck="false" placeholder="https://www.reddit.com/r/selfhosted">
<div class="row"><div><label for="limit">Items (1&ndash;100)</label><input id="limit" type="number" min="1" max="100" placeholder="25"></div>
<div><label for="refresh">Refresh every (minutes)</label><input id="refresh" type="number" min="${Math.ceil(cfg.floor / 60)}" placeholder="${Math.round(cfg.minRefresh / 60)}"></div></div>
<div class="out"><output id="out" class="mute">Paste an address above to get your feed link.</output></div>
<div class="actions"><button type="button" id="copy">Copy link</button><a class="btn" id="open" href="#" target="_blank" rel="noopener" hidden>Open feed</a></div></section>
<section class="card"><h2>What works</h2><div class="scroll"><table><tbody>${rows}</tbody></table></div>
<p class="mute" style="margin:.75rem 0 0">Shortcuts also work: <code>${o}/r/selfhosted</code>, <code>${o}/u/example</code>, <code>${o}/?s=&lt;address&gt;</code>.</p></section>
<section class="card"><h2>Good to know</h2><ul>
<li>Feeds refresh at most every <b>${esc(fmtDur(cfg.minRefresh))}</b>; asking more often just returns the cached copy.</li>
<li>Posts include their images, galleries and video. Text is shown up to <b>${num(cfg.itemTextMaxChars)}</b> characters.</li>
<li>Subscribe in your reader using the link above; there is nothing to sign in to.</li></ul></section>
<footer>v${esc(version)} &middot; <a href="/health" id="footstatus">health &amp; cache details</a></footer>`;
  const script = `
const $=id=>document.getElementById(id), keep=new URLSearchParams(location.search).get('key');
if(keep){for(const id of['statuslink','footstatus'])$(id).href='/health?key='+encodeURIComponent(keep)}
let link='';
function build(){const v=$('src').value.trim();
 if(!v){link='';$('out').textContent='Paste an address above to get your feed link.';$('open').hidden=true;return}
 const u=new URL('/feed',location.origin);u.searchParams.set('s',v);
 const l=$('limit').value,r=$('refresh').value;if(l)u.searchParams.set('limit',l);if(r)u.searchParams.set('refresh',r);if(keep)u.searchParams.set('key',keep);
 link=u.toString();$('out').textContent=link;$('open').href=link;$('open').hidden=false}
for(const id of['src','limit','refresh'])$(id).addEventListener('input',build);
$('copy').addEventListener('click',async()=>{if(!link)return;try{await navigator.clipboard.writeText(link);$('copy').textContent='Copied'}catch{$('copy').textContent='Select and copy the link above'}setTimeout(()=>$('copy').textContent='Copy link',1800)});`;
  return layout('Reddit Feed Cache', body, nonce, script);
}

// ---------- health page ----------
export function healthPage(h, nonce) {
  const now = h.now;
  const cls = { ok: 'ok', warning: 'warn', error: 'bad' }[h.status];
  const label = { ok: 'All systems healthy', warning: 'Working, with warnings', error: 'Problem detected' }[h.status];
  const c = h.cache || {}, b = h.budget || {}, s = h.snapshots || {}, cf = h.config, k = h.configured;
  const stat = (v, l) => `<div class="stat"><b>${v}</b><span>${l}</span></div>`;
  const issues = [...(h.warnings || []), ...(h.errors || []), ...(h.hint ? [h.hint] : [])];
  const missing = (h.schema?.missing || []).map((m) => `<li><code>${esc(m.table)}</code>: ${m.columns.map((x) => `<code>${esc(x)}</code>`).join(', ')}</li>`).join('');
  const recent = (h.recent || []).map((r) => {
    const backing = Number(r.nextAttemptAt) > now;
    const why = r.failure ? describeFailure(r.failure, r.kind) : null;
    const retry = backing ? `, next check in ${Math.ceil((r.nextAttemptAt - now) / 60)}m` : '';
    const state = r.failCount > 0
      ? `<span class="bad">${why ? `${esc(r.failure.code)} (HTTP ${r.failure.status || '-'})${retry}<br><small>${esc(why.message)}</small>` : `failing (${r.failCount})${retry}${r.lastError ? `<br><small>${esc(String(r.lastError).slice(0, 120))}</small>` : ''}`}</span>`
      : (r.bytes ? '<span class="ok">ok</span>' : '<span class="mute">empty</span>');
    return `<tr><td>${esc(r.label || r.webUrl || '?')}<br><small class="mute">${esc(r.webUrl || '')}</small></td><td class="n">${num(r.items)}</td><td class="n">${fmtBytes(r.bytes)}</td><td>${fmtAgo(r.updatedAt, now)}</td><td>${fmtAgo(r.lastRequestedAt, now)}</td><td>${state}</td></tr>`;
  }).join('') || '<tr><td colspan="6" class="mute">No feeds requested yet.</td></tr>';
  const kv = (rows) => `<table><tbody>${rows.map(([a, v]) => `<tr><th>${a}</th><td>${v}</td></tr>`).join('')}</tbody></table>`;
  const body = `
<header><div><h1>Status</h1><p class="lead">Database, cache and configuration.</p></div><a class="pill" href="/">&larr; Home</a></header>
<div class="banner ${cls}">${label}${h.mode === 'snapshot' ? ' &middot; snapshot mode' : ''}</div>
${issues.length ? `<section class="card"><h2>Needs attention</h2><ul>${issues.map((i) => `<li>${esc(i)}</li>`).join('')}</ul>${missing ? `<p class="mute" style="margin:.75rem 0 .25rem">Missing from the database:</p><ul>${missing}</ul>` : ''}</section>` : ''}
<div class="grid">
${stat(num(c.feeds), 'feeds registered')}${stat(num(c.withContent), 'with cached content')}${stat(num(c.items), 'items cached')}${stat(fmtBytes(c.bytes), 'cache size')}
${stat(`${num(b.lastMinute)} / ${num(b.perMinuteLimit)}`, 'Reddit calls, last minute')}${stat(`${num(b.last24h)} / ${num(b.perDayLimit)}`, 'Reddit calls, last 24 h')}
</div>
${(h.failures || []).length ? `<section class="card"><h2>Why feeds are failing</h2><ul>${h.failures.map((f) => `<li><b>${esc(f.code)}</b> &times; ${num(f.feeds)} <span class="mute">&mdash; ${esc(describeFailure({ code: f.code }).message)}</span></li>`).join('')}</ul></section>` : ''}
<section class="card"><h2>Cache</h2>${kv([
    ['Up to date', `${num((c.withContent || 0) - (c.stale || 0))} of ${num(c.withContent)}`],
    ['Older than refresh window', `${num(c.stale)} <span class="mute">(refreshed the next time they are requested)</span>`],
    ['Refreshing now', num(c.refreshing)], ['Backing off after failures', num(c.backingOff)], ['Feeds with failures', num(c.failing)],
    ['Last updated', fmtAgo(c.newestUpdate, now)], ['Oldest cached copy', fmtAgo(c.oldestUpdate, now)], ['Last feed request', fmtAgo(c.lastRequest, now)]])}</section>
<section class="card"><h2>Recently requested feeds</h2><div class="scroll"><table><thead><tr><th>Feed</th><th class="n">Items</th><th class="n">Size</th><th>Updated</th><th>Requested</th><th>State</th></tr></thead><tbody>${recent}</tbody></table></div>${c.feeds > 25 ? `<p class="mute" style="margin:.75rem 0 0">Showing the 25 most recently requested of ${num(c.feeds)}.</p>` : ''}</section>
<section class="card"><h2>Database</h2>${kv([
    ['Connection', h.database.connected ? '<span class="ok">connected</span>' : '<span class="bad">unreachable</span>'],
    ['Schema', h.schema ? (h.schema.ok ? '<span class="ok">up to date</span>' : '<span class="bad">migrations missing</span>') : '<span class="bad">could not check</span>'],
    ['Stored captures', `${num(s.captures)} across ${num(s.feeds)} feeds (${fmtBytes(s.bytes)})`], ['Newest capture', fmtAgo(s.newest, now)]])}</section>
${cf ? `<section class="card"><h2>Configuration</h2>${kv([
    ['Mode', esc(cf.mode)], ['Refresh window', `${esc(fmtDur(cf.refreshMinSeconds))} (override floor ${esc(fmtDur(cf.refreshFloorSeconds))})`],
    ['Cache retention', esc(fmtDur(cf.servedUpToSeconds))], ['Post text limit', `${num(cf.itemTextMaxChars)} characters`],
    ['Image width limit', cf.imageMaxWidth ? `${num(cf.imageMaxWidth)} px` : 'original size'],
    ['Blocked media hosts', num(cf.mediaBlockedHosts)], ['NSFW media', cf.nsfwMedia ? 'shown' : 'hidden'], ['Snapshots kept', `${cf.snapshotKeep} per feed, ${cf.snapshotRetentionDays} days`]])}
<p class="mute" style="margin:.9rem 0 .25rem">Secrets (presence only, values are never shown)</p>${kv([
    ['Reddit credentials', yn(k.redditCredentials)], ['Reddit User-Agent', yn(k.userAgent)], ['Allowed IP entries', k.allowedIpEntries ? `<span class="ok">${k.allowedIpEntries}</span>` : '<span class="mute">none</span>'],
    ['FEED_TOKEN', yn(k.feedToken)], ['INGEST_TOKEN', yn(k.ingestToken)], ['ADMIN_TOKEN', yn(k.adminToken)]])}</section>` : ''}
<section class="card"><h2>Your connection</h2>${kv([['Address as Cloudflare sees it', `<code>${esc(h.viewer?.ip || 'unknown')}</code>`], ['Allowed by', esc(h.viewer?.via || 'unknown')]])}
<p class="mute" style="margin:.6rem 0 0">If feeds work from one device but not another, compare this address with your allowlist: IPv4 and IPv6 are different addresses.</p></section>
<footer>v${esc(h.version)} &middot; generated ${esc(h.generatedAt)} &middot; JSON: <code>/health?format=json</code> &middot; light check: <code>/health?format=text</code></footer>`;
  return layout('Status · Reddit Feed Cache', body, nonce);
}
