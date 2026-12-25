// Google Calendar, signed in per Gmail account (OAuth), for the calendar widget: reads every chosen calendar of
// every account, and adds, edits and deletes events. Also keeps the shift painter's shift buttons per person and
// saves a month of shifts as ordinary events tagged with private extended properties, so a later save can tell
// its own shifts apart from everything else on that calendar.
//
//   google-calendar.json   client ID + secret + each account's tokens (mode 600, never sent to the browser)
//   calendar-shifts.json   shift buttons per account, the monthly reminder day, and which reminders were sent
import fs from 'node:fs/promises';
import crypto from 'node:crypto';

const AUTH = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN = 'https://oauth2.googleapis.com/token';
const REVOKE = 'https://oauth2.googleapis.com/revoke';
const USERINFO = 'https://openidconnect.googleapis.com/v1/userinfo';
const API = 'https://www.googleapis.com/calendar/v3';
const SCOPES = [
  'openid',
  'email',
  'profile',
  'https://www.googleapis.com/auth/calendar.calendarlist.readonly',
  'https://www.googleapis.com/auth/calendar.events',
];
const TIMEOUT = 15_000;
const TTL = 60_000;
const PENDING_MS = 15 * 60_000;
const MAX_ACCOUNTS = 8;
const MAX_PAGES = 5;
const PALETTE = ['#4da3ff', '#3ccf8e', '#ffb443', '#ff6b9a', '#a78bfa', '#2dd4bf', '#ff8a4c', '#e5e7eb'];
const COLOR = /^#[0-9a-f]{3,8}$/i;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const MONTH = /^\d{4}-\d{2}$/;
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
const REPEATS = new Set(['daily', 'weekly', 'monthly', 'yearly']);
const SHIFT_TAG = 'pidisplay';

export const DEFAULT_SHIFT_TYPES = [
  { id: 'day', label: 'Day shift', short: 'D', start: '07:00', end: '19:00', color: '#ffb443', allDay: false, location: '' },
  { id: 'night', label: 'Night shift', short: 'N', start: '19:00', end: '07:00', color: '#a78bfa', allDay: false, location: '' },
  { id: 'off', label: 'Off request', short: 'R', start: '', end: '', color: '#3ccf8e', allDay: true, location: '' },
];

export class GoogleCalendarError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const base64url = (buf) => buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const shortHash = (s) => crypto.createHash('sha256').update(s).digest('hex').slice(0, 10);
const str = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

/** A steady palette color for a shared calendar that isn't the account's own color. */
function otherColor(own, id) {
  const choices = PALETTE.filter((c) => c.toLowerCase() !== String(own).toLowerCase());
  return choices[parseInt(shortHash(id).slice(0, 6), 16) % choices.length];
}

/**
 * The fixed Google event id for one person's shift on one date (Google ids use the letters a-v and digits, so
 * a hex hash fits), so the same day can never get two shift events.
 */
export const shiftId = (account, calendarId, date) => `pdshift${crypto.createHash('sha256').update(`${account}|${calendarId}|${date}`).digest('hex').slice(0, 26)}`;

/** The widget's id for one calendar of one account (Google's calendar ids are email-like, so keep them out of ids). */
export const calendarKey = (account, calendarId) => `g-${account}-${shortHash(calendarId)}`;

// ---- Dates ------------------------------------------------------------------

function addDaysToKey(key, n) {
  const [y, m, d] = key.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d + n));
  return t.toISOString().slice(0, 10);
}

function monthDays(month) {
  const [y, m] = month.split('-').map(Number);
  const n = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return Array.from({ length: n }, (_, i) => `${month}-${String(i + 1).padStart(2, '0')}`);
}

