import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createGoogleCalendar, planMonth, shiftEvent, normalizeShiftTypes, DEFAULT_SHIFT_TYPES, nextMonth } from './google-calendar.js';

const ZONE = 'America/Los_Angeles';

/** A tiny stand-in for Google's OAuth and Calendar APIs, keeping events in memory. */
function fakeGoogle() {
  const calls = [];
  const events = new Map([
    ['dan@gmail.com', []],
    ['family123@group.calendar.google.com', []],
  ]);
  let n = 0;
  let refreshes = 0;
  const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  const fetchImpl = async (url, opts = {}) => {
    const u = new URL(String(url));
    const method = opts.method ?? 'GET';
    calls.push(`${method} ${u.pathname}`);
    if (u.href.startsWith('https://oauth2.googleapis.com/token')) {
      const p = new URLSearchParams(opts.body);
      if (p.get('grant_type') === 'refresh_token') {
        refreshes++;
        return json({ access_token: `fresh${refreshes}`, expires_in: 3600 });
      }
      assert.equal(p.get('client_secret'), 'shh-secret-value');
      assert.ok(p.get('code_verifier'));
      return json({
        access_token: 'tok1',
        refresh_token: 'refresh1',
        expires_in: 3600,
        scope: 'openid email https://www.googleapis.com/auth/calendar.events https://www.googleapis.com/auth/calendar.calendarlist.readonly',
      });
    }
    if (u.hostname === 'openidconnect.googleapis.com') return json({ email: 'Dan@gmail.com', given_name: 'Dan' });
    if (u.pathname.endsWith('/users/me/calendarList')) {
      return json({
        items: [
          { id: 'dan@gmail.com', summary: 'dan@gmail.com', primary: true, accessRole: 'owner' },
          { id: 'family123@group.calendar.google.com', summary: 'Family', accessRole: 'writer' },
          { id: 'en.usa#holiday@group.v.calendar.google.com', summary: 'Holidays', accessRole: 'reader' },
        ],
      });
    }
    const m = u.pathname.match(/^\/calendar\/v3\/calendars\/([^/]+)\/events(?:\/([^/]+))?(\/move)?$/);
    if (m) {
      const cal = decodeURIComponent(m[1]);
      const list = events.get(cal) ?? [];
      const id = m[2] && decodeURIComponent(m[2]);
      if (method === 'GET' && !id) {
        const prop = u.searchParams.get('privateExtendedProperty');
        const items = prop
          ? list.filter((e) => e.extendedProperties?.private?.[prop.split('=')[0]] === prop.split('=')[1])
          : list;
        return json({ items });
      }
      if (method === 'POST' && !id) {
        const body = JSON.parse(opts.body);
        // Like Google: a chosen id that exists (even deleted) is refused.
        if (body.id && list.some((e) => e.id === body.id)) return json({ error: { message: 'The requested identifier already exists.' } }, 409);
        const ev = { id: `e${++n}`, status: 'confirmed', ...body };
        // Google answers dateTime in the event's zone with an offset; good enough for these tests.
        for (const k of ['start', 'end']) if (ev[k].dateTime && !/[Z+-]\d\d:\d\d$|Z$/.test(ev[k].dateTime)) ev[k].dateTime += '-08:00';
        list.push(ev);
        events.set(cal, list);
        return json(ev);
      }
      const i = list.findIndex((e) => e.id === id);
      if (i < 0) return json({ error: { message: 'Not Found' } }, 404);
      if (method === 'DELETE') {
        if (list[i].status === 'cancelled') return json({ error: { message: 'Resource has been deleted' } }, 410);
        list[i] = { ...list[i], status: 'cancelled' };
        return new Response(null, { status: 204 });
      }
      if (method === 'PUT' || method === 'PATCH') {
        const body = JSON.parse(opts.body);
        for (const k of ['start', 'end']) if (body[k]?.dateTime && !/Z$|[+-]\d\d:\d\d$/.test(body[k].dateTime)) body[k].dateTime += '-08:00';
        list[i] = method === 'PUT' ? { id, status: 'confirmed', ...body } : { ...list[i], ...body };
        return json(list[i]);
      }
    }
    if (u.hostname === 'oauth2.googleapis.com' && u.pathname === '/revoke') return new Response('', { status: 200 });
    return json({ error: { message: `unexpected ${method} ${u.href}` } }, 500);
  };
  return { fetchImpl, events, calls, get refreshes() { return refreshes; } };
}

