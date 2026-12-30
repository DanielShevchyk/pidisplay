// PiDisplay backend: serves the built UI, persists layout and widget data as
// JSON files, and pushes live events (notifications, data changes) over SSE.
// Dependency-free on purpose so it runs on a bare Raspberry Pi Node install.
import http from 'node:http';
import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createWeather, WeatherError } from './weather.js';
import { createNews, NewsError } from './news.js';
import { createSnow, SnowError } from './snow.js';
import { createNpr, NprError } from './npr.js';
import { createSystem } from './system.js';
import { createCalendar, CalendarError } from './calendar.js';
import { createGoogleCalendar, GoogleCalendarError } from './google-calendar.js';
import { createKiosk } from './kiosk.js';
import { createNetwork, NetworkError } from './network.js';
import { createTimers, TimersError } from './timers.js';
import { createReminders, RemindersError } from './reminders.js';
import { createTrash, TrashError } from './trash.js';
import { createSpotify, SpotifyError } from './spotify.js';
import { createAudio, AudioError } from './audio.js';
import { createStocks, StocksError } from './stocks.js';
import { createPhotos, PhotosError } from './photos.js';
import { createVoice, VoiceError } from './voice.js';
import { createSleep, SleepError } from './sleep.js';
import { createYouTube, YouTubeError } from './youtube.js';
import { createFaresConfig, FaresConfigError } from './fares-config.js';
import { createCheckin, CheckinError } from './checkin.js';
import { createCheckinLifting } from './checkin-lifting.js';
import { createVacuum, VacuumError } from './vacuum.js';
import { createStrava, StravaError } from './strava.js';
import { createLgTv, TvError } from './lgtv.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MAX_BODY = 1024 * 1024;
const MAX_NOTIFICATIONS = 100;
const STORE_KEY = /^[a-zA-Z0-9._-]{1,120}$/;
const LEVELS = new Set(['info', 'success', 'warning', 'alert']);
// Ticket links the Fares widget may push to the phone.
const TICKET_HOSTS = new Set(['www.google.com', 'google.com', 'www.aviasales.com', 'aviasales.com', 'tp.media']);
// Travelpayouts short affiliate links: <brand>.tp.st, e.g. aviasales.tp.st/AbC123.
const isTicketHost = (host) => TICKET_HOSTS.has(host) || host.endsWith('.tp.st');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

async function readJson(file, fallback) {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') return fallback;
    throw err;
  }
}

// Write to a temp file then rename, so a power cut never leaves half a file.
async function writeJson(file, value, indent = 2) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  // Unique per write: two saves of the same key can overlap.
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(value, null, indent));
  await fs.rename(tmp, file);
}

async function readBody(req) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) throw new HttpError(413, 'Body too large');
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null');
  } catch {
    throw new HttpError(400, 'Invalid JSON');
  }
}

function send(res, status, body) {
  res.writeHead(status, { 'Content-Type': MIME['.json'], 'Cache-Control': 'no-store' });
  res.end(body === undefined ? '' : JSON.stringify(body));
}

function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