export function nextMonth(month) {
  const [y, m] = month.split('-').map(Number);
  return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`;
}

/** 'YYYY-MM-DD' of instant ms in zone. */
function dateIn(ms, zone) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms));
}

/** The Google event body for one shift on date: wall-clock times in zone; an end at or before the start is the next morning. */
export function shiftEvent(type, date, zone) {
  const props = { private: { [SHIFT_TAG]: 'shift', shiftType: type.id, shiftDate: date } };
  const base = { summary: type.label, location: type.location || undefined, extendedProperties: props };
  if (type.allDay) return { ...base, start: { date }, end: { date: addDaysToKey(date, 1) } };
  const endDate = type.end <= type.start ? addDaysToKey(date, 1) : date;
  return {
    ...base,
    start: { dateTime: `${date}T${type.start}:00`, timeZone: zone },
    end: { dateTime: `${endDate}T${type.end}:00`, timeZone: zone },
  };
}

/** True when an existing Google event already matches what shiftEvent would write (times compared as wall clock). */
function sameShift(ev, want) {
  if (ev.summary !== want.summary || (ev.location || '') !== (want.location || '')) return false;
  if (want.start.date) return ev.start?.date === want.start.date && ev.end?.date === want.end.date;
  // Listed with timeZone=zone, so dateTime is that zone's wall clock plus an offset.
  return ev.start?.dateTime?.slice(0, 16) === want.start.dateTime.slice(0, 16) && ev.end?.dateTime?.slice(0, 16) === want.end.dateTime.slice(0, 16);
}

/**
 * What saving a month changes: existing = Google events tagged as shifts (one per date expected), desired = date ->
 * type id. Returns { add: [date], change: [{date, event}], remove: [event] }. A date with several tagged events
 * (e.g. saved twice from two screens) keeps one (the one with that date's fixed id, if any) and drops the rest.
 */
export function planMonth(existing, desired, types, zone, idFor = () => null) {
  const byDate = new Map();
  const remove = [];
  for (const ev of existing) {
    const date = ev.extendedProperties?.private?.shiftDate;
    if (!date) remove.push(ev);
    else if (!byDate.has(date)) byDate.set(date, ev);
    // Keep the event with the date's own fixed id, if there is one.
    else if (ev.id === idFor(date)) {
      remove.push(byDate.get(date));
      byDate.set(date, ev);
    } else remove.push(ev);
  }
  const add = [];
  const change = [];
  const typeById = new Map(types.map((t) => [t.id, t]));
  for (const [date, typeId] of Object.entries(desired)) {
    const type = typeById.get(typeId);
    if (!type) continue;
    const ev = byDate.get(date);
    byDate.delete(date);
    if (!ev) add.push(date);
    else if (ev.extendedProperties?.private?.shiftType !== typeId || !sameShift(ev, shiftEvent(type, date, zone))) change.push({ date, event: ev });
  }
  remove.push(...byDate.values());
  return { add, change, remove };
}

export function normalizeShiftTypes(list) {
  if (!Array.isArray(list)) return DEFAULT_SHIFT_TYPES.map((t) => ({ ...t }));
  const seen = new Set();
  const out = [];
  for (const [i, t] of list.entries()) {
    if (!t || typeof t !== 'object') continue;
    const label = str(t.label, 40);
    if (!label) continue;
    let id = str(t.id, 24).replace(/[^\w-]/g, '') || `t${i}`;
    while (seen.has(id)) id = `${id}x`;
    seen.add(id);
    const allDay = Boolean(t.allDay);
    const start = TIME.test(t.start) ? t.start : '07:00';
    const end = TIME.test(t.end) ? t.end : '19:00';
    out.push({
      id,
      label,
      short: str(t.short, 3) || label[0].toUpperCase(),
      start: allDay ? '' : start,
      end: allDay ? '' : end,
      color: COLOR.test(t.color ?? '') ? t.color : PALETTE[i % PALETTE.length],
      allDay,
      location: str(t.location, 200),
    });
    if (out.length >= 12) break;
  }
  if (!out.length) throw new GoogleCalendarError(400, 'Keep at least one shift button.');
  return out;
}

// ---- Service ----------------------------------------------------------------

export function createGoogleCalendar({
  configFile,
  shiftsFile,
  redirectUri = 'http://127.0.0.1:8080/api/google/callback',
  fetchImpl = globalThis.fetch,
  now = () => Date.now(),
  notify = () => {},
  zone: serverZone = Intl.DateTimeFormat().resolvedOptions().timeZone,
} = {}) {
  const pending = new Map(); // OAuth state -> { verifier, returnTo, created }
  const cache = new Map(); // account|calendar|from|to|zone -> { at, items, error }
  const errors = new Map(); // account id -> message (sign-in problems)
  let writeChain = Promise.resolve();
  let reminderTimer = null;

  async function readJsonFile(file, fallback) {
    try {
      return JSON.parse(await fs.readFile(file, 'utf8'));
    } catch (err) {
      if (err.code === 'ENOENT') return fallback;
      if (err instanceof SyntaxError) throw new GoogleCalendarError(500, `${file.split('/').pop()} is not valid JSON`);
      throw err;
    }
  }

  async function writeJsonFile(file, data) {
    const tmp = `${file}.${process.pid}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
    await fs.rename(tmp, file);
  }

  async function load() {
    const raw = (await readJsonFile(configFile, {})) ?? {};
    return {
      clientId: str(raw.clientId, 200),
      clientSecret: str(raw.clientSecret, 200),
      accounts: Array.isArray(raw.accounts) ? raw.accounts.filter((a) => a && typeof a.id === 'string') : [],
    };
  }

  /** Serialized read-modify-write, so a token refresh and an edit from the screen can't lose each other's change. */
  function update(fn) {
    const run = writeChain.then(async () => {
      const c = await load();
      const next = (await fn(c)) ?? c;
      await writeJsonFile(configFile, next);
      return next;
    });
    writeChain = run.catch(() => {});
    return run;
  }

  async function loadShifts() {
    const raw = (await readJsonFile(shiftsFile, {})) ?? {};
    return { profiles: raw.profiles && typeof raw.profiles === 'object' ? raw.profiles : {}, reminded: raw.reminded && typeof raw.reminded === 'object' ? raw.reminded : {} };
  }

  async function request(url, opts = {}) {
    try {
      return await fetchImpl(url, { ...opts, signal: AbortSignal.timeout(TIMEOUT) });
    } catch (err) {
      throw new GoogleCalendarError(502, `Google is unreachable (${err.message})`);
    }
  }

  const publicAccount = (a) => ({
    id: a.id,
    email: a.email ?? '',
    name: a.name ?? '',
    color: a.color ?? PALETTE[0],
    target: a.target ?? null,
    error: errors.get(a.id) ?? null,
    calendars: (a.calendars ?? []).map((c) => ({
      id: c.id,
      key: calendarKey(a.id, c.id),
      summary: c.summary,
      primary: Boolean(c.primary),
      show: Boolean(c.show),
      writable: c.access === 'owner' || c.access === 'writer',
    })),
  });

  async function status() {
    const c = await load();
    // The client ID isn't secret (it's in every sign-in link); shown so a mistyped one can be spotted.
    return { configured: Boolean(c.clientId && c.clientSecret), clientId: c.clientId || null, accounts: c.accounts.map(publicAccount) };
  }

  async function setClient(body) {
    const clientId = str(body?.clientId, 200);
    const clientSecret = str(body?.clientSecret, 200);
    if (!/^[\w.-]+\.apps\.googleusercontent\.com$/.test(clientId)) {
      throw new GoogleCalendarError(400, 'The Client ID ends in .apps.googleusercontent.com.');
    }
    if (clientSecret.length < 10) throw new GoogleCalendarError(400, 'Add the client secret too.');
    await update((c) => ({ ...c, clientId, clientSecret }));
    return status();
  }

  async function loginUrl(returnTo, hint) {
    const c = await load();
    if (!c.clientId) throw new GoogleCalendarError(400, 'Google sign-in is not set up yet. Run .\\deploy\\calendar-google.ps1 -ClientId ... on the laptop (docs/CALENDAR.md).');
    for (const [k, v] of pending) if (now() - v.created > PENDING_MS) pending.delete(k);
    const verifier = base64url(crypto.randomBytes(48));
    const state = base64url(crypto.randomBytes(16));
    const safeReturn = typeof returnTo === 'string' && /^\/(?!\/)/.test(returnTo) ? returnTo : null;
    pending.set(state, { verifier, returnTo: safeReturn, created: now() });
    const params = new URLSearchParams({
      client_id: c.clientId,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: SCOPES.join(' '),
      access_type: 'offline',
      // consent: always hand back a refresh token; select_account: let a second person pick their own account.
      prompt: 'consent select_account',
      code_challenge_method: 'S256',
      code_challenge: base64url(crypto.createHash('sha256').update(verifier).digest()),
      state,
    });
    if (typeof hint === 'string' && hint.includes('@')) params.set('login_hint', hint.slice(0, 200));
    return `${AUTH}?${params}`;
  }

  async function tokenRequest(c, params) {
    const res = await request(TOKEN, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: c.clientId, client_secret: c.clientSecret, ...params }).toString(),
    });
    const body = await res.json().catch(() => ({}));
    return { ok: res.ok, body };
  }

  async function fetchCalendarList(accessToken) {
    const res = await request(`${API}/users/me/calendarList?minAccessRole=reader&maxResults=250`, { headers: { Authorization: `Bearer ${accessToken}` } });
    if (!res.ok) throw new GoogleCalendarError(502, `Google calendar list failed (${res.status})`);
    const body = await res.json().catch(() => ({}));
    return (body.items ?? []).filter((x) => typeof x.id === 'string' && !x.deleted);
  }

  function mergeCalendars(old, items) {
    const prev = new Map((old ?? []).map((c) => [c.id, c]));
    return items.map((x) => ({
      id: x.id,
      summary: str(x.summaryOverride || x.summary, 80) || x.id,
      primary: Boolean(x.primary),
      access: x.accessRole,
      color: COLOR.test(x.backgroundColor ?? '') ? x.backgroundColor : null,
      // First sign-in shows only the account's own calendar; holidays, birthdays and shared ones are opt-in.
      show: prev.has(x.id) ? Boolean(prev.get(x.id).show) : Boolean(x.primary),
    }));
  }

  /** Finishes sign-in from Google's redirect. */
  async function callback(params) {
    const state = params.get('state') ?? '';
    const entry = pending.get(state);
    pending.delete(state);
    if (params.get('error')) {
      throw new GoogleCalendarError(400, params.get('error') === 'access_denied' ? 'Google sign-in was cancelled.' : `Google sign-in failed: ${params.get('error')}`);
    }
    if (!entry) throw new GoogleCalendarError(400, 'This sign-in link expired. Start again from the calendar on the display.');
    const c = await load();
    const { ok, body } = await tokenRequest(c, {
      grant_type: 'authorization_code',
      code: params.get('code') ?? '',
      redirect_uri: redirectUri,
      code_verifier: entry.verifier,
    });
    if (!ok || !body.access_token) throw new GoogleCalendarError(400, `Google sign-in failed: ${body.error_description || body.error || 'no token'}`);
    const granted = String(body.scope ?? '');
    if (!granted.includes('calendar.events')) {
      throw new GoogleCalendarError(400, 'Google sign-in needs the calendar boxes ticked. Sign in again and tick both calendar permissions.');
    }
    const me = await request(USERINFO, { headers: { Authorization: `Bearer ${body.access_token}` } })
      .then((r) => (r.ok ? r.json() : null))
      .catch(() => null);
    const email = str(me?.email, 200).toLowerCase();
    const items = await fetchCalendarList(body.access_token);
    let account;
    await update((fresh) => {
      const old = email ? fresh.accounts.find((a) => a.email === email) : null;
      if (!old && fresh.accounts.length >= MAX_ACCOUNTS) throw new GoogleCalendarError(400, `Up to ${MAX_ACCOUNTS} Google accounts can be signed in. Remove one first.`);
      const id = old?.id ?? `a${shortHash(email || crypto.randomUUID())}`;
      const calendars = mergeCalendars(old?.calendars, items);
      account = {
        ...(old ?? {}),
        id,
        email,
        name: old?.name || str(me?.given_name || me?.name, 40) || email.split('@')[0] || 'Google',
        color: old?.color || PALETTE[fresh.accounts.length % PALETTE.length],
        accessToken: body.access_token,
        expiresAt: now() + (Number(body.expires_in) || 3600) * 1000 - 60_000,
        refreshToken: body.refresh_token || old?.refreshToken || null,
        calendars,
        target: old?.target && calendars.some((x) => x.id === old.target) ? old.target : (calendars.find((x) => x.primary)?.id ?? null),
      };
      errors.delete(id);
      return { ...fresh, accounts: old ? fresh.accounts.map((a) => (a.id === id ? account : a)) : [...fresh.accounts, account] };
    });
    cache.clear();
    return { returnTo: entry.returnTo, account: publicAccount(account) };
  }

  /** A live access token for the account, refreshing it when it is about to expire. */
  async function token(accountId) {
    const c = await load();
    const a = c.accounts.find((x) => x.id === accountId);
    if (!a) throw new GoogleCalendarError(404, 'That Google account is not signed in any more.');
    if (a.accessToken && a.expiresAt > now()) return a.accessToken;
    if (!a.refreshToken) {
      errors.set(a.id, `${a.name}: sign in to Google again`);
      throw new GoogleCalendarError(401, `${a.name}'s Google sign-in has ended. Sign in again from the calendar's accounts.`);
    }
    const { ok, body } = await tokenRequest(c, { grant_type: 'refresh_token', refresh_token: a.refreshToken });
    if (!ok || !body.access_token) {
      if (body.error === 'invalid_grant') {
        errors.set(a.id, `${a.name}: sign in to Google again`);
        await update((fresh) => ({ ...fresh, accounts: fresh.accounts.map((x) => (x.id === a.id ? { ...x, accessToken: null, refreshToken: null } : x)) }));
        throw new GoogleCalendarError(401, `${a.name}'s Google sign-in has ended. Sign in again from the calendar's accounts.`);
      }
      throw new GoogleCalendarError(502, `Google token refresh failed (${body.error || 'no token'})`);
    }
    errors.delete(a.id);
    await update((fresh) => ({
      ...fresh,
      accounts: fresh.accounts.map((x) =>
        x.id === a.id ? { ...x, accessToken: body.access_token, expiresAt: now() + (Number(body.expires_in) || 3600) * 1000 - 60_000, refreshToken: body.refresh_token || x.refreshToken } : x,
      ),
    }));
    return body.access_token;
  }

  async function api(accountId, method, path, { query, body } = {}) {
    const t = await token(accountId);
    const qs = query ? `?${new URLSearchParams(query)}` : '';
    const res = await request(`${API}${path}${qs}`, {
      method,
      headers: { Authorization: `Bearer ${t}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (res.status === 204) return null;
    const out = await res.json().catch(() => ({}));
    if (!res.ok) {
      if (res.status === 410 && method === 'DELETE') return null; // already gone
      const msg = out?.error?.message || `Google returned ${res.status}`;
      const err = new GoogleCalendarError(res.status === 404 ? 404 : res.status === 403 ? 403 : 502, `Google Calendar: ${msg}`);
      err.googleStatus = res.status;
      throw err;
    }
    return out;
  }

  async function listEvents(accountId, calendarId, query) {
    const items = [];
    let pageToken;
    for (let i = 0; i < MAX_PAGES; i++) {
      const page = await api(accountId, 'GET', `/calendars/${encodeURIComponent(calendarId)}/events`, {
        query: { maxResults: '2500', ...query, ...(pageToken ? { pageToken } : {}) },
      });
      items.push(...(page?.items ?? []));
      pageToken = page?.nextPageToken;
      if (!pageToken) break;
    }
    return items;
  }

  function findAccount(c, id) {
    const a = c.accounts.find((x) => x.id === id);
    if (!a) throw new GoogleCalendarError(404, 'That Google account is not signed in any more.');
    return a;
  }

  function writableCalendar(a, calendarId) {
    const cal = (a.calendars ?? []).find((x) => x.id === calendarId);
    if (!cal) throw new GoogleCalendarError(404, 'That calendar is not on this account any more.');
    if (cal.access !== 'owner' && cal.access !== 'writer') throw new GoogleCalendarError(403, `${cal.summary} is read-only.`);
    return cal;
  }

  function toWidgetEvent(a, cal, ev, key) {
    const allDay = Boolean(ev.start?.date);
    const start = allDay ? ev.start.date : Date.parse(ev.start?.dateTime ?? '');
    const end = allDay ? (ev.end?.date ?? addDaysToKey(ev.start.date, 1)) : Date.parse(ev.end?.dateTime ?? ev.start?.dateTime ?? '');
    if (!allDay && !Number.isFinite(start)) return null;
    const writable = cal.access === 'owner' || cal.access === 'writer';
    return {
      id: `${key}:${ev.id}`,
      calendar: key,
      title: str(ev.summary, 300) || '(No title)',
      location: str(ev.location, 300),
      description: str(ev.description, 1000),
      allDay,
      start,
      end: Number.isFinite(end) || allDay ? end : start,
      editable: writable,
      ref: { account: a.id, calendar: cal.id, event: ev.id, series: ev.recurringEventId ?? null },
      shift: ev.extendedProperties?.private?.[SHIFT_TAG] === 'shift' ? (ev.extendedProperties.private.shiftType ?? null) : null,
    };
  }

  /** Calendars and events in [fromMs, toMs) for the widget, in the same shape as the iCal feeds. */
  async function events(fromMs, toMs, zone) {
    const c = await load();
    if (!c.accounts.length) return { connected: false, calendars: [], events: [] };
    const calendars = [];
    const out = [];
    const timeMin = new Date(fromMs).toISOString();
    const timeMax = new Date(toMs).toISOString();
    await Promise.all(
      c.accounts.flatMap((a) =>
        (a.calendars ?? [])
          .filter((cal) => cal.show)
          .map(async (cal) => {
            const key = calendarKey(a.id, cal.id);
            const ck = `${a.id}|${cal.id}|${fromMs}|${toMs}|${zone}`;
            let hit = cache.get(ck);
            if (!hit || now() - hit.at > (hit.error ? 30_000 : TTL)) {
              try {
                const items = await listEvents(a.id, cal.id, { timeMin, timeMax, singleEvents: 'true', orderBy: 'startTime', timeZone: zone });
                hit = { at: now(), items, error: null };
              } catch (err) {
                hit = { ...(hit ?? { items: null }), at: now(), error: err.message };
              }
              cache.set(ck, hit);
            }
            const person = a.name || a.email;
            calendars.push({
              id: key,
              name: cal.primary ? person : `${person} · ${cal.summary}`,
              person,
              color: cal.primary ? a.color : (cal.color ?? otherColor(a.color, cal.id)),
              updated: hit.items ? hit.at : null,
              error: errors.get(a.id) ?? (hit.error ? `${person}: ${hit.error}` : null),
              writable: cal.access === 'owner' || cal.access === 'writer',
              account: a.id,
              google: cal.id,
              target: a.target === cal.id,
              order: c.accounts.indexOf(a) * 1000 + (cal.primary ? 0 : 1 + (a.calendars ?? []).indexOf(cal)),
            });
            for (const ev of hit.items ?? []) {
              if (ev.status === 'cancelled') continue;
              const w = toWidgetEvent(a, cal, ev, key);
              if (w) out.push(w);
            }
          }),
      ),
    );
    calendars.sort((x, y) => x.order - y.order);
    return { connected: true, calendars: calendars.map(({ order, ...rest }) => rest), events: out };
  }

  // ---- Writing events --------------------------------------------------------

  function eventBody(input, zone) {
    const title = str(input.title, 300);
    if (!title) throw new GoogleCalendarError(400, 'Give the event a name.');
    const body = { summary: title, location: str(input.location, 300), description: str(input.description, 4000) };
    if (input.allDay) {
      if (!DATE.test(input.start ?? '') || !DATE.test(input.end ?? '') || input.end <= input.start) {
        throw new GoogleCalendarError(400, 'All-day events need a first and last day (end after start).');
      }
      body.start = { date: input.start };
      body.end = { date: input.end };
    } else {
      const s = Number(input.start);
      const e = Number(input.end);
      if (!Number.isFinite(s) || !Number.isFinite(e) || e < s) throw new GoogleCalendarError(400, 'The event has to end after it starts.');
      body.start = { dateTime: new Date(s).toISOString(), timeZone: zone };
      body.end = { dateTime: new Date(e).toISOString(), timeZone: zone };
    }
    return body;
  }

  async function createEvent(input) {
    const zone = str(input?.tz, 64) || serverZone;
    const c = await load();
    const a = findAccount(c, input?.account);
    writableCalendar(a, input?.calendar);
    const body = eventBody(input, zone);
    if (input.repeat && REPEATS.has(input.repeat)) body.recurrence = [`RRULE:FREQ=${input.repeat.toUpperCase()}`];
    const ev = await api(a.id, 'POST', `/calendars/${encodeURIComponent(input.calendar)}/events`, { body });
    cache.clear();
    return { ok: true, id: ev?.id ?? null };
  }

  /** scope 'series' edits every event of a repeating one, but only its words: times stay per event. */
  async function updateEvent(input) {
    const ref = input?.ref ?? {};
    const zone = str(input?.tz, 64) || serverZone;
    const c = await load();
    const a = findAccount(c, ref.account);
    writableCalendar(a, ref.calendar);
    const series = input.scope === 'series' && ref.series;
    const full = eventBody(input, zone);
    const body = series ? { summary: full.summary, location: full.location, description: full.description } : full;
    const id = series ? ref.series : ref.event;
    if (!id) throw new GoogleCalendarError(400, 'Which event?');
    await api(a.id, 'PATCH', `/calendars/${encodeURIComponent(ref.calendar)}/events/${encodeURIComponent(id)}`, { body });
    if (input.calendar && input.calendar !== ref.calendar) {
      writableCalendar(a, input.calendar);
      await api(a.id, 'POST', `/calendars/${encodeURIComponent(ref.calendar)}/events/${encodeURIComponent(id)}/move`, { query: { destination: input.calendar } });
    }
    cache.clear();
    return { ok: true };
  }

  async function deleteEvent(input) {
    const ref = input?.ref ?? {};
    const c = await load();
    const a = findAccount(c, ref.account);
    writableCalendar(a, ref.calendar);
    const id = input.scope === 'series' && ref.series ? ref.series : ref.event;
    if (!id) throw new GoogleCalendarError(400, 'Which event?');
    await api(a.id, 'DELETE', `/calendars/${encodeURIComponent(ref.calendar)}/events/${encodeURIComponent(id)}`);
    cache.clear();
    return { ok: true };
  }

  // ---- Accounts ----------------------------------------------------------------

  async function editAccount(id, body) {
    let out;
    await update((c) => {
      const a = findAccount(c, id);
      const next = { ...a };
      if (typeof body?.name === 'string' && body.name.trim()) next.name = str(body.name, 40);
      if (typeof body?.color === 'string' && COLOR.test(body.color)) next.color = body.color;
      if (body?.show && typeof body.show === 'object') {
        next.calendars = (a.calendars ?? []).map((cal) => (cal.id in body.show ? { ...cal, show: Boolean(body.show[cal.id]) } : cal));
      }
      if (typeof body?.target === 'string' && (a.calendars ?? []).some((cal) => cal.id === body.target)) next.target = body.target;
      out = next;
      return { ...c, accounts: c.accounts.map((x) => (x.id === id ? next : x)) };
    });
    cache.clear();
    return publicAccount(out);
  }

  /** Reloads an account's calendar list (a calendar added or shared in Google since signing in). */
  async function refreshAccount(id) {
    const items = await fetchCalendarList(await token(id));
    let out;
    await update((c) => {
      const a = findAccount(c, id);
      out = { ...a, calendars: mergeCalendars(a.calendars, items) };
      return { ...c, accounts: c.accounts.map((x) => (x.id === id ? out : x)) };
    });
    cache.clear();
    return publicAccount(out);
  }

  async function removeAccount(id) {
    const c = await load();
    const a = findAccount(c, id);
    if (a.refreshToken) {
      await request(`${REVOKE}?${new URLSearchParams({ token: a.refreshToken })}`, { method: 'POST' }).catch(() => {});
    }
    await update((fresh) => ({ ...fresh, accounts: fresh.accounts.filter((x) => x.id !== id) }));
    errors.delete(id);
    cache.clear();
    return status();
  }

  // ---- Shifts ------------------------------------------------------------------

  function profileFor(shifts, a) {
    const p = shifts.profiles[a.id] ?? {};
    const calendar = (a.calendars ?? []).some((x) => x.id === p.calendar && (x.access === 'owner' || x.access === 'writer'))
      ? p.calendar
      : (a.calendars ?? []).find((x) => x.primary)?.id ?? null;
    return {
      account: a.id,
      name: a.name || a.email,
      color: a.color,
      enabled: Boolean(p.enabled),
      calendar,
      types: normalizeShiftTypes(p.types),
      reminderDay: Number.isInteger(p.reminderDay) && p.reminderDay >= 1 && p.reminderDay <= 28 ? p.reminderDay : 15,
    };
  }

  async function shiftEvents(a, calendarId, month, zone) {
    const days = monthDays(month);
    // A night shift on the last day ends the next morning; list a day either side so nothing is missed.
    const items = await listEvents(a.id, calendarId, {
      timeMin: new Date(Date.parse(`${addDaysToKey(days[0], -1)}T00:00:00Z`)).toISOString(),
      timeMax: new Date(Date.parse(`${addDaysToKey(days.at(-1), 2)}T00:00:00Z`)).toISOString(),
      singleEvents: 'true',
      timeZone: zone,
    });
    // Filtered here, not with Google's privateExtendedProperty search: that search can miss events added a
    // moment ago, which made the painter show saved shifts as empty and add them a second time.
    return items.filter(
      (ev) =>
        ev.status !== 'cancelled' &&
        ev.extendedProperties?.private?.[SHIFT_TAG] === 'shift' &&
        (ev.extendedProperties.private.shiftDate ?? '').startsWith(`${month}-`),
    );
  }

  /** Removes extra shift events on one date (left by earlier saves) and returns the rest. */
  async function dedupe(a, calendarId, events) {
    const keep = new Map();
    const extras = [];
    for (const ev of events) {
      const date = ev.extendedProperties.private.shiftDate;
      const had = keep.get(date);
      if (!had) keep.set(date, ev);
      else if (ev.id === shiftId(a.id, calendarId, date)) {
        extras.push(had);
        keep.set(date, ev);
      } else extras.push(ev);
    }
    const kept = new Set(events);
    for (const ev of extras) {
      await api(a.id, 'DELETE', `/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(ev.id)}`);
      kept.delete(ev);
    }
    if (extras.length) cache.clear();
    return { events: [...kept], removed: extras.length };
  }

  async function shiftsStatus() {
    const c = await load();
    const shifts = await loadShifts();
    const profiles = c.accounts.map((a) => {
      const p = profileFor(shifts, a);
      const calendars = (a.calendars ?? []).filter((x) => x.access === 'owner' || x.access === 'writer').map((x) => ({ id: x.id, summary: x.summary }));
      return { ...p, calendars };
    });
    const today = dateIn(now(), serverZone);
    const due = [];
    for (const p of profiles) {
      if (!p.enabled || Number(today.slice(8)) < p.reminderDay) continue;
      const month = nextMonth(today.slice(0, 7));
      if (shifts.reminded[`${p.account}:${month}:entered`]) continue;
      due.push({ account: p.account, name: p.name, month });
    }
    return { profiles, due };
  }

  async function saveProfile(body) {
    const c = await load();
    const a = findAccount(c, body?.account);
    const shifts = await loadShifts();
    const prev = profileFor(shifts, a);
    const next = {
      enabled: body.enabled === undefined ? prev.enabled : Boolean(body.enabled),
      calendar: body.calendar === undefined ? prev.calendar : writableCalendar(a, body.calendar).id,
      types: body.types === undefined ? prev.types : normalizeShiftTypes(body.types),
      reminderDay: Number.isInteger(body.reminderDay) && body.reminderDay >= 1 && body.reminderDay <= 28 ? body.reminderDay : prev.reminderDay,
    };
    await writeJsonFile(shiftsFile, { ...shifts, profiles: { ...shifts.profiles, [a.id]: next } });
    return shiftsStatus();
  }

  async function getMonth(accountId, month, tz) {
    if (!MONTH.test(month ?? '')) throw new GoogleCalendarError(400, 'month is YYYY-MM');
    const zone = str(tz, 64) || serverZone;
    const c = await load();
    const a = findAccount(c, accountId);
    const p = profileFor(await loadShifts(), a);
    if (!p.calendar) throw new GoogleCalendarError(400, 'Pick a calendar for the shifts first.');
    const days = {};
    const { events, removed } = await dedupe(a, p.calendar, await shiftEvents(a, p.calendar, month, zone));
    for (const ev of events) {
      const priv = ev.extendedProperties.private;
      days[priv.shiftDate] ??= priv.shiftType;
    }
    return { account: a.id, month, calendar: p.calendar, days, duplicatesRemoved: removed };
  }

  async function saveMonth(body) {
    const month = body?.month;
    if (!MONTH.test(month ?? '')) throw new GoogleCalendarError(400, 'month is YYYY-MM');
    const zone = str(body.tz, 64) || serverZone;
    const c = await load();
    const a = findAccount(c, body.account);
    const shifts = await loadShifts();
    const p = profileFor(shifts, a);
    if (!p.calendar) throw new GoogleCalendarError(400, 'Pick a calendar for the shifts first.');
    writableCalendar(a, p.calendar);
    const desired = {};
    const valid = new Set(monthDays(month));
    const typeIds = new Set(p.types.map((t) => t.id));
    for (const [date, typeId] of Object.entries(body.days ?? {})) {
      if (valid.has(date) && typeIds.has(typeId)) desired[date] = typeId;
    }
    const existing = await shiftEvents(a, p.calendar, month, zone);
    const idFor = (date) => shiftId(a.id, p.calendar, date);
    const plan = planMonth(existing, desired, p.types, zone, idFor);
    const path = `/calendars/${encodeURIComponent(p.calendar)}/events`;
    const typeById = new Map(p.types.map((t) => [t.id, t]));
    // One at a time: a month is a few dozen calls, and Google rate-limits bursts per user.
    // Each date's shift has a fixed event id, so Google itself refuses a second one on the same day: if the
    // id is taken (an earlier save, or a deleted shift), that event is updated instead.
    for (const date of plan.add) {
      const body = { id: idFor(date), ...shiftEvent(typeById.get(desired[date]), date, zone) };
      try {
        await api(a.id, 'POST', path, { body });
      } catch (err) {
        if (err.googleStatus !== 409) throw err;
        await api(a.id, 'PUT', `${path}/${encodeURIComponent(body.id)}`, { body: { ...shiftEvent(typeById.get(desired[date]), date, zone), status: 'confirmed' } });
      }
    }
    for (const { date, event } of plan.change) {
      await api(a.id, 'PUT', `${path}/${encodeURIComponent(event.id)}`, { body: shiftEvent(typeById.get(desired[date]), date, zone) });
    }
    for (const ev of plan.remove) await api(a.id, 'DELETE', `${path}/${encodeURIComponent(ev.id)}`);
    if (Object.keys(desired).length) {
      const fresh = await loadShifts();
      await writeJsonFile(shiftsFile, { ...fresh, reminded: { ...fresh.reminded, [`${a.id}:${month}:entered`]: true } });
    }
    cache.clear();
    return { ok: true, added: plan.add.length, changed: plan.change.length, removed: plan.remove.length };
  }

  /** Once a month per person, on their reminder day: a bell notification if next month's shifts aren't in yet. */
  async function checkReminders() {
    try {
      const { due } = await shiftsStatus();
      if (!due.length) return;
      const shifts = await loadShifts();
      const reminded = { ...shifts.reminded };
      let changed = false;
      for (const d of due) {
        const k = `${d.account}:${d.month}:notified`;
        if (reminded[k]) continue;
        reminded[k] = true;
        changed = true;
        const label = new Date(`${d.month}-15T12:00:00Z`).toLocaleDateString('en-US', { month: 'long', timeZone: 'UTC' });
        notify({ title: `Enter ${label} shifts`, body: `${d.name}: open the calendar and tap "Enter shifts".`, level: 'info' });
      }
      if (changed) await writeJsonFile(shiftsFile, { ...shifts, reminded });
    } catch {
      // Not signed in or no network: try again next hour.
    }
  }

  function start() {
    if (reminderTimer) return;
    reminderTimer = setInterval(checkReminders, 60 * 60_000);
    reminderTimer.unref?.();
    setTimeout(checkReminders, 30_000).unref?.();
  }

  function stop() {
    clearInterval(reminderTimer);
    reminderTimer = null;
  }

  /** Routes /api/google/... except login and callback (redirects, handled by the server). */
  async function handle(method, parts, body) {
    const [, key, id] = parts;
    if (method === 'GET' && (!key || key === 'status')) return status();
    if (method === 'POST' && key === 'client') return setClient(body);
    if (key === 'account' && id) {
      if (method === 'PUT') return editAccount(id, body);
      if (method === 'POST') return refreshAccount(id);
      if (method === 'DELETE') return removeAccount(id);
    }
    throw new GoogleCalendarError(404, 'Not found');
  }

  return {
    status,
    setClient,
    loginUrl,
    callback,
    events,
    createEvent,
    updateEvent,
    deleteEvent,
    editAccount,
    refreshAccount,
    removeAccount,
    shiftsStatus,
    saveProfile,
    getMonth,
    saveMonth,
    checkReminders,
    start,
    stop,
    handle,
  };
}