async function setup(t, opts = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pidisplay-gcal-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const g = fakeGoogle();
  let clock = Date.parse('2026-12-20T18:00:00Z');
  const notes = [];
  const svc = createGoogleCalendar({
    configFile: path.join(dir, 'google-calendar.json'),
    shiftsFile: path.join(dir, 'calendar-shifts.json'),
    fetchImpl: g.fetchImpl,
    now: () => clock,
    notify: (x) => notes.push(x),
    zone: ZONE,
    ...opts,
  });
  const signIn = async () => {
    await svc.setClient({ clientId: '123-abc.apps.googleusercontent.com', clientSecret: 'shh-secret-value' });
    const url = new URL(await svc.loginUrl('/', null));
    assert.equal(url.searchParams.get('access_type'), 'offline');
    assert.match(url.searchParams.get('scope'), /calendar\.events/);
    return svc.callback(new URLSearchParams({ state: url.searchParams.get('state'), code: 'c0de' }));
  };
  return { dir, g, svc, notes, signIn, tick: (ms) => (clock += ms) };
}

test('shiftEvent: overnight shifts end the next morning; all-day types use dates', () => {
  const [day, night, off] = DEFAULT_SHIFT_TYPES;
  assert.deepEqual(shiftEvent(day, '2027-01-31', ZONE).end, { dateTime: '2027-01-31T19:00:00', timeZone: ZONE });
  assert.deepEqual(shiftEvent(night, '2027-01-31', ZONE).end, { dateTime: '2027-02-01T07:00:00', timeZone: ZONE });
  assert.deepEqual(shiftEvent(off, '2027-12-31', ZONE).end, { date: '2028-01-01' });
  assert.equal(shiftEvent(night, '2027-01-31', ZONE).extendedProperties.private.shiftDate, '2027-01-31');
  assert.equal(nextMonth('2026-12'), '2027-01');
});

test('planMonth keeps matching shifts, changes swapped ones, drops removed ones and duplicates', () => {
  const types = DEFAULT_SHIFT_TYPES;
  const tag = (date, type, id) => {
    const ev = shiftEvent(types.find((t) => t.id === type), date, ZONE);
    return { id, ...ev, start: { dateTime: `${ev.start.dateTime}-08:00`, date: ev.start.date }, end: { dateTime: ev.end.dateTime && `${ev.end.dateTime}-08:00`, date: ev.end.date } };
  };
  const existing = [tag('2027-01-02', 'day', 'a'), tag('2027-01-03', 'day', 'b'), tag('2027-01-04', 'night', 'c'), tag('2027-01-02', 'day', 'dup')];
  const plan = planMonth(existing, { '2027-01-02': 'day', '2027-01-03': 'night', '2027-01-05': 'day' }, types, ZONE);
  assert.deepEqual(plan.add, ['2027-01-05']);
  assert.deepEqual(plan.change.map((x) => x.event.id), ['b']);
  assert.deepEqual(plan.remove.map((x) => x.id).sort(), ['c', 'dup']);
});