/** A small standalone page for the Spotify sign-in redirect, shown in whichever browser signed in. */
function sendPage(res, status, title, message, returnTo) {
  const back = returnTo
    ? `<p><a href="${escapeHtml(returnTo)}">Back to the dashboard</a></p><script>setTimeout(() => location.replace(${JSON.stringify(returnTo)}), 2500)</script>`
    : '<p>You can close this tab.</p>';
  res.writeHead(status, { 'Content-Type': MIME['.html'], 'Cache-Control': 'no-store' });
  res.end(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title>
<style>body{font:20px system-ui,sans-serif;background:#0b0e13;color:#eef2f7;display:grid;place-items:center;min-height:90vh;margin:0;text-align:center;padding:16px}a{color:#4da3ff}h1{font-size:30px}</style></head>
<body><main><h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p>${back}</main></body></html>`);
}

function validateLayout(layout) {
  const ok =
    layout &&
    typeof layout === 'object' &&
    layout.settings &&
    typeof layout.settings === 'object' &&
    Array.isArray(layout.pages) &&
    layout.pages.length > 0 &&
    layout.pages.every((p) => p && typeof p.id === 'string' && Array.isArray(p.tiles)) &&
    layout.topBar &&
    Array.isArray(layout.topBar.left) &&
    Array.isArray(layout.topBar.right);
  if (!ok) throw new HttpError(400, 'Invalid layout');
}

/** How often the server looks for a new Farewatcher summary. */
const FARES_WATCH_MS = 10_000;

export function createServer({
  dataDir = process.env.PIDISPLAY_DATA || path.join(ROOT, 'data'),
  distDir = path.join(ROOT, 'dist'),
  defaultLayoutFile = path.join(ROOT, 'server', 'default-layout.json'),
  fetchImpl = globalThis.fetch,
  system = createSystem(),
  kiosk = createKiosk(),
  network = createNetwork(),
  audio = createAudio(),
  spotify = undefined,
  tv = undefined,
  timerTickMs = 1000,
  stocksAutoStart = true,
  photos = undefined,
  sleep = undefined,
  youtube = undefined,
  vacuum = undefined,
  strava = undefined,
  stravaAutoStart = true,
  googleCalendar = undefined,
  googleCalendarAutoStart = true,
  // Stand-in for the Dreame cloud (tests and demo screenshots).
  vacuumCloudFactory = undefined,
  startSleep = false,
  // Farewatcher's own config: the ntfy topic used by "Send to phone" for ticket links.
  faresConfigFile = process.env.FAREWATCHER_CONFIG || path.join(os.homedir(), 'fare_watch', 'config.json'),
  faresSettings = undefined,
  // The lifting tracker (lifting/, a Python service), shown under /lifting/.
  liftingUrl = process.env.LIFTING_URL || 'http://127.0.0.1:8090',
  // Stand-in for the lifting service's JSON API (tests); the default uses fetch.
  liftingFetchJson = undefined,
} = {}) {
  const layoutFile = path.join(dataDir, 'layout.json');
  const notificationsFile = path.join(dataDir, 'notifications.json');
  const storeDir = path.join(dataDir, 'store');
  // Written by Farewatcher (Python, systemd timer) after each run; read-only here.
  const faresFile = path.join(dataDir, 'farewatcher.json');
  // Editing that config from the Fares widget; earlier versions kept for undo.
  faresSettings ??= createFaresConfig({
    configFile: faresConfigFile,
    historyDir: path.join(dataDir, 'farewatcher-config-history'),
    summaryFile: faresFile,
    readSummary: () => readJson(faresFile, null),
  });
  const clients = new Set();
  const alertsSeenFile = path.join(dataDir, 'weather-alerts-seen.json');
  const weather = createWeather({
    fetchImpl,
    notify: (n) => void addNotification({ ...n, source: 'Weather' }).catch(() => {}),
    alertsSeen: { load: () => readJson(alertsSeenFile, []), save: (ids) => writeJson(alertsSeenFile, ids) },
  });
  const news = createNews({ fetchImpl });
  const snow = createSnow({ fetchImpl });
  const npr = createNpr({ fetchImpl });
  // Secret iCal feed URLs, edited by hand on the Pi; see docs/CALENDAR.md.
  // Google accounts signed in for reading and writing (tokens in google-calendar.json, mode 600); see docs/CALENDAR.md.
  googleCalendar ??= createGoogleCalendar({
    configFile: path.join(dataDir, 'google-calendar.json'),
    shiftsFile: path.join(dataDir, 'calendar-shifts.json'),
    redirectUri: `http://127.0.0.1:${Number(process.env.PORT) || 8080}/api/google/callback`,
    fetchImpl,
    notify: (n) => void addNotification({ ...n, source: 'Calendar' }).catch(() => {}),
  });
  if (googleCalendarAutoStart) googleCalendar.start();
  const calendar = createCalendar({ configFile: path.join(dataDir, 'calendars.json'), fetchImpl, google: googleCalendar });
  // Spotify tokens, plus librespot's cache, which holds its login once it has been linked.
  // The LG TV's address and pairing key, so music can be started on it; see docs/SPOTIFY.md.
  tv ??= createLgTv({ configFile: path.join(dataDir, 'lgtv.json'), fetchImpl });
  spotify ??= createSpotify({
    wakeTv: async () => ((await tv.status()).linked ? tv.openSpotify() : null),
    tvVolume: {
      // Over the remote's held connection, so Spotify's polling doesn't reconnect each time.
      get: async () => {
        const t = await tv.getState();
        return t.on ? { volume: t.volume ?? null, output: t.output ?? '', muted: Boolean(t.muted) } : null;
      },
      // One remote press: the only volume control that works through a soundbar on HDMI ARC.
      step: async (dir) => ((await tv.status()).linked ? tv.press({ action: dir > 0 ? 'volumeUp' : 'volumeDown' }) : null),
      mute: async (on) => ((await tv.status()).linked ? tv.press({ action: 'mute', mute: on }) : null),
      set: async (percent) => ((await tv.status()).linked ? tv.setVolume(percent) : null),
    },
    linkedTv: async () => {
      const t = await tv.status();
      return t.linked ? { name: t.name } : null;
    },
    configFile: path.join(dataDir, 'spotify.json'),
    receiverCacheDir: path.join(dataDir, 'spotify-cache'),
    redirectUri: `http://127.0.0.1:${Number(process.env.PORT) || 8080}/api/spotify/callback`,
    fetchImpl,
  });

  // Photo files in photos/ (one folder per album), resized copies in photos-cache/,
  // Google Photos shared-album links in photos.json; see deploy/photos.ps1.
  photos ??= createPhotos({
    dir: path.join(dataDir, 'photos'),
    cacheDir: path.join(dataDir, 'photos-cache'),
    configFile: path.join(dataDir, 'photos.json'),
    fetchImpl,
  });

  function broadcast(event, data) {
    const msg = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of clients) res.write(msg);
  }

  // Serialized so two notifications arriving together can't drop one another.
  let notifyQueue = Promise.resolve();
  function addNotification({ title, body, source, level }) {
    const n = {
      id: crypto.randomUUID(),
      title: title.slice(0, 200),
      body: typeof body === 'string' ? body.slice(0, 2000) : '',
      source: typeof source === 'string' ? source.slice(0, 60) : 'system',
      level: LEVELS.has(level) ? level : 'info',
      time: new Date().toISOString(),
    };
    const done = notifyQueue.then(async () => {
      const list = await readJson(notificationsFile, []);
      // The same alert again (same source and title) replaces the old entry and counts up,
      // so a repeating alert is one line in the bell, not dozens.
      const prev = list.find((x) => x.source === n.source && x.title === n.title);
      if (prev) {
        n.count = (prev.count ?? 1) + 1;
        n.replaces = prev.id;
      }
      const rest = prev ? list.filter((x) => x !== prev) : list;
      const { replaces, ...saved } = n;
      await writeJson(notificationsFile, [saved, ...rest].slice(0, MAX_NOTIFICATIONS));
      broadcast('notification', n);
      return n;
    });
    notifyQueue = done.catch((err) => console.error('Saving notification failed', err));
    return done;
  }

  // Screen sleep hours in sleep.json. Ringing alarms, timers and reminders light the screen.
  const sleepFile = path.join(dataDir, 'sleep.json');
  sleep ??= createSleep({
    load: () => readJson(sleepFile, null),
    save: (value) => writeJson(sleepFile, value),
    broadcast: (s) => broadcast('sleep', s),
  });
  if (startSleep) sleep.start();
  // Same flag: only the real server keeps the System widget's rolling history.
  if (startSleep) system.start?.();
  let ringingIds = new Set();
  function wakeForNewRinging(snapshot) {
    const now = new Set([...snapshot.timers, ...snapshot.alarms].filter((x) => x.state === 'ringing').map((x) => x.id));
    if ([...now].some((id) => !ringingIds.has(id))) sleep.wake('alarm');
    ringingIds = now;
  }

  const timersFile = path.join(dataDir, 'timers.json');
  const timers = createTimers({
    load: () => readJson(timersFile, null),
    save: (value) => writeJson(timersFile, value),
    notify: (n) => void addNotification({ ...n, source: 'Timers' }).catch(() => {}),
    broadcast: (snapshot) => {
      wakeForNewRinging(snapshot);
      broadcast('timers', snapshot);
    },
    tickMs: timerTickMs,
  });

  const remindersFile = path.join(dataDir, 'reminders.json');
  const reminders = createReminders({
    load: () => readJson(remindersFile, null),
    save: (value) => writeJson(remindersFile, value),
    notify: (n) => void addNotification({ ...n, source: 'Reminders' }).catch(() => {}),
    broadcast: (snapshot) => broadcast('reminders', snapshot),
    sound: (s) => {
      sleep.wake('reminder');
      broadcast('reminder-sound', s);
    },
    tickMs: timerTickMs,
  });

  // Trash day: pickup schedule and take-the-bins-out reminders (raised through reminders).
  const trashFile = path.join(dataDir, 'trash.json');
  const trash = createTrash({
    load: () => readJson(trashFile, null),
    save: (value) => writeJson(trashFile, value),
    broadcast: (snapshot) => broadcast('trash', snapshot),
    reminders,
    tickMs: Math.max(timerTickMs, 1000) * 30,
  });

  // Morning check-in questions, settings and every day's answers.
  const checkinFile = path.join(dataDir, 'checkin.json');
  const checkin = createCheckin({
    load: () => readJson(checkinFile, null),
    save: (value) => writeJson(checkinFile, value),
    broadcast: (snapshot) => broadcast('checkin', snapshot),
  });
  checkin.start();
  // Lifting days next to the check-in trends, read from the lifting service.
  const checkinLifting = createCheckinLifting({ liftingUrl, fetchJson: liftingFetchJson });

  // Watchlist and alerts in stocks.json; the optional Twelve Data key in stocks-key.json
  // (a secret, written by deploy/stocks.ps1, never sent to the browser).
  const stocksFile = path.join(dataDir, 'stocks.json');
  const stocks = createStocks({
    load: () => readJson(stocksFile, null),
    save: (value) => writeJson(stocksFile, value),
    loadKey: () => readJson(path.join(dataDir, 'stocks-key.json'), null),
    // Years of daily closes per ticker; compact, since it's a few hundred KB.
    loadHistory: () => readJson(path.join(dataDir, 'stocks-history.json'), null),
    saveHistory: (value) => writeJson(path.join(dataDir, 'stocks-history.json'), value, 0),
    fetchImpl,
    notify: (n) => void addNotification({ ...n, source: 'Stocks' }).catch(() => {}),
    broadcast: (snapshot) => broadcast('stocks', snapshot),
    sound: (s) => broadcast('stocks-alert', s),
    autoStart: stocksAutoStart,
  });

  // Dreame robot vacuum: the Dreamehome account in dreame.json (a secret, written by
  // deploy/vacuum.ps1, never sent to the browser); robot, rooms and map in vacuum.json.
  const vacuumFile = path.join(dataDir, 'vacuum.json');
  vacuum ??= createVacuum({
    loadConfig: () => readJson(path.join(dataDir, 'dreame.json'), null),
    cloudFactory: vacuumCloudFactory,
    load: () => readJson(vacuumFile, null),
    save: (value) => writeJson(vacuumFile, value),
    broadcast: (snapshot) => broadcast('vacuum', snapshot),
    // Kept on the Pi only: a product photo isn't ours to put in the (public) repo.
    findImage: async () => {
      for (const ext of ['.png', '.webp', '.jpg']) {
        const file = path.join(dataDir, `vacuum-robot${ext}`);
        try {
          const st = await fs.stat(file);
          return { file, type: MIME[ext], version: String(Math.round(st.mtimeMs)) };
        } catch {
          // try the next one
        }
      }
      return null;
    },
    notify: (n) => void addNotification({ ...n, source: 'Vacuum' }).catch(() => {}),
  });

  // Strava: app credentials + tokens in strava.json (a secret, written by deploy/strava.ps1
  // and the sign-in callback, never sent to the browser); activities in strava-data.json.
  strava ??= createStrava({
    configFile: path.join(dataDir, 'strava.json'),
    dataFile: path.join(dataDir, 'strava-data.json'),
    detailsFile: path.join(dataDir, 'strava-details.json'),
    redirectUri: `http://127.0.0.1:${Number(process.env.PORT) || 8080}/api/strava/callback`,
    fetchImpl,
    broadcast: (s) => broadcast('strava', s),
    notify: (n) => void addNotification({ ...n, source: 'Strava' }).catch(() => {}),
    autoStart: stravaAutoStart,
  });

  // Linked TVs (YouTube lounge tokens) and play history in youtube.json; see docs/YOUTUBE.md.
  const youtubeFile = path.join(dataDir, 'youtube.json');
  youtube ??= createYouTube({
    load: () => readJson(youtubeFile, null),
    save: (value) => writeJson(youtubeFile, value),
    fetchImpl,
    broadcast: (snapshot) => broadcast('youtube', snapshot),
  });

  // Voice commands (from voice/pidisplay_voice.py on the Pi, or typed on a screen) change
  // widget data the way a screen would, then tell every screen; settings in voice.json.
  const storeFile = (key) => path.join(storeDir, `${key}.json`);
  const voice = createVoice({
    timers,
    reminders,
    spotify,
    audio,
    stocks,
    youtube,
    weather,
    news,
    calendar,
    system,
    readStore: (key, fallback) => readJson(storeFile(key), fallback),
    writeStore: async (key, value) => {
      await writeJson(storeFile(key), value);
      broadcast('store', { key, clientId: 'voice' });
    },
    loadLayout: () => loadLayout(),
    notifications: {
      list: () => readJson(notificationsFile, []),
      clear: async () => {
        await writeJson(notificationsFile, []);
        broadcast('notifications-cleared', { id: null });
      },
    },
    readFares: () => readJson(faresFile, null),
    loadSettings: () => readJson(path.join(dataDir, 'voice.json'), null),
    saveSettings: (value) => writeJson(path.join(dataDir, 'voice.json'), value),
    broadcast: (event, data) => {
      // The wake word lights the screen so the answer can be seen.
      if (event === 'voice' && data?.type === 'wake') sleep.wake('voice');
      broadcast(event, data);
    },
    watchMs: timerTickMs,
  });

  async function loadLayout() {
    const saved = await readJson(layoutFile, null);
    return saved ?? readJson(defaultLayoutFile, null);
  }

  async function handleApi(req, res, url) {
    const parts = url.pathname.split('/').filter(Boolean).slice(1); // drop "api"
    const clientId = String(req.headers['x-client-id'] ?? '');
    const [resource, key] = parts;

    if (resource === 'health' && req.method === 'GET') return send(res, 200, { ok: true });

    if (resource === 'events' && req.method === 'GET') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-store',
        Connection: 'keep-alive',
      });
      res.write('retry: 3000\n\n');
      clients.add(res);
      req.on('close', () => clients.delete(res));
      return;
    }

    if (resource === 'layout' && !key) {
      if (req.method === 'GET') return send(res, 200, await loadLayout());
      if (req.method === 'PUT') {
        const layout = await readBody(req);
        validateLayout(layout);
        await writeJson(layoutFile, layout);
        broadcast('layout', { clientId });
        return send(res, 204);
      }
      if (req.method === 'DELETE') {
        await fs.rm(layoutFile, { force: true });
        broadcast('layout', { clientId });
        return send(res, 204);
      }
    }

    if (resource === 'store' && key) {
      if (!STORE_KEY.test(key)) throw new HttpError(400, 'Invalid store key');
      const file = path.join(storeDir, `${key}.json`);
      if (req.method === 'GET') {
        const value = await readJson(file, undefined);
        return value === undefined ? send(res, 404, { error: 'Not found' }) : send(res, 200, value);
      }
      if (req.method === 'PUT') {
        await writeJson(file, await readBody(req));
        broadcast('store', { key, clientId });
        return send(res, 204);
      }
    }

    if (resource === 'kiosk' && key === 'exit' && req.method === 'POST') {
      if (!kiosk.supported) throw new HttpError(501, 'Exit to desktop only works on the Pi');
      await kiosk.exit();
      return send(res, 204);
    }

    if (resource === 'wifi' || resource === 'bluetooth') {
      try {
        return await handleNetwork(req, res, url, resource, key);
      } catch (err) {
        if (err instanceof NetworkError) throw new HttpError(err.status, err.message);
        throw err;
      }
    }

    if (resource === 'timers' || resource === 'alarms') {
      try {
        const body = req.method === 'GET' || req.method === 'DELETE' ? null : await readBody(req);
        return send(res, 200, await timers.handle(req.method, parts, body));
      } catch (err) {
        if (err instanceof TimersError) throw new HttpError(err.status, err.message);
        throw err;
      }
    }

    if (resource === 'checkin') {
      try {
        if (key === 'lifting' && req.method === 'GET') {
          return send(res, 200, await checkinLifting.forProfiles(await checkin.profiles()));
        }
        // Morning weigh-ins for the lifting tracker's bodyweight chart, by lifting person name.
        if (key === 'weights' && req.method === 'GET') {
          const person = (url.searchParams.get('person') ?? '').trim();
          if (!person) throw new HttpError(400, 'person is required');
          return send(res, 200, await checkinLifting.weightsFor(person, await checkin.profiles()));
        }
        if (key === 'export.csv' && req.method === 'GET') {
          // Lifting columns when the lifting service answers; the export works without it.
          const csv = await checkin.exportCsv((profiles) => checkinLifting.forProfiles(profiles, { allTime: true }));
          res.writeHead(200, {
            'Content-Type': 'text/csv; charset=utf-8',
            'Content-Disposition': 'attachment; filename="checkin.csv"',
            'Cache-Control': 'no-store',
          });
          return res.end(csv);
        }
        const body = req.method === 'GET' || req.method === 'DELETE' ? null : await readBody(req);
        return send(res, 200, await checkin.handle(req.method, parts, body));
      } catch (err) {
        if (err instanceof CheckinError) throw new HttpError(err.status, err.message);
        throw err;
      }
    }

    if (resource === 'reminders') {
      try {
        const body = req.method === 'GET' || req.method === 'DELETE' ? null : await readBody(req);
        return send(res, 200, await reminders.handle(req.method, parts, body));
      } catch (err) {
        if (err instanceof RemindersError) throw new HttpError(err.status, err.message);
        throw err;
      }
    }

    if (resource === 'trash') {
      try {
        const body = req.method === 'GET' || req.method === 'DELETE' ? null : await readBody(req);
        return send(res, 200, await trash.handle(req.method, parts, body));
      } catch (err) {
        if (err instanceof TrashError) throw new HttpError(err.status, err.message);
        throw err;
      }
    }

    if (resource === 'spotify') {
      try {
        return await handleSpotify(req, res, url, parts, key);
      } catch (err) {
        if (err instanceof SpotifyError) throw new HttpError(err.status, err.message);
        throw err;
      }
    }

    if (resource === 'strava') {
      try {
        return await handleStrava(req, res, url, parts, key);
      } catch (err) {
        if (err instanceof StravaError) throw new HttpError(err.status, err.message);
        throw err;
      }
    }

    if (resource === 'tv') {
      try {
        const body = req.method === 'GET' ? null : await readBody(req);
        return send(res, 200, await tv.handle(req.method, parts, body));
      } catch (err) {
        if (err instanceof TvError) throw new HttpError(err.status, err.message);
        throw err;
      }
    }

    if (resource === 'youtube') {
      try {
        const body = req.method === 'GET' || req.method === 'DELETE' ? null : await readBody(req);
        return send(res, 200, await youtube.handle(req.method, parts, body, url.searchParams));
      } catch (err) {
        if (err instanceof YouTubeError) throw new HttpError(err.status, err.message);
        throw err;
      }
    }

    if (resource === 'audio') {
      try {
        if (req.method === 'GET' && !key) return send(res, 200, await audio.status());
        if (req.method === 'POST' && key === 'select') return send(res, 200, await audio.select((await readBody(req))?.name));
        if (req.method === 'POST' && key === 'volume') {
          const body = (await readBody(req)) ?? {};
          return send(res, 200, await audio.setVolume(body.name, body.volume));
        }
        throw new HttpError(404, 'Not found');
      } catch (err) {
        if (err instanceof AudioError) throw new HttpError(err.status, err.message);
        throw err;
      }
    }

    if (resource === 'vacuum') {
      try {
        const body = req.method === 'POST' ? await readBody(req) : null;
        const result = await vacuum.handle(req.method, parts, body);
        if (key === 'image' && req.method === 'GET') {
          res.writeHead(200, { 'Content-Type': result.type, 'Cache-Control': 'public, max-age=31536000, immutable' });
          return createReadStream(result.file).pipe(res);
        }
        return send(res, 200, result);
      } catch (err) {
        if (err instanceof VacuumError) throw new HttpError(err.status, err.message);
        throw err;
      }
    }

    if (resource === 'stocks') {
      try {
        if (key === 'history' && req.method === 'GET') {
          return send(res, 200, await stocks.history(url.searchParams.get('symbol'), url.searchParams.get('range') ?? '1m'));
        }
        const body = req.method === 'GET' || req.method === 'DELETE' ? null : await readBody(req);
        return send(res, 200, await stocks.handle(req.method, parts, body));
      } catch (err) {
        if (err instanceof StocksError) throw new HttpError(err.status, err.message);
        throw err;
      }
    }

    if (resource === 'voice') {
      try {
        const body = req.method === 'GET' ? null : await readBody(req);
        return send(res, 200, await voice.handle(req.method, parts, body));
      } catch (err) {
        if (err instanceof VoiceError) throw new HttpError(err.status, err.message);
        throw err;
      }
    }

    if (resource === 'sleep') {
      try {
        const body = req.method === 'GET' ? null : await readBody(req);
        return send(res, 200, await sleep.handle(req.method, key, body));
      } catch (err) {
        if (err instanceof SleepError) throw new HttpError(err.status, err.message);
        throw err;
      }
    }

    if (resource === 'system' && !key && req.method === 'GET') return send(res, 200, await system.get());
    if (resource === 'system' && key === 'details' && req.method === 'GET') return send(res, 200, await system.details());

    if (resource === 'fares' && !key && req.method === 'GET') {
      const summary = await readJson(faresFile, null).catch(() => null);
      return send(res, 200, summary ? { available: true, ...summary } : { available: false });
    }

    if (resource === 'fares' && (key === 'config' || key === 'check')) {
      try {
        if (key === 'config' && !parts[2] && req.method === 'GET') return send(res, 200, await faresSettings.get());
        if (key === 'config' && !parts[2] && req.method === 'PUT') {
          const saved = await faresSettings.save(await readBody(req));
          broadcast('fares-config', { clientId });
          return send(res, 200, saved);
        }
        if (key === 'config' && parts[2] === 'undo' && req.method === 'POST') {
          const restored = await faresSettings.undo();
          broadcast('fares-config', { clientId });
          return send(res, 200, restored);
        }
        if (key === 'check' && req.method === 'GET') return send(res, 200, await faresSettings.status());
        if (key === 'check' && req.method === 'POST') return send(res, 202, await faresSettings.checkNow());
      } catch (err) {
        if (err instanceof FaresConfigError) throw new HttpError(err.status, err.message);
        throw err;
      }
    }

    // Push a ticket link to the phone via Farewatcher's ntfy topic (the kiosk can't open sites).
    if (resource === 'fares' && key === 'send' && req.method === 'POST') {
      const body = await readBody(req);
      let link;
      try {
        link = new URL(String(body?.url ?? ''));
      } catch {
        throw new HttpError(400, 'url is required');
      }
      if (link.protocol !== 'https:' || !isTicketHost(link.hostname)) {
        throw new HttpError(400, 'Only Google Flights and Aviasales links can be sent');
      }
      const config = await readJson(faresConfigFile, null).catch(() => null);
      const topic = config?.notify?.ntfy_topic;
      if (!topic) throw new HttpError(503, 'Farewatcher has no ntfy topic configured');
      const server = String(config.notify.ntfy_server || 'https://ntfy.sh').replace(/\/+$/, '');
      const title = typeof body.title === 'string' && body.title.trim() ? body.title.slice(0, 150) : 'Flight tickets';
      const sent = await fetchImpl(server, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          topic,
          title,
          message: 'Sent from PiDisplay. Tap to open the tickets.',
          click: link.href,
          tags: ['airplane'],
          actions: [{ action: 'view', label: 'Open tickets', url: link.href, clear: false }],
        }),
      }).catch(() => null);
      if (!sent?.ok) throw new HttpError(502, 'Could not reach ntfy');
      return send(res, 200, { sent: true });
    }

    if (resource === 'weather' && key === 'places' && req.method === 'GET') {
      try {
        return send(res, 200, await weather.search(url.searchParams.get('q')));
      } catch (err) {
        if (err instanceof WeatherError) throw new HttpError(err.status, err.message);
        throw err;
      }
    }

    if (resource === 'weather' && key === 'day' && req.method === 'GET') {
      try {
        const q = url.searchParams;
        return send(res, 200, await weather.day(q.get('location'), q.get('units') ?? undefined, q.get('date')));
      } catch (err) {
        if (err instanceof WeatherError) throw new HttpError(err.status, err.message);
        throw err;
      }
    }

    if (resource === 'weather' && key === 'airmap' && req.method === 'GET') {
      try {
        return send(res, 200, await weather.airMap(url.searchParams.get('lat'), url.searchParams.get('lon')));
      } catch (err) {
        if (err instanceof WeatherError) throw new HttpError(err.status, err.message);
        throw err;
      }
    }

    if (resource === 'weather' && !key && req.method === 'GET') {
      try {
        const data = await weather.get(url.searchParams.get('location'), url.searchParams.get('units') ?? undefined);
        return send(res, 200, data);
      } catch (err) {
        if (err instanceof WeatherError) throw new HttpError(err.status, err.message);
        throw err;
      }
    }

    if (resource === 'news' && !key && req.method === 'GET') {
      try {
        const q = url.searchParams;
        return send(res, 200, await news.get({ sections: q.get('sections') ?? undefined, location: q.get('location') ?? '' }));
      } catch (err) {
        if (err instanceof NewsError) throw new HttpError(err.status, err.message);
        throw err;
      }
    }

    if (resource === 'npr' && req.method === 'GET' && (key === 'newscast' || key === 'stations')) {
      try {
        if (key === 'newscast') return send(res, 200, await npr.newscast());
        return send(res, 200, await npr.stations(url.searchParams.get('q') ?? ''));
      } catch (err) {
        if (err instanceof NprError) throw new HttpError(err.status, err.message);
        throw err;
      }
    }

    if (resource === 'snow' && key === 'resorts' && req.method === 'GET') {
      return send(res, 200, snow.catalog());
    }

    if (resource === 'snow' && !key && req.method === 'GET') {
      try {
        const q = url.searchParams;
        return send(res, 200, await snow.get({ resorts: q.get('resorts') ?? undefined, units: q.get('units') ?? undefined }));
      } catch (err) {
        if (err instanceof SnowError) throw new HttpError(err.status, err.message);
        throw err;
      }
    }

    if (resource === 'photos' && req.method === 'GET') {
      try {
        if (!key) return send(res, 200, await photos.list({ source: url.searchParams.get('source') || 'all' }));
        if (key === 'image') {
          const { file, type } = await photos.image(url.searchParams.get('path') ?? '', url.searchParams.get('size') ?? 'full');
          // The URL carries the file's version, so the browser may keep it.
          res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'public, max-age=31536000, immutable' });
          createReadStream(file)
            .on('error', () => res.destroy())
            .pipe(res);
          return;
        }
      } catch (err) {
        if (err instanceof PhotosError) throw new HttpError(err.status, err.message);
        throw err;
      }
    }

    if (resource === 'google') {
      try {
        return await handleGoogle(req, res, url, parts, key);
      } catch (err) {
        if (err instanceof GoogleCalendarError) throw new HttpError(err.status, err.message);
        throw err;
      }
    }

    if (resource === 'calendar' && key) {
      try {
        const body = req.method === 'GET' ? null : await readBody(req);
        const action = parts[2];
        let result;
        if (key === 'events' && req.method === 'POST') result = await googleCalendar.createEvent(body);
        else if (key === 'events' && req.method === 'PATCH') result = await googleCalendar.updateEvent(body);
        else if (key === 'events' && req.method === 'DELETE') result = await googleCalendar.deleteEvent(body);
        else if (key === 'shifts' && !action && req.method === 'GET') result = await googleCalendar.shiftsStatus();
        else if (key === 'shifts' && action === 'profile' && req.method === 'PUT') result = await googleCalendar.saveProfile(body);
        else if (key === 'shifts' && action === 'month' && req.method === 'GET') {
          const q = url.searchParams;
          result = await googleCalendar.getMonth(q.get('account'), q.get('month'), q.get('tz'));
        } else if (key === 'shifts' && action === 'month' && req.method === 'POST') result = await googleCalendar.saveMonth(body);
        else throw new HttpError(404, 'Not found');
        if (key === 'events' || action === 'month') broadcast('calendar', { changed: true });
        return send(res, 200, result);
      } catch (err) {
        if (err instanceof GoogleCalendarError) throw new HttpError(err.status, err.message);
        throw err;
      }
    }

    if (resource === 'calendar' && !key && req.method === 'GET') {
      try {
        const q = url.searchParams;
        return send(res, 200, await calendar.get({ from: q.get('from'), to: q.get('to'), tz: q.get('tz') }));
      } catch (err) {
        if (err instanceof CalendarError) throw new HttpError(err.status, err.message);
        throw err;
      }
    }

    if (resource === 'notifications') {
      const list = await readJson(notificationsFile, []);
      if (req.method === 'GET' && !key) return send(res, 200, list);
      if (req.method === 'POST' && !key) {
        const body = await readBody(req);
        if (!body || typeof body.title !== 'string' || !body.title.trim()) {
          throw new HttpError(400, 'title is required');
        }
        const n = await addNotification(body);
        return send(res, 201, n);
      }
      if (req.method === 'DELETE') {
        // /api/notifications/<id>, ?source=<name> (one group), or everything.
        const source = key ? null : url.searchParams.get('source');
        const next = key ? list.filter((n) => n.id !== key) : source ? list.filter((n) => n.source !== source) : [];
        await writeJson(notificationsFile, next);
        broadcast('notifications-cleared', { id: key ?? null, ...(source && { source }) });
        return send(res, 204);
      }
    }

    throw new HttpError(404, 'Not found');
  }

  async function handleSpotify(req, res, url, parts, key) {
    // Sign-in happens in a browser tab (on the Pi, or on the laptop through an SSH
    // tunnel), so these two answer with redirects and pages instead of JSON.
    if (key === 'login' && req.method === 'GET') {
      try {
        res.writeHead(302, { Location: await spotify.loginUrl(url.searchParams.get('return')), 'Cache-Control': 'no-store' });
        return res.end();
      } catch (err) {
        if (!(err instanceof SpotifyError)) throw err;
        return sendPage(res, err.status, 'Spotify', err.message, url.searchParams.get('return')?.startsWith('/') ? '/' : null);
      }
    }
    if (key === 'callback' && req.method === 'GET') {
      try {
        const { returnTo, account } = await spotify.callback(url.searchParams);
        broadcast('spotify', { connected: true });
        return sendPage(res, 200, 'Spotify connected', `PiDisplay can now show and control ${account?.name ? `${account.name}'s` : 'your'} music.`, returnTo);
      } catch (err) {
        if (!(err instanceof SpotifyError)) throw err;
        return sendPage(res, err.status, 'Spotify sign-in failed', err.message, null);
      }
    }
    const body = req.method === 'GET' ? null : await readBody(req);
    const result = await spotify.handle(req.method, parts, body, url.searchParams);
    if (key === 'client' || key === 'logout' || key === 'preferred' || key === 'account') broadcast('spotify', { connected: Boolean(result.connected) });
    return send(res, 200, result);
  }

  async function handleGoogle(req, res, url, parts, key) {
    // Sign-in runs in a browser tab: on the display itself, or on the laptop through an SSH tunnel.
    if (key === 'login' && req.method === 'GET') {
      try {
        res.writeHead(302, { Location: await googleCalendar.loginUrl(url.searchParams.get('return'), url.searchParams.get('hint')), 'Cache-Control': 'no-store' });
        return res.end();
      } catch (err) {
        if (!(err instanceof GoogleCalendarError)) throw err;
        return sendPage(res, err.status, 'Google Calendar', err.message, url.searchParams.get('return')?.startsWith('/') ? '/' : null);
      }
    }
    if (key === 'callback' && req.method === 'GET') {
      try {
        const { returnTo, account } = await googleCalendar.callback(url.searchParams);
        broadcast('calendar', { changed: true });
        return sendPage(res, 200, 'Google Calendar connected', `${account.email || 'This account'} now shows on the display as ${account.name}.`, returnTo);
      } catch (err) {
        if (!(err instanceof GoogleCalendarError)) throw err;
        return sendPage(res, err.status, 'Google sign-in failed', err.message, null);
      }
    }
    const body = req.method === 'GET' || req.method === 'DELETE' ? null : await readBody(req);
    const result = await googleCalendar.handle(req.method, parts, body);
    if (req.method !== 'GET') broadcast('calendar', { changed: true });
    return send(res, 200, result);
  }

  async function handleStrava(req, res, url, parts, key) {
    // Sign-in runs in a browser tab (on the Pi, or on the laptop through an SSH tunnel).
    if (key === 'login' && req.method === 'GET') {
      try {
        res.writeHead(302, { Location: await strava.loginUrl(url.searchParams.get('return')), 'Cache-Control': 'no-store' });
        return res.end();
      } catch (err) {
        if (!(err instanceof StravaError)) throw err;
        return sendPage(res, err.status, 'Strava', err.message, url.searchParams.get('return')?.startsWith('/') ? '/' : null);
      }
    }
    if (key === 'callback' && req.method === 'GET') {
      try {
        const { returnTo } = await strava.callback(url.searchParams);
        broadcast('strava', { connected: true });
        return sendPage(res, 200, 'Strava connected', 'PiDisplay is downloading your activities now.', returnTo);
      } catch (err) {
        if (!(err instanceof StravaError)) throw err;
        return sendPage(res, err.status, 'Strava sign-in failed', err.message, null);
      }
    }
    const body = req.method === 'GET' ? null : await readBody(req);
    const result = await strava.handle(req.method, parts, body);
    if (key === 'client' || key === 'logout' || key === 'reload') broadcast('strava', { connected: Boolean(result.connected) });
    return send(res, 200, result);
  }

  async function handleNetwork(req, res, url, resource, action) {
    const { wifi, bluetooth } = network;
    if (req.method === 'GET' && !action) {
      if (resource === 'wifi') return send(res, 200, await wifi.status({ rescan: url.searchParams.has('rescan') }));
      return send(res, 200, await bluetooth.status());
    }
    if (req.method !== 'POST') throw new HttpError(404, 'Not found');
    const body = (await readBody(req)) ?? {};
    if (resource === 'wifi') {
      if (action === 'connect') await wifi.connect(body.ssid, body.password || undefined);
      else if (action === 'disconnect') await wifi.disconnect();
      else if (action === 'forget') await wifi.forget(body.uuid);
      else if (action === 'power') await wifi.setEnabled(Boolean(body.on));
      else throw new HttpError(404, 'Not found');
      return send(res, 200, await wifi.status());
    }
    if (action === 'scan') return send(res, 200, await bluetooth.scan());
    if (action === 'power') await bluetooth.setPowered(Boolean(body.on));
    else if (action === 'pair') await bluetooth.pair(body.mac);
    else if (action === 'connect') await bluetooth.connect(body.mac);
    else if (action === 'disconnect') await bluetooth.disconnect(body.mac);
    else if (action === 'forget') await bluetooth.remove(body.mac);
    else throw new HttpError(404, 'Not found');
    return send(res, 200, await bluetooth.status());
  }

  async function serveStatic(req, res, url) {
    const rel = decodeURIComponent(url.pathname);
    let file = path.resolve(distDir, `.${rel}`);
    if (!file.startsWith(distDir)) throw new HttpError(403, 'Forbidden');
    let stat = await fs.stat(file).catch(() => null);
    if (!stat || stat.isDirectory()) {
      file = path.join(distDir, 'index.html');
      stat = await fs.stat(file).catch(() => null);
      if (!stat) throw new HttpError(404, 'UI not built yet. Run `npm run build`.');
    }
    const ext = path.extname(file);
    res.writeHead(200, {
      'Content-Type': MIME[ext] ?? 'application/octet-stream',
      // Vite fingerprints assets, so they can be cached forever; index.html can't.
      'Cache-Control': rel.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache',
    });
    res.end(await fs.readFile(file));
  }

  // Pass /lifting/... through to the lifting service, so its pages share this origin:
  // the dashboard can then show them in a frame and type into them with its keyboard.
  function proxyLifting(req, res, url) {
    const target = new URL(liftingUrl);
    const headers = { ...req.headers, host: target.host };
    const upstream = http.request(
      { hostname: target.hostname, port: target.port, method: req.method, path: url.pathname.slice('/lifting'.length) + url.search, headers },
      (up) => {
        res.writeHead(up.statusCode ?? 502, up.headers);
        up.pipe(res);
      },
    );
    upstream.on('error', () => {
      if (res.headersSent) return res.end();
      if (url.pathname.startsWith('/lifting/api/') || req.method !== 'GET') {
        return send(res, 502, { error: 'The lifting service is not running' });
      }
      res.writeHead(502, { 'Content-Type': MIME['.html'], 'Cache-Control': 'no-store' });
      res.end(
        '<!doctype html><meta charset="utf-8"><body style="font:22px system-ui;background:#0b0e13;color:#eef2f7;padding:40px">' +
          '<h2>The lifting tracker isn\'t running</h2><p>On the Pi: <code>sudo systemctl status pidisplay-lifting</code>' +
          ' and <code>journalctl -u pidisplay-lifting</code>. Redeploying installs it.</p>',
      );
    });
    // The dashboard closed the frame mid-request: don't leave the upstream call hanging.
    res.on('close', () => upstream.destroy());
    req.pipe(upstream);
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    try {
      if (url.pathname === '/lifting') {
        res.writeHead(301, { Location: `/lifting/${url.search}` });
        return res.end();
      }
      if (url.pathname.startsWith('/lifting/')) return proxyLifting(req, res, url);
      if (url.pathname.startsWith('/api/')) await handleApi(req, res, url);
      else if (req.method === 'GET' || req.method === 'HEAD') await serveStatic(req, res, url);
      else throw new HttpError(405, 'Method not allowed');
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 500;
      if (status === 500) console.error(err);
      if (!res.headersSent) send(res, status, { error: err.message });
      else res.end();
    }
  });

  // Farewatcher rewrites its summary at the end of each run (and after a settings save):
  // tell the Fares tiles, so they show new deals right away instead of at their next refresh.
  let faresMtime = null;
  const faresWatch = setInterval(async () => {
    const mtime = await fs.stat(faresFile).then((s) => s.mtimeMs, () => null);
    if (faresMtime !== null && mtime !== null && mtime !== faresMtime) broadcast('fares', { updatedAt: new Date(mtime).toISOString() });
    faresMtime = mtime ?? faresMtime;
  }, FARES_WATCH_MS);
  faresWatch.unref();

  // Keep SSE connections alive through proxies and detect dead clients.
  const heartbeat = setInterval(() => {
    for (const res of clients) res.write(': ping\n\n');
  }, 25000);
  server.on('close', () => {
    clearInterval(heartbeat);
    clearInterval(faresWatch);
    timers.stop();
    reminders.stop();
    trash.stop();
    checkin.stop();
    stocks.stop();
    voice.stop();
    sleep.stop();
    system.stop?.();
    youtube.stop();
    vacuum.stop();
    strava.stop();
    googleCalendar.stop();
    for (const res of clients) res.end();
  });

  return server;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT) || 8080;
  // Localhost by default: the API can rewrite the dashboard, so only expose it
  // on the LAN deliberately (HOST=0.0.0.0) e.g. to edit from a phone.
  const host = process.env.HOST || '127.0.0.1';
  createServer({ startSleep: true }).listen(port, host, () => {
    console.log(`PiDisplay listening on http://${host}:${port}`);
  });
}
