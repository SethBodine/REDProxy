import test from 'node:test';
import assert from 'node:assert/strict';
import { toRss } from '../src/feed.js';

const post = (data) => toRss({ kind: 'Listing', data: { children: [{ kind: 't3', data: { name: 't3_x', title: 'T', author: 'a', permalink: '/r/x/comments/x/', created_utc: 1700000000, subreddit: 'x', ...data } }] } }, 'L', 'https://s.example/f', 'https://www.reddit.com/r/x/');
const desc = (xml) => xml.match(/<description><!\[CDATA\[([\s\S]*?)\]\]><\/description>/g).pop();

test('YouTube link post: Reddit preview image, linked to the video, full-size source, no dimensions', () => {
  const xml = post({ is_self: false, url: 'https://youtu.be/vZKMlqAm5k8', post_hint: 'rich:video', preview: { images: [{ source: { url: 'https://external-preview.redd.it/abc.jpg?width=1280&height=720&auto=webp&s=sig', width: 1280, height: 720 }, resolutions: [{ url: 'https://external-preview.redd.it/abc.jpg?width=108&s=small', width: 108 }] }] } });
  assert.match(desc(xml), /<a href="https:\/\/youtu\.be\/vZKMlqAm5k8"><img src="https:\/\/external-preview\.redd\.it\/abc\.jpg\?width=1280&amp;height=720&amp;auto=webp&amp;s=sig" alt="T"\/><\/a>/);
  assert.doesNotMatch(xml, /width=108/, 'never picks a smaller rendition');
  assert.doesNotMatch(desc(xml), /<img[^>]*(width|height)=\"\d/, 'no width/height attributes: the client sizes it');
});

test('direct i.redd.it image', () => {
  const xml = post({ is_self: false, post_hint: 'image', url: 'https://i.redd.it/smmx6wed157i1.jpeg' });
  assert.match(desc(xml), /<p><img src="https:\/\/i\.redd\.it\/smmx6wed157i1\.jpeg" alt="T"\/><\/p>/);
});

test('gallery: all valid images in order, original size via i.redd.it, captions, bad entries skipped', () => {
  const xml = post({ is_gallery: true, gallery_data: { items: [{ media_id: 'aaa111', caption: 'first <b>' }, { media_id: 'bbb222' }, { media_id: 'gone33' }, { media_id: '../evil' }] },
    media_metadata: { aaa111: { status: 'valid', e: 'Image', m: 'image/jpg', s: { u: 'https://preview.redd.it/aaa111.jpg?width=640&s=x' } }, bbb222: { status: 'valid', e: 'AnimatedImage', m: 'image/gif', s: { gif: 'https://i.redd.it/bbb222.gif' } }, gone33: { status: 'failed' } } });
  const d = desc(xml);
  assert.ok(d.indexOf('aaa111.jpg') < d.indexOf('bbb222.gif'));
  assert.match(d, /src="https:\/\/i\.redd\.it\/aaa111\.jpg"/);
  assert.match(d, /src="https:\/\/i\.redd\.it\/bbb222\.gif"/);
  assert.match(d, /first &lt;b&gt;/);
  assert.doesNotMatch(d, /gone33|evil|width=640/);
});

test('Reddit-hosted video: HLS first (has audio), MP4 fallback, poster from preview', () => {
  const xml = post({ is_video: true, post_hint: 'hosted:video', media: { reddit_video: { fallback_url: 'https://v.redd.it/zz/DASH_720.mp4?source=fallback', hls_url: 'https://v.redd.it/zz/HLSPlaylist.m3u8?a=1&v=1', is_gif: false } }, preview: { images: [{ source: { url: 'https://preview.redd.it/p.jpg?width=1080&s=s' } }] } });
  const d = desc(xml);
  assert.match(d, /<video controls preload="none" poster="https:\/\/preview\.redd\.it\/p\.jpg\?width=1080&amp;s=s">/);
  assert.ok(d.indexOf('mpegurl') < d.indexOf('video/mp4'));
  assert.match(d, /HLSPlaylist\.m3u8\?a=1&amp;v=1/);
  assert.doesNotMatch(d, /autoplay/);
});

test('GIF posts (Reddit MP4 variant) become looping muted video', () => {
  const xml = post({ post_hint: 'image', url: 'https://i.redd.it/g.gif', preview: { images: [{ source: { url: 'https://preview.redd.it/g.gif?s=s' }, variants: { mp4: { source: { url: 'https://preview.redd.it/g.gif?format=mp4&s=m' } } } }] } });
  assert.match(desc(xml), /<video controls[^>]*loop muted playsinline[^>]*><source src="https:\/\/preview\.redd\.it\/g\.gif\?format=mp4&amp;s=m"/);
});

test('crossposts use the parent post media', () => {
  const xml = post({ crosspost_parent_list: [{ post_hint: 'image', url: 'https://i.redd.it/parent.png' }], url: 'https://www.reddit.com/r/y/comments/1/' });
  assert.match(desc(xml), /src="https:\/\/i\.redd\.it\/parent\.png"/);
});

const postWith = (data, opts) => toRss({ data: { children: [{ kind: 't3', data: { name: 't3_x', title: 'T', author: 'a', permalink: '/r/x/comments/x/', created_utc: 1700000000, ...data } }] } }, 'L', 'https://s.example/f', '', opts);

test('open policy: images, video and link previews from ANY public https host are embedded (imgur, redgifs...)', () => {
  assert.match(desc(post({ post_hint: 'image', url: 'https://i.imgur.com/abc.jpg' })), /<img src="https:\/\/i\.imgur\.com\/abc\.jpg"/);
  assert.match(desc(post({ url: 'https://media.redgifs.com/CleverName.mp4' })), /<video controls preload="none"><source src="https:\/\/media\.redgifs\.com\/CleverName\.mp4" type="video\/mp4"\/>/);
  assert.match(desc(post({ url: 'https://cdn.example.org/clip.webm' })), /type="video\/webm"/);
  assert.match(desc(post({ url: 'https://i.imgur.com/xyz.gifv' })), /<video controls[^>]*loop muted playsinline[^>]*><source src="https:\/\/i\.imgur\.com\/xyz\.mp4"/);
});

test('RedGifs-style link post: oembed thumbnail used when there is no Reddit preview, linked to the target', () => {
  const xml = post({ is_self: false, post_hint: 'rich:video', url: 'https://www.redgifs.com/watch/clevername', media: { type: 'redgifs.com', oembed: { thumbnail_url: 'https://media.redgifs.com/CleverName-poster.jpg', html: '<iframe src="https://www.redgifs.com/ifr/clevername"></iframe>' } } });
  const d = desc(xml);
  assert.match(d, /<a href="https:\/\/www\.redgifs\.com\/watch\/clevername"><img src="https:\/\/media\.redgifs\.com\/CleverName-poster\.jpg"/);
  assert.doesNotMatch(d, /<iframe/, 'iframes are never embedded');
});

test('blocklist: listed hosts and their subdomains are not embedded (but stay as plain links); others unaffected', () => {
  const opts = { blockedHosts: ['tracker.example', 'redgifs.com'] };
  for (const url of ['https://tracker.example/p.png', 'https://cdn.tracker.example/p.png', 'https://media.redgifs.com/x.mp4']) {
    const d = desc(postWith({ post_hint: 'image', url }, opts));
    assert.doesNotMatch(d, /<img|<video|<source|\bsrc=/, url);
    assert.match(d, new RegExp(`<a href="${url.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}">Linked content`), 'link preserved');
  }
  assert.match(desc(postWith({ post_hint: 'image', url: 'https://i.imgur.com/ok.jpg' }, opts)), /<img src="https:\/\/i\.imgur\.com\/ok\.jpg"/);
  assert.match(desc(postWith({ post_hint: 'image', url: 'https://nottracker.example/ok.jpg' }, opts)), /<img/, 'suffix match is on whole labels only');
  // blocklist also applies to Reddit-provided fields (previews, thumbnails)
  assert.doesNotMatch(desc(postWith({ preview: { images: [{ source: { url: 'https://external-preview.redd.it/a.jpg?s=1' } }] } }, { blockedHosts: ['redd.it'] })), /<img/);
});

test('SAFETY FLOOR (not configurable): http, credentials, ports, IP literals, localhost/internal names, javascript: are never embedded', () => {
  for (const url of ['http://i.imgur.com/x.png', 'https://user:pw@i.imgur.com/x.png', 'https://i.imgur.com:8443/x.png', 'https://192.168.1.10/x.png', 'https://10.0.0.1/x.png',
    'https://[::1]/x.png', 'https://127.0.0.1/x.png', 'https://0x7f.1/x.png', 'https://localhost/x.png', 'https://printer.local/x.png', 'https://nas.internal/x.png', 'https://router/x.png', 'javascript:alert(1)', 'data:image/png;base64,AAAA', 'file:///etc/passwd']) {
    assert.doesNotMatch(desc(post({ post_hint: 'image', url })), /<img|<video|<source|\bsrc=|poster=/, url);
  }
  for (const data of [
    { preview: { images: [{ source: { url: 'http://external-preview.redd.it/p.jpg' } }] }, url: 'https://news.example/a' },
    { thumbnail: 'javascript:alert(1)' }, { thumbnail: 'https://169.254.169.254/latest/meta-data' },
    { media: { reddit_video: { fallback_url: 'https://localhost/v.mp4', hls_url: 'http://x.example/v.m3u8' } } },
    { is_gallery: true, gallery_data: { items: [{ media_id: 'abc' }] }, media_metadata: { abc: { status: 'valid', s: { u: 'https://10.1.1.1/a.jpg' } } } }
  ]) {
    assert.doesNotMatch(desc(post(data)), /<img|<video|<source|\bsrc=|poster=|javascript:/, JSON.stringify(data));
  }
});

test('self/default thumbnails and plain text posts produce no media', () => {
  assert.doesNotMatch(desc(post({ thumbnail: 'self', is_self: true, selftext: 'hi' })), /<img/);
  assert.doesNotMatch(desc(post({ thumbnail: 'default', url: 'https://news.example/a' })), /<img/);
});

test('NSFW and spoiler media hidden by default with a reader-facing note, shown when INCLUDE_NSFW_MEDIA is on', () => {
  const data = { over_18: true, post_hint: 'image', url: 'https://i.redd.it/n.jpg' };
  const hidden = desc(post(data));
  assert.doesNotMatch(hidden, /<img/);
  assert.match(hidden, /Media hidden: this post is marked NSFW\. Open it on Reddit to view\./);
  assert.doesNotMatch(hidden, /INCLUDE_NSFW_MEDIA/, 'no operator instructions inside feed content');
  assert.match(desc(toRss({ data: { children: [{ kind: 't3', data: { name: 't3_n', title: 'T', permalink: '/r/x/comments/n/', ...data } }] } }, 'L', 'https://s.example/f', '', { nsfwMedia: true })), /<img src="https:\/\/i\.redd\.it\/n\.jpg"/);
  const spoiler = desc(post({ spoiler: true, post_hint: 'image', url: 'https://i.redd.it/s.jpg' }));
  assert.doesNotMatch(spoiler, /<img/);
  assert.match(spoiler, /marked as a spoiler/);
});

test('NSFW/spoiler posts WITHOUT media get no "media hidden" note (text posts, plain links)', () => {
  for (const data of [{ over_18: true, is_self: true, selftext: 'just words', thumbnail: 'nsfw' }, { spoiler: true, is_self: true, selftext: 'x', thumbnail: 'spoiler' }, { over_18: true, is_self: false, url: 'https://news.example/a', thumbnail: 'default' }]) {
    const d = desc(post(data));
    assert.doesNotMatch(d, /Media hidden/, JSON.stringify(data));
  }
  assert.match(desc(post({ over_18: true, is_self: true, selftext: 'just words' })), /just words/, 'text is still shown');
});

test('malformed media data never breaks the item or the feed', () => {
  const xml = post({ is_gallery: true, gallery_data: 'nope', media_metadata: 5, media: { reddit_video: 7 }, preview: { images: 'x' }, thumbnail: 42 });
  assert.match(xml, /<item>/);
  assert.match(xml, /<\/rss>$/);
});

import { parseHostList, config } from '../src/config.js';
test('MEDIA_BLOCKED_HOSTS parsing: separators, case, wildcards, dedupe; invalid entries skipped without discarding the rest', () => {
  assert.deepEqual(parseHostList('Tracker.Example, *.ads.example;  .cdn.bad.example  tracker.example'), ['tracker.example', 'ads.example', 'cdn.bad.example']);
  assert.deepEqual(parseHostList('good.example, not a host!, http://x.example, localhost, bad_host.example, ok.example'), ['good.example', 'ok.example']);
  assert.deepEqual(parseHostList(undefined), []);
  assert.deepEqual(parseHostList(''), []);
  assert.deepEqual(config({ MEDIA_BLOCKED_HOSTS: 'a.example' }).mediaBlockedHosts, ['a.example']);
  assert.deepEqual(config({}).mediaBlockedHosts, []);
});