test('normalizeShiftTypes cleans input and refuses an empty list', () => {
  const out = normalizeShiftTypes([{ label: 'Charge', start: '06:30', end: '19:00', color: 'red' }, { label: '' }, { id: 'x', label: 'On call', allDay: true }]);
  assert.equal(out.length, 2);
  assert.equal(out[0].start, '06:30');
  assert.match(out[0].color, /^#/);
  assert.equal(out[1].start, '');
  assert.throws(() => normalizeShiftTypes([]), /at least one/);
});

test('sign-in keeps tokens on the server, shows the own calendar first, and reads events', async (t) => {
  const { svc, signIn, dir } = await setup(t);
  const { account } = await signIn();
  assert.equal(account.email, 'dan@gmail.com');
  assert.equal(account.name, 'Dan');
  assert.deepEqual(account.calendars.map((c) => [c.summary, c.show, c.writable]), [
    ['dan@gmail.com', true, true],
    ['Family', false, true],
    ['Holidays', false, false],
  ]);
  const status = JSON.stringify(await svc.status());
  assert.ok(!status.includes('refresh1') && !status.includes('shh-secret'), 'no secrets in status');
  const stat = await fs.stat(path.join(dir, 'google-calendar.json'));
  assert.equal(stat.mode & 0o777, 0o600);

  await svc.editAccount(account.id, { show: { 'family123@group.calendar.google.com': true } });
  await svc.createEvent({
    account: account.id,
    calendar: 'family123@group.calendar.google.com',
    title: 'Dinner at Mom’s',
    allDay: false,
    start: Date.parse('2026-12-26T02:00:00Z'),
    end: Date.parse('2026-12-26T04:00:00Z'),
    location: 'Sacramento, CA',
    repeat: 'weekly',
    tz: ZONE,
  });
  const got = await svc.events(Date.parse('2026-12-20T08:00:00Z'), Date.parse('2027-01-03T08:00:00Z'), ZONE);
  assert.equal(got.connected, true);
  assert.deepEqual(got.calendars.map((c) => c.name), ['Dan', 'Dan · Family']);
  assert.equal(got.events.length, 1);
  const ev = got.events[0];
  assert.equal(ev.title, 'Dinner at Mom’s');
  assert.equal(ev.editable, true);
  assert.equal(ev.start, Date.parse('2026-12-26T02:00:00Z'));
  assert.equal(ev.ref.calendar, 'family123@group.calendar.google.com');

  await svc.updateEvent({ ref: ev.ref, title: 'Dinner', allDay: true, start: '2026-12-25', end: '2026-12-26', tz: ZONE });
  let after = await svc.events(Date.parse('2026-12-20T08:00:00Z'), Date.parse('2027-01-03T08:00:00Z'), ZONE);
  assert.deepEqual([after.events[0].title, after.events[0].allDay, after.events[0].start], ['Dinner', true, '2026-12-25']);
  await svc.deleteEvent({ ref: ev.ref });
  after = await svc.events(Date.parse('2026-12-20T08:00:00Z'), Date.parse('2027-01-03T08:00:00Z'), ZONE);
  assert.equal(after.events.length, 0);

  await assert.rejects(
    svc.createEvent({ account: account.id, calendar: 'en.usa#holiday@group.v.calendar.google.com', title: 'x', allDay: true, start: '2026-12-25', end: '2026-12-26' }),
    /read-only/,
  );
  await assert.rejects(svc.createEvent({ account: account.id, calendar: 'dan@gmail.com', title: ' ', allDay: true, start: '2026-12-25', end: '2026-12-26' }), /name/);
});

test('the access token is refreshed when it expires', async (t) => {
  const { svc, signIn, g, tick } = await setup(t);
  const { account } = await signIn();
  tick(2 * 3600_000);
  await svc.events(Date.parse('2026-12-20T08:00:00Z'), Date.parse('2026-12-27T08:00:00Z'), ZONE);
  assert.equal(g.refreshes, 1);
  assert.equal((await svc.status()).accounts[0].id, account.id);
});

test('a month of shifts saves as tagged events, re-saves only the difference, and stops the reminder', async (t) => {
  const { svc, signIn, g, notes } = await setup(t);
  const { account } = await signIn();
  await svc.saveProfile({ account: account.id, enabled: true, reminderDay: 15 });
  let status = await svc.shiftsStatus();
  assert.deepEqual(status.due, [{ account: account.id, name: 'Dan', month: '2027-01' }]);
  await svc.checkReminders();
  await svc.checkReminders();
  assert.equal(notes.length, 1, 'one reminder per month');
  assert.match(notes[0].title, /January/);

  // A hand-made event on the same calendar is never touched by shift saves.
  await svc.createEvent({ account: account.id, calendar: 'dan@gmail.com', title: 'Dentist', allDay: true, start: '2027-01-05', end: '2027-01-06' });
  let res = await svc.saveMonth({ account: account.id, month: '2027-01', tz: ZONE, days: { '2027-01-03': 'day', '2027-01-04': 'night', '2027-01-31': 'night', '2027-02-01': 'day', '2027-01-09': 'nope' } });
  assert.deepEqual([res.added, res.changed, res.removed], [3, 0, 0]);
  const month = await svc.getMonth(account.id, '2027-01', ZONE);
  assert.deepEqual(month.days, { '2027-01-03': 'day', '2027-01-04': 'night', '2027-01-31': 'night' });
  const jan31 = g.events.get('dan@gmail.com').find((e) => e.extendedProperties?.private?.shiftDate === '2027-01-31');
  assert.match(jan31.end.dateTime, /^2027-02-01T07:00/);

  res = await svc.saveMonth({ account: account.id, month: '2027-01', tz: ZONE, days: { '2027-01-03': 'day', '2027-01-04': 'day' } });
  assert.deepEqual([res.added, res.changed, res.removed], [0, 1, 1]);
  assert.ok(g.events.get('dan@gmail.com').some((e) => e.summary === 'Dentist' && e.status === 'confirmed'));
  const live = () => g.events.get('dan@gmail.com').filter((e) => e.status === 'confirmed' && e.extendedProperties?.private?.pidisplay === 'shift');
  assert.equal(live().length, 2);
  // Adding Jan 31 back reuses its fixed id (Google refuses a second event with it), so it can't double up.
  res = await svc.saveMonth({ account: account.id, month: '2027-01', tz: ZONE, days: { '2027-01-03': 'day', '2027-01-04': 'day', '2027-01-31': 'night' } });
  assert.deepEqual([res.added, res.changed, res.removed], [1, 0, 0]);
  assert.equal(live().filter((e) => e.extendedProperties.private.shiftDate === '2027-01-31').length, 1);
  status = await svc.shiftsStatus();
  assert.deepEqual(status.due, []);
  assert.deepEqual(status.profiles[0].types.map((x) => x.id), ['day', 'night', 'off']);
});

test('removing an account revokes it and forgets its tokens', async (t) => {
  const { svc, signIn, g, dir } = await setup(t);
  const { account } = await signIn();
  const after = await svc.removeAccount(account.id);
  assert.deepEqual(after.accounts, []);
  assert.ok(g.calls.includes('POST /revoke'));
  assert.ok(!(await fs.readFile(path.join(dir, 'google-calendar.json'), 'utf8')).includes('refresh1'));
});

test('sign-in refuses an expired link and a missing calendar permission', async (t) => {
  const { svc } = await setup(t);
  await svc.setClient({ clientId: '123-abc.apps.googleusercontent.com', clientSecret: 'shh-secret-value' });
  await assert.rejects(svc.callback(new URLSearchParams({ state: 'nope', code: 'x' })), /expired/);
  await assert.rejects(svc.callback(new URLSearchParams({ error: 'access_denied' })), /cancelled/);
  await assert.rejects(svc.setClient({ clientId: 'abc', clientSecret: 'x' }), /googleusercontent/);
});

test('duplicate shifts left on a day are cleaned up when the month is opened', async (t) => {
  const { svc, signIn, g } = await setup(t);
  const { account } = await signIn();
  await svc.saveMonth({ account: account.id, month: '2027-01', tz: ZONE, days: { '2027-01-10': 'night' } });
  // What the old version could leave behind: a second, random-id shift event on the same day.
  const [orig] = g.events.get('dan@gmail.com');
  g.events.get('dan@gmail.com').unshift({ ...orig, id: 'olddup1' });
  const month = await svc.getMonth(account.id, '2027-01', ZONE);
  assert.deepEqual(month.days, { '2027-01-10': 'night' });
  assert.equal(month.duplicatesRemoved, 1);
  const live = g.events.get('dan@gmail.com').filter((e) => e.status === 'confirmed');
  assert.deepEqual(live.map((e) => e.id), [orig.id]);
  assert.match(orig.id, /^pdshift[0-9a-f]{26}$/);
});
