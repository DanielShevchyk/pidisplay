process.env.TZ = 'America/Los_Angeles';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createReminders } from './reminders.js';
import { createTrash, upcoming, binGoes, DEFAULT_CONFIG } from './trash.js';

const at = (y, m, d, hh = 0, mm = 0) => new Date(y, m - 1, d, hh, mm).getTime();

// Dec 26 2026 is a Saturday; Tuesdays are Dec 29, Jan 5, Jan 12 …
async function setup(config = {}, start = at(2026, 12, 26, 10)) {
  const clock = { t: start };
  const notes = [];
  const sounds = [];
  const events = [];
  const reminders = createReminders({
    load: async () => null,
    save: async () => {},
    notify: (n) => notes.push(n),
    broadcast: () => {},
    sound: (s) => sounds.push(s),
    now: () => clock.t,
    tickMs: 1e9,
  });
  const trash = createTrash({
    load: async () => ({ config: { ...structuredClone(DEFAULT_CONFIG), ...config }, pickups: {} }),
    save: async () => {},
    broadcast: (s) => events.push(s),
    reminders,
    now: () => clock.t,
    tickMs: 1e9,
  });
  await trash.ready;
  const pass = async (toTime) => {
    clock.t = toTime;
    await trash.tick();
    reminders.tick();
  };
  const call = (m, p, b) => trash.handle(m, p.split('/'), b);
  const due = () => reminders.snapshot().reminders.filter((r) => r.state === 'due');
  return { reminders, trash, clock, notes, sounds, events, pass, call, due };
}

const bins = [
  { id: 'trash', name: 'Trash', color: 'gray', every: 1, anchor: null },
  { id: 'recycling', name: 'Recycling', color: 'blue', every: 2, anchor: '2026-12-29' },
];

test('alternating bins and the pickup list', () => {
  const cfg = { ...DEFAULT_CONFIG, pickupDay: 2, bins };
  const list = upcoming(cfg, '2026-12-26', 4);
  assert.deepEqual(
    list.map((p) => [p.date, p.bins.join('+')]),
    [
      ['2026-12-29', 'trash+recycling'],
      ['2027-01-05', 'trash'],
      ['2027-01-12', 'trash+recycling'],
      ['2027-01-19', 'trash'],
    ],
  );
  // Before the anchor works too.
  assert.equal(binGoes(bins[1], '2026-12-15'), true);
  assert.equal(binGoes(bins[1], '2026-12-22'), false);
  // On pickup day itself, today's pickup is still listed.
  assert.equal(upcoming(cfg, '2026-12-29', 1)[0].date, '2026-12-29');
  assert.deepEqual(upcoming({ ...cfg, pickupDay: null }, '2026-12-26'), []);
});

test('holiday changes move or skip one pickup', () => {
  const cfg = { ...DEFAULT_CONFIG, pickupDay: 2, bins, changes: { '2026-12-29': '2026-12-30', '2027-01-05': null } };
  const list = upcoming(cfg, '2026-12-26', 3);
  assert.deepEqual(list[0], { regular: '2026-12-29', date: '2026-12-30', bins: ['trash', 'recycling'], moved: true, skipped: false });
  assert.equal(list[1].skipped, true);
  // A pickup moved past today from last week still shows.
  const cfg2 = { ...cfg, changes: { '2026-12-22': '2026-12-26' } };
  assert.equal(upcoming(cfg2, '2026-12-26', 1)[0].regular, '2026-12-22');
});

test('evening reminder fires once, Done marks bins out, no morning nag after', async () => {
  const s = await setup({ pickupDay: 2, bins, morning: { on: true, hour: 6, minute: 30 } });
  await s.pass(at(2026, 12, 28, 18, 59));
  assert.equal(s.due().length, 0);
  await s.pass(at(2026, 12, 28, 19, 0));
  const [r] = s.due();
  assert.equal(r.title, 'Take the bins out');
  assert.match(r.notes, /Tomorrow \(Tuesday\) pickup: Trash, Recycling/);
  assert.equal(s.sounds.length, 1);
  assert.match(s.notes[0].title, /🗑️ Take the bins out/);
  await s.pass(at(2026, 12, 28, 19, 5));
  assert.equal(s.sounds.length, 1, 'not raised twice');

  await s.reminders.handle('POST', ['reminders', r.id, 'done']);
  const snap = s.trash.snapshot();
  assert.ok(snap.upcoming[0].outAt);
  await s.pass(at(2026, 12, 29, 6, 30));
  assert.equal(s.due().length, 0);
});

