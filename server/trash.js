// Trash day: which bins go to the curb on which pickup day, and reminders to take
// them out (the evening before and/or that morning) and to bring them back in.
// Bins can go every week or every 2/3/4 weeks (recycling and yard waste often
// alternate); a holiday can move or skip one pickup. Reminders come through
// server/reminders.js (raise), so they get the same popup, chime, snooze and
// bell entry, and Done there marks the bins as out (or in).
// State lives in trash.json; the Pi's clock and local time zone decide the days.

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
export const COLORS = ['black', 'gray', 'blue', 'green', 'yellow', 'brown', 'red'];
const MAX_BINS = 8;
/** Reminders to take bins out stop at noon on pickup day (the truck has come). */
const OUT_UNTIL_HOUR = 12;
const KEEP_DAYS = 60;

export const DEFAULT_CONFIG = {
  /** 0 = Sunday … 6 = Saturday; null until set up. */
  pickupDay: null,
  bins: [
    { id: 'trash', name: 'Trash', color: 'gray', every: 1, anchor: null },
    { id: 'green', name: 'Green waste', color: 'green', every: 1, anchor: null },
    { id: 'recycling', name: 'Recycling', color: 'blue', every: 2, anchor: null },
  ],
  evening: { on: true, hour: 19, minute: 0 },
  morning: { on: false, hour: 6, minute: 30 },
  bringIn: { on: false, hour: 18, minute: 0 },
  /** Holiday changes, keyed by the regular pickup date: a new date, or null for no pickup. */
  changes: {},
};

export class TrashError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
const bad = (m) => new TrashError(400, m);
const isInt = (v, min, max) => Number.isInteger(v) && v >= min && v <= max;

export const dateKey = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const fromKey = (k) => {
  const [y, m, d] = k.split('-').map(Number);
  return new Date(y, m - 1, d);
};
const dayNum = (k) => {
  const [y, m, d] = k.split('-').map(Number);
  return Math.round(Date.UTC(y, m - 1, d) / 86400000);
};
const addDays = (k, n) => {
  const d = fromKey(k);
  d.setDate(d.getDate() + n);
  return dateKey(d);
};
const at = (k, hour, minute) => {
  const d = fromKey(k);
  d.setHours(hour, minute, 0, 0);
  return d.getTime();
};

function parseDate(v, name) {
  const m = typeof v === 'string' && DATE_RE.exec(v);
  if (!m || dateKey(fromKey(v)) !== v) throw bad(`${name} must be a date like 2026-12-29`);
  return v;
}

/** Does bin b go out on the regular pickup date k? */
export function binGoes(b, k) {
  if (b.every === 1 || !b.anchor) return true;
  const weeks = Math.round((dayNum(k) - dayNum(b.anchor)) / 7);
  return ((weeks % b.every) + b.every) % b.every === 0;
}

/**
 * The next `count` pickups on or after `today` (a date key), holiday changes applied.
 * Each: { regular, date, bins: [ids], moved, skipped }. Skipped pickups are listed (date = regular).
 */
export function upcoming(config, today, count = 6) {
  if (config.pickupDay === null) return [];
  const start = fromKey(today);
  // Begin a week back: last week's pickup may have been moved into this week.
  start.setDate(start.getDate() - 7 + ((config.pickupDay - start.getDay() + 7) % 7));
  const out = [];
  for (let i = 0; out.length < count && i < count + 3; i++) {
    const regular = addDays(dateKey(start), i * 7);
    const change = Object.hasOwn(config.changes, regular) ? config.changes[regular] : undefined;
    const skipped = change === null;
    const date = change ?? regular;
    if (date < today) continue;
    const bins = config.bins.filter((b) => binGoes(b, regular)).map((b) => b.id);
    out.push({ regular, date, bins, moved: !skipped && date !== regular, skipped });
  }
  return out.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
}

const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

function cleanTime(v, name, base) {
  if (v === undefined) return base;
  if (!v || typeof v !== 'object') throw bad(`${name} must be { on, hour, minute }`);
  const t = { ...base };
  if (v.on !== undefined) t.on = Boolean(v.on);
  if (v.hour !== undefined) {
    if (!isInt(v.hour, 0, 23)) throw bad(`${name}.hour must be 0-23`);
    t.hour = v.hour;
  }
  if (v.minute !== undefined) {
    if (!isInt(v.minute, 0, 59)) throw bad(`${name}.minute must be 0-59`);
    t.minute = v.minute;
  }
  return t;
}

