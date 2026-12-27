// NPR widget backend. Two lookups, both free and keyless:
// - the latest NPR News Now episode (the 5-minute hourly newscast) from NPR's podcast feed;
// - radio station search on Radio Browser (radio-browser.info), so the widget can find
//   a station's live stream by name, call sign or city instead of a hand-typed URL.
// The audio itself is played by the browser straight from NPR's / the station's servers.

import { decode } from './news.js';

export const NEWSCAST_FEED = 'https://feeds.npr.org/500005/podcast.xml';
// Radio Browser asks clients to pick any of its mirrors; all.* is a round-robin name.
export const RADIO_BROWSER = [
  'https://all.api.radio-browser.info',
  'https://de1.api.radio-browser.info',
  'https://fi1.api.radio-browser.info',
  'https://de2.api.radio-browser.info',
];
const NEWSCAST_TTL = 3 * 60 * 1000;
const SEARCH_TTL = 60 * 60 * 1000;
const TIMEOUT = 10_000;
const UA = 'PiDisplay/1.0';

export class NprError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function tag(xml, name) {
  const re = new RegExp(`<${name.replace(':', '\\:')}(?:\\s[^>]*)?>([\\s\\S]*?)</${name.replace(':', '\\:')}>`, 'i');
  const m = xml.match(re);
  return m ? decode(m[1]).replace(/<[^>]*>/g, '').trim() : '';
}

/** "00:05:01", "5:01" or "301" -> seconds; null if unreadable. */
export function parseDuration(s) {
  const parts = String(s ?? '').trim().split(':').map(Number);
  if (!parts.length || parts.some((n) => !Number.isFinite(n))) return null;
  return parts.reduce((total, n) => total * 60 + n, 0) || null;
}

/** Latest episode of a podcast feed: { title, url, published, duration } or null. */
export function parseNewscast(xml) {
  for (const [, item] of String(xml).matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/gi)) {
    const enclosure = item.match(/<enclosure\b[^>]*\burl\s*=\s*["']([^"']+)["']/i);
    const url = enclosure ? decode(enclosure[1]).trim() : '';
    if (!/^https?:\/\//.test(url)) continue;
    const published = Date.parse(tag(item, 'pubDate'));
    return {
      title: tag(item, 'title') || 'NPR News Now',
      url,
      published: Number.isFinite(published) ? published : null,
      duration: parseDuration(tag(item, 'itunes:duration')),
    };
  }
  return null;
}

/** Radio Browser station -> the fields the widget uses; null if it has no usable stream. */
export function toStation(s) {
  const url = String(s?.url_resolved || s?.url || '').trim();
  if (!/^https?:\/\//.test(url)) return null;
  const where = [s.state, s.countrycode === 'US' ? '' : s.country].filter(Boolean).join(', ');
  return {
    id: String(s.stationuuid || url),
    name: String(s.name ?? '').replace(/\s+/g, ' ').trim() || 'Station',
    url,
    where,
    favicon: /^https:\/\//.test(s.favicon ?? '') ? s.favicon : '',
    codec: String(s.codec ?? ''),
    bitrate: Number(s.bitrate) || 0,
  };
}

export function createNpr({ fetchImpl = globalThis.fetch, now = () => Date.now() } = {}) {
  let newscastCache = null; // { at, value }
  let newscastInflight = null;
  const searches = new Map(); // query -> { at, value }
  let mirror = 0; // the Radio Browser mirror that last answered

  async function getText(url) {
    let res;
    try {
      res = await fetchImpl(url, { signal: AbortSignal.timeout(TIMEOUT), headers: { 'User-Agent': UA } });
    } catch (err) {
      throw new NprError(502, `Couldn't reach ${new URL(url).host} (${err.message})`);
    }
    if (!res.ok) throw new NprError(502, `${new URL(url).host} returned ${res.status}`);
    return res.text();
  }

  /** The newest hourly newscast. Kept a few minutes; the last good copy is used through outages. */
  async function newscast() {
    if (newscastCache && now() - newscastCache.at < NEWSCAST_TTL) return newscastCache.value;
    newscastInflight ??= getText(NEWSCAST_FEED)
      .then((xml) => {
        const value = parseNewscast(xml);
        if (!value) throw new NprError(502, 'The NPR newscast feed had no episode');
        newscastCache = { at: now(), value };
        return value;
      })
      .finally(() => (newscastInflight = null));
    try {
      return await newscastInflight;
    } catch (err) {
      if (newscastCache) return { ...newscastCache.value, stale: true };
      throw err;
    }
  }

  async function radioBrowser(pathAndQuery) {
    let lastErr;
    for (let i = 0; i < RADIO_BROWSER.length; i++) {
      const host = RADIO_BROWSER[(mirror + i) % RADIO_BROWSER.length];
      try {
        const data = JSON.parse(await getText(host + pathAndQuery));
        mirror = (mirror + i) % RADIO_BROWSER.length;
        return Array.isArray(data) ? data : [];
      } catch (err) {
        lastErr = err;
      }
    }
    throw lastErr instanceof NprError ? lastErr : new NprError(502, 'Station search is unavailable');
  }

  /**
   * Stations matching q (name, call sign or city), best voted first. A blank q lists
   * popular NPR stations. Results are de-duplicated by stream URL.
   */
  async function stations(q = '') {
    const query = String(q).trim().slice(0, 60);
    const key = query.toLowerCase();
    const hit = searches.get(key);
    if (hit && now() - hit.at < SEARCH_TTL) return hit.value;
    const common = 'hidebroken=true&order=votes&reverse=true&limit=25';
    const calls = query
      ? [
          `/json/stations/search?name=${encodeURIComponent(query)}&${common}`,
          // Cities and states: "Sacramento" finds stations there even if the name doesn't say so.
          `/json/stations/search?state=${encodeURIComponent(query)}&tag=npr&${common}`,
          `/json/stations/search?tag=${encodeURIComponent(query.toLowerCase())}&${common}`,
        ]
      : [`/json/stations/search?tag=npr&countrycode=US&${common}`];
    const results = await Promise.allSettled(calls.map((c) => radioBrowser(c)));
    if (results.every((r) => r.status === 'rejected')) throw results[0].reason;
    const seen = new Set();
    const value = [];
    for (const r of results) {
      if (r.status !== 'fulfilled') continue;
      for (const raw of r.value) {
        const s = toStation(raw);
        if (!s || seen.has(s.url)) continue;
        seen.add(s.url);
        value.push(s);
      }
    }
    const top = value.slice(0, 25);
    searches.set(key, { at: now(), value: top });
    if (searches.size > 200) searches.delete(searches.keys().next().value);
    return top;
  }

  return { newscast, stations };
}
