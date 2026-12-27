import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createNpr, parseDuration, parseNewscast, toStation, NEWSCAST_FEED } from './npr.js';

const feed = `<?xml version="1.0"?><rss xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd"><channel><title>NPR News Now</title>
<item><title><![CDATA[NPR News: 12-27-2026 2PM EST]]></title><pubDate>Sun, 27 Dec 2026 19:00:00 GMT</pubDate>
<enclosure url="https://play.podtrac.com/npr-500005/a.mp3?t=podcast&amp;e=1" length="1" type="audio/mpeg"/><itunes:duration>00:05:01</itunes:duration></item>
<item><title>Older</title><enclosure url="https://x/old.mp3"/></item></channel></rss>`;

const res = (body, status = 200) => ({ ok: status < 400, status, text: async () => (typeof body === 'string' ? body : JSON.stringify(body)) });

test('parseNewscast takes the newest episode with its audio, time and length', () => {
  assert.deepEqual(parseNewscast(feed), {
    title: 'NPR News: 12-27-2026 2PM EST',
    url: 'https://play.podtrac.com/npr-500005/a.mp3?t=podcast&e=1',
    published: Date.UTC(2026, 11, 27, 19),
    duration: 301,
  });
  assert.equal(parseNewscast('<rss></rss>'), null);
});

test('parseDuration reads h:m:s, m:s and plain seconds', () => {
  assert.equal(parseDuration('00:05:01'), 301);
  assert.equal(parseDuration('4:59'), 299);
  assert.equal(parseDuration('300'), 300);
  assert.equal(parseDuration('soon'), null);
});

test('newscast is cached and falls back to the last copy when NPR is down', async () => {
  let t = 0;
  let calls = 0;
  let up = true;
  const npr = createNpr({
    now: () => t,
    fetchImpl: async (url) => {
      calls++;
      assert.equal(url, NEWSCAST_FEED);
      if (!up) throw new Error('offline');
      return res(feed);
    },
  });
  assert.equal((await npr.newscast()).duration, 301);
  await npr.newscast();
  assert.equal(calls, 1);
  t += 10 * 60 * 1000;
  up = false;
  const stale = await npr.newscast();
  assert.equal(stale.stale, true);
  assert.equal(calls, 2);
});

test('newscast with no cache reports the outage', async () => {
  const npr = createNpr({ fetchImpl: async () => res('nope', 503) });
  await assert.rejects(npr.newscast(), { status: 502 });
});

test('toStation keeps only http streams and safe favicons', () => {
  assert.equal(toStation({ url: 'ftp://x' }), null);
  assert.deepEqual(
    toStation({ stationuuid: 'u1', name: ' CapRadio  News ', url: 'http://a', url_resolved: 'https://b/kxjz.mp3', state: 'California', countrycode: 'US', favicon: 'http://f', codec: 'MP3', bitrate: 128 }),
    { id: 'u1', name: 'CapRadio News', url: 'https://b/kxjz.mp3', where: 'California', favicon: '', codec: 'MP3', bitrate: 128 },
  );
});

test('stations merges name, state and tag matches, drops duplicates, and fails over to another mirror', async () => {
  const seen = [];
  const npr = createNpr({
    fetchImpl: async (url) => {
      seen.push(url);
      if (url.startsWith('https://all.')) throw new Error('down');
      if (url.includes('name=')) return res([{ stationuuid: 'a', name: 'KXJZ', url_resolved: 'https://s/kxjz' }]);
      if (url.includes('state=')) return res([{ stationuuid: 'a2', name: 'KXJZ dup', url_resolved: 'https://s/kxjz' }, { stationuuid: 'b', name: 'KXPR', url_resolved: 'https://s/kxpr' }]);
      return res([]);
    },
  });
  const list = await npr.stations('Sacramento');
  assert.deepEqual(list.map((s) => s.name), ['KXJZ', 'KXPR']);
  assert.ok(seen.some((u) => u.startsWith('https://de1.')));
  const before = seen.length;
  await npr.stations('sacramento');
  assert.equal(seen.length, before, 'cached by lowercased query');
});

test('stations reports when every mirror is down', async () => {
  const npr = createNpr({ fetchImpl: async () => { throw new Error('down'); } });
  await assert.rejects(npr.stations('kqed'), { status: 502 });
});
