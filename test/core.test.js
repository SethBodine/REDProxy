import test from 'node:test';
import assert from 'node:assert/strict';
import { ipAllowed, parseAllowlist } from '../src/ip-allowlist.js';
import { routeFeed, toRss, xml } from '../src/feed.js';

test('IPv4 exact and CIDR allowlist', () => {
  assert.equal(ipAllowed('192.0.2.14', parseAllowlist('192.0.2.14, 10.0.0.0/8')), true);
  assert.equal(ipAllowed('10.44.1.2', parseAllowlist('10.0.0.0/8')), true);
  assert.equal(ipAllowed('10.44.1.2', parseAllowlist('10.0.0.0/16')), false);
  assert.equal(ipAllowed('192.0.2.15', parseAllowlist('192.0.2.14')), false);
  assert.equal(ipAllowed('1.2.3.4', []), false);
});
test('IPv6 exact and CIDR', () => {
  assert.equal(ipAllowed('2001:db8::12', ['2001:db8::/32']), true);
  assert.equal(ipAllowed('2001:db9::12', ['2001:db8::/32']), false);
  assert.equal(ipAllowed('::1', ['::1']), true);
});
test('feed route accepts Reddit-only supported routes', () => {
  assert.match(routeFeed(new URL('https://x/r/selfhosted/top/.rss?t=week')).path, /^\/r\/selfhosted\/top\.json/);
  assert.equal(routeFeed(new URL('https://x/search.rss?q=cloud+security')).label, 'Reddit search: cloud security');
  assert.equal(routeFeed(new URL('https://x/https://evil.example/.rss')), null);
  assert.equal(routeFeed(new URL('https://x/r/test/top/.rss?t=invalid')), null);
});
test('XML escaping removes invalid control chars', () => {
  assert.equal(xml('A&B<\u0001'), 'A&amp;B&lt;');
});
test('RSS output is validly escaped and includes item identity', () => {
  const xmlText = toRss({ data: { children: [{ data: { id: 'abc', name: 't3_abc', title: 'A & B', author: 'u', permalink: '/r/x/comments/abc/', created_utc: 1, selftext: 'bad ]]> payload' } }] } }, 'feed', 'https://rss.example/feed');
  assert.match(xmlText, /A &amp; B/);
  assert.match(xmlText, /t3_abc/);
  assert.doesNotMatch(xmlText, /bad \]\]> payload/);
});


test('allowlist configuration fails closed on invalid entries and empty values', () => {
  assert.deepEqual(parseAllowlist(''), []);
  assert.deepEqual(parseAllowlist('203.0.113.4,not-an-ip'), []);
  assert.deepEqual(parseAllowlist('203.0.113.4/33'), []);
  assert.deepEqual(parseAllowlist('203.0.113.4,198.51.100.7'), ['203.0.113.4', '198.51.100.7']);
});