function cleanBins(v) {
  if (!Array.isArray(v) || v.length === 0 || v.length > MAX_BINS) throw bad(`bins must be a list of 1-${MAX_BINS} bins`);
  const ids = new Set();
  return v.map((b, i) => {
    if (!b || typeof b !== 'object') throw bad('Each bin must be an object');
    const name = typeof b.name === 'string' ? b.name.trim().slice(0, 30) : '';
    if (!name) throw bad('Each bin needs a name');
    let id = typeof b.id === 'string' && /^[a-z0-9-]{1,40}$/.test(b.id) ? b.id : `bin-${i}`;
    while (ids.has(id)) id += '-x';
    ids.add(id);
    if (!COLORS.includes(b.color)) throw bad(`color must be one of ${COLORS.join(', ')}`);
    if (!isInt(b.every, 1, 4)) throw bad('every must be 1-4 weeks');
    const anchor = b.anchor ? parseDate(b.anchor, 'anchor') : null;
    return { id, name, color: b.color, every: b.every, anchor };
  });
}

export function createTrash({ load, save, broadcast, reminders, now = Date.now, tickMs = 30000 }) {
  let config = structuredClone(DEFAULT_CONFIG);
  /** Per pickup (by actual date): { outAt, inAt, alerted: { evening, morning, in } }. */
  let pickups = {};
  let saving = Promise.resolve();
  let lastDay = '';

  const ready = (async () => {
    const saved = await load();
    if (saved && typeof saved === 'object') {
      config = { ...structuredClone(DEFAULT_CONFIG), ...saved.config };
      pickups = saved.pickups && typeof saved.pickups === 'object' ? saved.pickups : {};
    }
  })();

  const today = () => dateKey(new Date(now()));
  const rec = (date) => (pickups[date] ??= { outAt: null, inAt: null, alerted: {} });
  const binNames = (ids) => ids.map((id) => config.bins.find((b) => b.id === id)?.name).filter(Boolean);

  function snapshot() {
    const t = now();
    const list = upcoming(config, dateKey(new Date(t)));
    return {
      now: t,
      config,
      colors: COLORS,
      upcoming: list.map((p) => ({ ...p, ...(pickups[p.date] ? { outAt: pickups[p.date].outAt, inAt: pickups[p.date].inAt } : { outAt: null, inAt: null }) })),
    };
  }

  function commit() {
    const copy = structuredClone({ config, pickups });
    saving = saving.then(() => save(copy)).catch((err) => console.error('Saving trash day failed', err));
    broadcast(snapshot());
  }

  /** The pickup that reminders are about now: the first one not skipped and not yet over. */
  const current = () => upcoming(config, today()).find((p) => !p.skipped && p.bins.length) ?? null;

  function dayWord(date, t) {
    const diff = dayNum(date) - dayNum(dateKey(new Date(t)));
    const name = DAY_NAMES[fromKey(date).getDay()];
    return diff === 0 ? `Today (${name})` : diff === 1 ? `Tomorrow (${name})` : name;
  }

  async function tick() {
    await ready;
    const t = now();
    let changed = false;
    const d = today();

    // Take back alerts for pickups that went by: "out" after its day, "in" after the next noon.
    const keep = (key) => {
      const [kind, date] = key.split(':');
      if (kind === 'out') return date >= d && t < at(date, OUT_UNTIL_HOUR, 0);
      return t < at(addDays(date, 1), OUT_UNTIL_HOUR, 0);
    };
    if (reminders.raised('trash').some((k) => !keep(k))) await reminders.dismiss('trash', (k) => !keep(k));

    const p = current();
    if (p) {
      const r = pickups[p.date];
      const alerted = r?.alerted ?? {};
      const end = at(p.date, OUT_UNTIL_HOUR, 0);
      const names = binNames(p.bins).join(', ');
      const outAlert = (which) => {
        rec(p.date).alerted[which] = t;
        changed = true;
        void reminders.raise({
          source: 'trash',
          key: `out:${p.date}`,
          mark: '🗑️',
          title: 'Take the bins out',
          notes: `${dayWord(p.date, t)} pickup: ${names}`,
        });
      };
      if (!r?.outAt) {
        const ev = config.evening;
        const mo = config.morning;
        if (ev.on && !alerted.evening && t >= at(addDays(p.date, -1), ev.hour, ev.minute) && t < end) outAlert('evening');
        else if (mo.on && !alerted.morning && t >= at(p.date, mo.hour, mo.minute) && t < end) outAlert('morning');
      }
    }

    // Bring the bins back in, the evening of a pickup they went out for.
    const bi = config.bringIn;
    if (bi.on) {
      for (const date of [d, addDays(d, -1)]) {
        const r = pickups[date];
        if (r?.outAt && !r.inAt && !r.alerted.in && t >= at(date, bi.hour, bi.minute) && t < at(addDays(date, 1), OUT_UNTIL_HOUR, 0)) {
          r.alerted.in = t;
          changed = true;
          void reminders.raise({ source: 'trash', key: `in:${date}`, mark: '🗑️', title: 'Bring the bins in', notes: `Picked up ${DAY_NAMES[fromKey(date).getDay()]}` });
        }
      }
    }

    // Forget old pickups and holiday changes.
    const oldest = addDays(d, -KEEP_DAYS);
    for (const k of Object.keys(pickups)) if (k < oldest) (delete pickups[k], (changed = true));
    for (const k of Object.keys(config.changes)) {
      if (k < oldest && (config.changes[k] === null || config.changes[k] < oldest)) (delete config.changes[k], (changed = true));
    }

    if (d !== lastDay) {
      // A new day: screens move "Tomorrow" to "Today".
      lastDay = d;
      changed = true;
    }
    if (changed) commit();
  }

  reminders.onDone('trash', (key, t) => {
    const [kind, date] = key.split(':');
    if (kind === 'out') rec(date).outAt ??= t;
    if (kind === 'in') rec(date).inAt ??= t;
    commit();
  });

  const interval = setInterval(() => void tick().catch((err) => console.error('Trash day tick failed', err)), tickMs);
  interval.unref?.();
  void ready.then(tick);

  function updateConfig(body) {
    const next = { ...config };
    if (body.pickupDay !== undefined) {
      if (body.pickupDay !== null && !isInt(body.pickupDay, 0, 6)) throw bad('pickupDay must be 0-6 (0 = Sunday)');
      next.pickupDay = body.pickupDay;
    }
    if (body.bins !== undefined) next.bins = cleanBins(body.bins);
    next.evening = cleanTime(body.evening, 'evening', config.evening);
    next.morning = cleanTime(body.morning, 'morning', config.morning);
    next.bringIn = cleanTime(body.bringIn, 'bringIn', config.bringIn);
    // A new pickup day makes old holiday changes meaningless.
    if (next.pickupDay !== config.pickupDay) next.changes = {};
    config = next;
  }

  /**
   * /api/trash[...]: GET snapshot; PUT config; POST pickups/:date/out|in, DELETE pickups/:date/out|in (undo);
   * PUT pickups/:regular/change { to: date | null (no pickup) }, DELETE pickups/:regular/change.
   */
  async function handle(method, parts, body) {
    await ready;
    body = body ?? {};
    const [, what, date, action] = parts;
    const t = now();

    if (method === 'GET' && !what) return snapshot();
    if (what === 'config' && method === 'PUT' && !date) {
      updateConfig(body);
    } else if (what === 'pickups' && date && (action === 'out' || action === 'in')) {
      parseDate(date, 'date');
      const r = rec(date);
      const field = action === 'out' ? 'outAt' : 'inAt';
      if (method === 'POST') {
        r[field] ??= t;
        await reminders.dismiss('trash', (k) => k === `${action}:${date}`);
      } else if (method === 'DELETE') {
        r[field] = null;
        if (action === 'out') r.inAt = null;
      } else throw new TrashError(405, 'Use POST or DELETE');
    } else if (what === 'pickups' && date && action === 'change') {
      parseDate(date, 'date');
      if (config.pickupDay === null || fromKey(date).getDay() !== config.pickupDay) throw bad('That is not a regular pickup day');
      const changes = { ...config.changes };
      const was = changes[date] ?? date;
      if (method === 'PUT') {
        const to = body.to === null ? null : parseDate(body.to, 'to');
        if (to !== null && Math.abs(dayNum(to) - dayNum(date)) > 6) throw bad('Move a pickup by less than a week');
        if (to === date) delete changes[date];
        else changes[date] = to;
      } else if (method === 'DELETE') {
        delete changes[date];
      } else throw new TrashError(405, 'Use PUT or DELETE');
      config = { ...config, changes };
      // Alerts already raised for the old date no longer apply.
      await reminders.dismiss('trash', (k) => k === `out:${was}`);
    } else throw new TrashError(404, 'Not found');

    commit();
    await tick();
    return snapshot();
  }

  return { ready, handle, tick, snapshot, flush: () => saving, stop: () => clearInterval(interval) };
}