test('morning reminder repeats an unanswered evening one; gone after noon', async () => {
  const s = await setup({ pickupDay: 2, bins, morning: { on: true, hour: 6, minute: 30 } });
  await s.pass(at(2026, 12, 28, 19, 0));
  await s.pass(at(2026, 12, 29, 6, 30));
  assert.equal(s.due().length, 1);
  assert.equal(s.sounds.length, 2);
  assert.match(s.due()[0].notes, /Today \(Tuesday\)/);
  await s.pass(at(2026, 12, 29, 12, 0));
  assert.equal(s.due().length, 0);
  // Next week: only trash.
  await s.pass(at(2027, 1, 4, 19, 0));
  assert.match(s.due()[0].notes, /pickup: Trash$/);
});

test('tile button marks bins out and takes back the popup; undo', async () => {
  const s = await setup({ pickupDay: 2, bins });
  await s.pass(at(2026, 12, 28, 19, 0));
  assert.equal(s.due().length, 1);
  let snap = await s.call('POST', 'trash/pickups/2026-12-29/out');
  assert.equal(s.due().length, 0);
  assert.ok(snap.upcoming[0].outAt);
  snap = await s.call('DELETE', 'trash/pickups/2026-12-29/out');
  assert.equal(snap.upcoming[0].outAt, null);
});

test('bring-in reminder after a pickup the bins went out for', async () => {
  const s = await setup({ pickupDay: 2, bins, bringIn: { on: true, hour: 18, minute: 0 } });
  await s.pass(at(2026, 12, 29, 17, 0));
  await s.call('POST', 'trash/pickups/2026-12-29/out');
  await s.pass(at(2026, 12, 29, 18, 0));
  const [r] = s.due();
  assert.equal(r.title, 'Bring the bins in');
  await s.reminders.handle('POST', ['reminders', r.id, 'done']);
  assert.equal(s.due().length, 0);
  await s.pass(at(2026, 12, 29, 19, 0));
  assert.equal(s.due().length, 0);
});

test('a holiday move shifts the reminder a day', async () => {
  const s = await setup({ pickupDay: 2, bins });
  await s.call('PUT', 'trash/pickups/2026-12-29/change', { to: '2026-12-30' });
  await s.pass(at(2026, 12, 28, 19, 0));
  assert.equal(s.due().length, 0);
  await s.pass(at(2026, 12, 29, 19, 0));
  assert.match(s.due()[0].notes, /Tomorrow \(Wednesday\)/);
  await assert.rejects(s.call('PUT', 'trash/pickups/2026-12-30/change', { to: null }), /not a regular pickup day/);
  // Skipping it takes back the alert.
  await s.call('PUT', 'trash/pickups/2026-12-29/change', { to: null });
  assert.equal(s.due().length, 0);
});

test('config validation and nothing fires before setup', async () => {
  const s = await setup();
  await s.pass(at(2026, 12, 28, 19, 0));
  assert.equal(s.due().length, 0);
  await assert.rejects(s.call('PUT', 'trash/config', { pickupDay: 9 }), /pickupDay/);
  await assert.rejects(s.call('PUT', 'trash/config', { bins: [{ name: 'x', color: 'pink', every: 1 }] }), /color/);
  const snap = await s.call('PUT', 'trash/config', { pickupDay: 1, evening: { hour: 20 } });
  assert.equal(snap.config.pickupDay, 1);
  assert.deepEqual(snap.config.evening, { on: true, hour: 20, minute: 0 });
  assert.equal(snap.upcoming[0].date, '2026-12-28');
});

test('raised reminders cannot be edited from the Reminders tile', async () => {
  const s = await setup({ pickupDay: 2, bins });
  await s.pass(at(2026, 12, 28, 19, 0));
  const [r] = s.due();
  await assert.rejects(s.reminders.handle('PUT', ['reminders', r.id], { title: 'x' }), /another tile/);
});
