// The shift painter: enter a whole month of work shifts in about a minute. Pick a shift button, then tap or drag
// across the days worked. Saved shifts are ordinary events on the person's Google calendar (so they reach their
// phone too), tagged so the painter can find and update them later without touching anything else.
import { h } from '../../core/dom';
import { openSheet } from '../../core/sheet';
import { placePicker } from '../../core/place-picker';
import { icon } from '../../core/icons';
import {
  addDays,
  api,
  dateKey,
  monthKey,
  parseDate,
  shiftHours,
  shortTime,
  startOfWeek,
  zone,
  type ShiftProfile,
  type ShiftType,
  type ShiftsStatus,
} from './shared';

type Days = Record<string, string>;
const ERASE = '';
const COLORS = ['#ffb443', '#a78bfa', '#3ccf8e', '#4da3ff', '#ff6b9a', '#2dd4bf', '#ff8a4c', '#e5e7eb'];

export interface PainterOptions {
  weekStart: number;
  /** Open on this person (e.g. from the reminder banner). */
  account?: string;
  /** 'YYYY-MM'; default next month. */
  month?: string;
  onSaved(): void;
}

function shiftMonth(month: string, n: number): string {
  const d = parseDate(`${month}-01`);
  return monthKey(new Date(d.getFullYear(), d.getMonth() + n, 1));
}

function monthLabel(month: string) {
  return parseDate(`${month}-01`).toLocaleDateString([], { month: 'long', year: 'numeric' });
}

function daysOf(month: string): string[] {
  const first = parseDate(`${month}-01`);
  const out: string[] = [];
  for (let d = first; d.getMonth() === first.getMonth(); d = addDays(d, 1)) out.push(dateKey(d));
  return out;
}

function typeTime(t: ShiftType) {
  return t.allDay ? 'All day' : `${shortTime(t.start)}–${shortTime(t.end)}`;
}

export async function openShiftPainter(opts: PainterOptions) {
  let status: ShiftsStatus;
  try {
    status = await api<ShiftsStatus>('GET', '/api/calendar/shifts');
  } catch (err) {
    openSheet('Enter shifts', [h('p', { class: 'menu-text' }, err instanceof Error ? err.message : String(err))]);
    return;
  }
  const people = status.profiles.filter((p) => p.calendars.length);
  if (!people.length) {
    openSheet('Enter shifts', [h('p', { class: 'menu-text' }, 'Sign in a Google account first (the person icon on the calendar), so the shifts have a calendar to go to.')]);
    return;
  }

  let profile: ShiftProfile = people.find((p) => p.account === opts.account) ?? people.find((p) => p.enabled) ?? people[0];
  let month = opts.month ?? shiftMonth(monthKey(new Date()), 1);
  let saved: Days = {};
  let days: Days = {};
  let brush: string = profile.types[0]?.id ?? ERASE;
  let loading = true;
  let busy = false;
  let message = '';
  let mode: 'paint' | 'pattern' | 'confirm' | 'setup' = profile.enabled ? 'paint' : 'setup';
  let loadSeq = 0;

  const root = h('div', { class: 'shift-painter' });
  const sheet = openSheet('Enter shifts', [root]);
  sheet.body.closest('.sheet')?.classList.add('shift-sheet');

  const typeById = () => new Map(profile.types.map((t) => [t.id, t]));
  const dirty = () => JSON.stringify(sortKeys(days)) !== JSON.stringify(sortKeys(saved));

  const load = async () => {
    const mine = ++loadSeq;
    loading = true;
    message = '';
    paint();
    try {
      const got = await api<{ days: Days }>('GET', `/api/calendar/shifts/month?${new URLSearchParams({ account: profile.account, month, tz: zone() })}`);
      if (mine !== loadSeq) return;
      saved = got.days;
      days = { ...got.days };
    } catch (err) {
      if (mine !== loadSeq) return;
      saved = {};
      days = {};
      message = err instanceof Error ? err.message : String(err);
    }
    loading = false;
    paint();
  };

  const goMonth = (n: number) => {
    if (dirty() && !confirm('Leave this month without saving?')) return;
    month = shiftMonth(month, n);
    void load();
  };

  // ---- Painting by touch: tap a day, or drag across days. Starting on a day that already has this
  // shift erases instead, for the rest of that drag.
  let dragValue: string | null = null;
  const setDay = (date: string, value: string) => {
    if (value === ERASE) delete days[date];
    else days[date] = value;
  };
  const cellAt = (x: number, y: number) => (document.elementFromPoint(x, y) as HTMLElement | null)?.closest<HTMLElement>('[data-date]');
  const onDown = (e: PointerEvent) => {
    const cell = (e.target as HTMLElement).closest<HTMLElement>('[data-date]');
    if (!cell || loading || busy) return;
    e.preventDefault();
    const date = cell.dataset.date!;
    dragValue = brush !== ERASE && days[date] === brush ? ERASE : brush;
    setDay(date, dragValue);
    paintGrid();
  };
  const onMove = (e: PointerEvent) => {
    if (dragValue === null) return;
    const cell = cellAt(e.clientX, e.clientY);
    if (!cell) return;
    const date = cell.dataset.date!;
    if ((days[date] ?? ERASE) === dragValue) return;
    setDay(date, dragValue);
    paintGrid();
  };
  const onUp = () => {
    if (dragValue === null) return;
    dragValue = null;
    paint();
  };
  window.addEventListener('pointermove', onMove);
  window.addEventListener('pointerup', onUp);
  window.addEventListener('pointercancel', onUp);
  const cleanup = new MutationObserver(() => {
    if (root.isConnected) return;
    window.removeEventListener('pointermove', onMove);
    window.removeEventListener('pointerup', onUp);
    window.removeEventListener('pointercancel', onUp);
    cleanup.disconnect();
  });
  cleanup.observe(document.body, { childList: true });

  const grid = h('div', { class: 'shift-grid' });
  grid.addEventListener('pointerdown', onDown);
  grid.style.touchAction = 'none';

  const paintGrid = () => {
    const types = typeById();
    const first = parseDate(`${month}-01`);
    const from = startOfWeek(first, opts.weekStart);
    const heads = Array.from({ length: 7 }, (_, i) => h('div', { class: 'shift-head' }, addDays(from, i).toLocaleDateString([], { weekday: 'short' })));
    const cells: HTMLElement[] = [];
    const today = dateKey(new Date());
    for (let d = from; ; d = addDays(d, 1)) {
      const inMonth = d.getMonth() === first.getMonth();
      if (!inMonth && d > first && d.getDay() === opts.weekStart) break;
      const key = dateKey(d);
      if (!inMonth) {
        cells.push(h('div', { class: 'shift-cell other' }));
        continue;
      }
      const t = days[key] ? types.get(days[key]) : undefined;
      const changed = (days[key] ?? '') !== (saved[key] ?? '');
      cells.push(
        h(
          'div',
          { class: `shift-cell${t ? ' on' : ''}${changed ? ' changed' : ''}${key === today ? ' today' : ''}`, 'data-date': key, style: t ? `--c: ${t.color}` : '' },
          h('span', { class: 'shift-dn' }, String(d.getDate())),
          t && h('span', { class: 'shift-tag' }, t.short),
          t && h('span', { class: 'shift-time' }, t.allDay ? t.label : shortTime(t.start)),
        ),
      );
    }
    grid.classList.toggle('loading', loading);
    grid.replaceChildren(...heads, ...cells);
    summary.replaceChildren(...summaryParts());
  };

  const summary = h('div', { class: 'shift-summary' });
  const summaryParts = () => {
    const types = typeById();
    const counts = new Map<string, number>();
    let hours = 0;
    for (const id of Object.values(days)) {
      counts.set(id, (counts.get(id) ?? 0) + 1);
      hours += shiftHours(types.get(id)!);
    }
    const parts: Node[] = [];
    for (const t of profile.types) {
      const n = counts.get(t.id);
      if (n) parts.push(h('span', { class: 'shift-count', style: `--c: ${t.color}` }, `${n} ${t.label.toLowerCase()}${n === 1 ? '' : 's'}`));
    }
    if (hours) parts.push(h('span', { class: 'shift-hours' }, `${Math.round(hours * 10) / 10} hours`));
    if (!parts.length) parts.push(h('span', { class: 'shift-hours' }, loading ? 'Loading…' : 'No shifts yet. Pick a shift below, then tap the days.'));
    return parts;
  };

  // ---- Shortcuts -----------------------------------------------------------------------------------------

  /** Copies the 4 weeks before this month onto it, weekday for weekday (for rotations that repeat). */
  const repeatLastWeeks = async () => {
    busy = true;
    paint();
    try {
      const prev = await api<{ days: Days }>('GET', `/api/calendar/shifts/month?${new URLSearchParams({ account: profile.account, month: shiftMonth(month, -1), tz: zone() })}`);
      const next: Days = {};
      for (const key of daysOf(month)) {
        // Days 29-31 copy from this month's first days, which were just filled the same way.
        const src = dateKey(addDays(parseDate(key), -28));
        const id = src.startsWith(month) ? next[src] : prev.days[src];
        if (id) next[key] = id;
      }
      if (!Object.keys(next).length) message = `Nothing to copy: ${monthLabel(shiftMonth(month, -1))} has no saved shifts.`;
      else days = next;
    } catch (err) {
      message = err instanceof Error ? err.message : String(err);
    }
    busy = false;
    paint();
  };

  let patternOn = 3;
  let patternOff = 4;
  let patternStart = 1;
  const applyPattern = () => {
    const all = daysOf(month);
    const next: Days = { ...days };
    for (let i = patternStart - 1; i < all.length; i++) {
      const k = (i - (patternStart - 1)) % (patternOn + patternOff);
      if (k < patternOn) next[all[i]] = brush;
      else if (next[all[i]] === brush) delete next[all[i]];
    }
    days = next;
    mode = 'paint';
    paint();
  };

  const stepper = (label: string, get: () => number, set: (n: number) => void, min: number, max: number) =>
    h(
      'div',
      { class: 'shift-stepper' },
      h('span', {}, label),
      h('button', { class: 'btn', onclick: () => (set(Math.max(min, get() - 1)), paint()) }, '−'),
      h('b', {}, String(get())),
      h('button', { class: 'btn', onclick: () => (set(Math.min(max, get() + 1)), paint()) }, '+'),
    );

  // ---- Saving -------------------------------------------------------------------------------------------------

  const diff = () => {
    let add = 0;
    let change = 0;
    let remove = 0;
    for (const key of new Set([...Object.keys(days), ...Object.keys(saved)])) {
      if (days[key] && !saved[key]) add++;
      else if (!days[key] && saved[key]) remove++;
      else if (days[key] !== saved[key]) change++;
    }
    return { add, change, remove };
  };

  const save = async () => {
    busy = true;
    paint();
    try {
      const res = await api<{ added: number; changed: number; removed: number }>('POST', '/api/calendar/shifts/month', {
        account: profile.account,
        month,
        tz: zone(),
        days,
      });
      saved = { ...days };
      message = `Saved to Google Calendar: ${res.added} added, ${res.changed} changed, ${res.removed} removed.`;
      mode = 'paint';
      opts.onSaved();
    } catch (err) {
      message = err instanceof Error ? err.message : String(err);
      mode = 'paint';
    }
    busy = false;
    paint();
  };

  // ---- Setup: shift buttons, which calendar, reminder day -------------------------------------------

  let draft: ShiftType[] = [];
  let draftCalendar = profile.calendar;
  let draftDay = profile.reminderDay;
  const startSetup = () => {
    draft = profile.types.map((t) => ({ ...t }));
    draftCalendar = profile.calendar;
    draftDay = profile.reminderDay;
    mode = 'setup';
    paint();
  };

  const typeRow = (t: ShiftType, i: number) => {
    const label = h('input', { type: 'text', class: 'shift-ed-label', value: t.label, maxlength: 40, placeholder: 'Name, e.g. Day shift' }) as HTMLInputElement;
    label.addEventListener('input', () => (t.label = label.value));
    const short = h('input', { type: 'text', class: 'shift-ed-short', value: t.short, maxlength: 3, 'aria-label': 'Letter shown on the day' }) as HTMLInputElement;
    short.addEventListener('input', () => (t.short = short.value));
    const startIn = h('input', { type: 'time', class: 'cal-ed-input', value: t.start || '07:00', step: 900 }) as HTMLInputElement;
    const endIn = h('input', { type: 'time', class: 'cal-ed-input', value: t.end || '19:00', step: 900 }) as HTMLInputElement;
    startIn.addEventListener('change', () => (t.start = startIn.value));
    endIn.addEventListener('change', () => (t.end = endIn.value));
    const allDay = h('input', { type: 'checkbox', class: 'toggle', checked: t.allDay, 'aria-label': 'All day' }) as HTMLInputElement;
    allDay.addEventListener('change', () => {
      t.allDay = allDay.checked;
      if (!t.allDay) {
        t.start ||= startIn.value;
        t.end ||= endIn.value;
      }
      paint();
    });
    const color = h(
      'button',
      { class: 'shift-ed-color', style: `--c: ${t.color}`, 'aria-label': 'Change color', onclick: () => ((t.color = COLORS[(COLORS.indexOf(t.color) + 1) % COLORS.length]), paint()) },
    );
    const where = placePicker({
      placeholder: 'Unit or hospital (optional)',
      value: t.location,
      places: {},
      search: async (q) => {
        const out: Record<string, { name: string }> = {};
        for (const x of draft) if (x.location && x.location.toLowerCase().includes(q)) out[x.location] = { name: 'Used before' };
        try {
          const res = await fetch(`/api/weather/places?${new URLSearchParams({ q })}`);
          if (res.ok) for (const p of (await res.json()) as { label: string; country: string }[]) out[p.label] ??= { name: p.country };
        } catch {
          // Offline: only the places used before.
        }
        return out;
      },
      freeText: true,
      emptyText: 'Keep typing, or leave it as typed.',
      onPick: (v) => (t.location = v),
      onClear: () => (t.location = ''),
    });
    return h(
      'div',
      { class: 'shift-ed-row' },
      color,
      short,
      label,
      h('label', { class: 'shift-ed-allday' }, allDay, 'All day'),
      !t.allDay && h('span', { class: 'shift-ed-times' }, startIn, '–', endIn),
      where,
      h('button', { class: 'btn btn-ghost', 'aria-label': 'Remove', disabled: draft.length < 2, onclick: () => (draft.splice(i, 1), paint()) }, icon('trash-2')),
    );
  };

  const saveSetup = async () => {
    busy = true;
    message = '';
    paint();
    try {
      const types = draft.map((t) => ({ ...t, label: t.label.trim(), short: t.short.trim() }));
      const res = await api<ShiftsStatus>('PUT', '/api/calendar/shifts/profile', {
        account: profile.account,
        enabled: true,
        calendar: draftCalendar,
        types,
        reminderDay: draftDay,
      });
      status = res;
      const fresh = res.profiles.find((p) => p.account === profile.account);
      if (fresh) {
        profile = fresh;
        people.splice(people.findIndex((p) => p.account === fresh.account), 1, { ...fresh });
      }
      if (!profile.types.some((t) => t.id === brush)) brush = profile.types[0].id;
      mode = 'paint';
      busy = false;
      await load();
      return;
    } catch (err) {
      message = err instanceof Error ? err.message : String(err);
    }
    busy = false;
    paint();
  };

  // ---- Layout -----------------------------------------------------------------------------------------------

  const paint = () => {
    const parts: Part[] = [];
    if (people.length > 1) {
      parts.push(
        h(
          'div',
          { class: 'chips' },
          ...people.map((p) =>
            h(
              'button',
              {
                class: `chip${p.account === profile.account ? ' active' : ''}`,
                onclick: () => {
                  if (p.account === profile.account || (dirty() && !confirm('Leave this month without saving?'))) return;
                  profile = p;
                  brush = p.types[0]?.id ?? ERASE;
                  mode = p.enabled ? 'paint' : 'setup';
                  if (mode === 'setup') startSetup();
                  void load();
                },
              },
              p.name,
            ),
          ),
        ),
      );
    }

    if (mode === 'setup') {
      if (!draft.length) {
        draft = profile.types.map((t) => ({ ...t }));
        draftCalendar = profile.calendar;
        draftDay = profile.reminderDay;
      }
      parts.push(
        h('p', { class: 'menu-text dim' }, `Set up ${profile.name}'s shift buttons once. Each one becomes a button to paint days with.`),
        h('div', { class: 'shift-ed-list' }, ...draft.map(typeRow)),
        draft.length < 12 &&
          h(
            'button',
            {
              class: 'btn',
              onclick: () => {
                draft.push({ id: `t${Date.now().toString(36)}`, label: '', short: '', start: '07:00', end: '15:30', color: COLORS[draft.length % COLORS.length], allDay: false, location: '' });
                paint();
              },
            },
            icon('plus'),
            ' Add a shift button',
          ),
        h(
          'label',
          { class: 'field' },
          h('span', {}, 'Save shifts to'),
          h(
            'select',
            { onchange: (e: Event) => (draftCalendar = (e.target as HTMLSelectElement).value) },
            ...profile.calendars.map((c) => h('option', { value: c.id, selected: c.id === draftCalendar }, c.summary)),
          ),
        ),
        h(
          'div',
          { class: 'field' },
          h('span', {}, 'Remind me to enter next month on the'),
          stepper('', () => draftDay, (n) => (draftDay = n), 1, 28),
        ),
        message && h('p', { class: 'cal-ed-error' }, message),
        h(
          'div',
          { class: 'menu-actions' },
          h('span', { class: 'spacer' }),
          profile.enabled && h('button', { class: 'btn', onclick: () => ((mode = 'paint'), (draft = []), paint()) }, 'Cancel'),
          h('button', { class: 'btn btn-primary', disabled: busy, onclick: saveSetup }, busy ? 'Saving…' : 'Save shift buttons'),
        ),
      );
      root.replaceChildren(...clean(parts));
      return;
    }

    const left: Part[] = [];
    const side: Part[] = [];
    left.push(
      h(
        'div',
        { class: 'shift-top' },
        h('button', { class: 'btn', 'aria-label': 'Previous month', onclick: () => goMonth(-1) }, icon('chevron-left')),
        h('div', { class: 'shift-month' }, monthLabel(month)),
        h('button', { class: 'btn', 'aria-label': 'Next month', onclick: () => goMonth(1) }, icon('chevron-right')),
        h('span', { class: 'spacer' }),
        h('button', { class: 'btn btn-ghost', onclick: startSetup }, icon('settings'), ' Shift buttons'),
      ),
      summary,
      grid,
    );

    const brushes = h(
      'div',
      { class: 'shift-brushes' },
      ...profile.types.map((t) =>
        h(
          'button',
          { class: `shift-brush${brush === t.id ? ' active' : ''}`, style: `--c: ${t.color}`, onclick: () => ((brush = t.id), paint()) },
          h('span', { class: 'shift-brush-tag' }, t.short),
          h('span', { class: 'shift-brush-text' }, h('b', {}, t.label), h('small', {}, typeTime(t))),
        ),
      ),
      h('button', { class: `shift-brush erase${brush === ERASE ? ' active' : ''}`, onclick: () => ((brush = ERASE), paint()) }, h('span', { class: 'shift-brush-tag' }, icon('x')), h('span', { class: 'shift-brush-text' }, h('b', {}, 'Clear'), h('small', {}, 'Tap days to empty'))),
    );
    side.push(brushes);

    if (mode === 'pattern') {
      const t = typeById().get(brush);
      side.push(
        h(
          'div',
          { class: 'shift-pattern' },
          h('div', { class: 'menu-text' }, t ? `Fill a rotation of ${t.label.toLowerCase()}s` : 'Pick a shift button first'),
          stepper('Work', () => patternOn, (n) => (patternOn = n), 1, 14),
          stepper('Off', () => patternOff, (n) => (patternOff = n), 1, 14),
          stepper('Starting on the', () => patternStart, (n) => (patternStart = n), 1, daysOf(month).length),
          h(
            'div',
            { class: 'menu-actions' },
            h('span', { class: 'spacer' }),
            h('button', { class: 'btn', onclick: () => ((mode = 'paint'), paint()) }, 'Cancel'),
            h('button', { class: 'btn btn-primary', disabled: !t, onclick: applyPattern }, 'Fill'),
          ),
        ),
      );
    } else if (mode === 'confirm') {
      const d = diff();
      side.push(
        h(
          'div',
          { class: 'shift-pattern' },
          h('div', { class: 'menu-text' }, `Save ${monthLabel(month)} to ${profile.calendars.find((c) => c.id === profile.calendar)?.summary ?? 'Google Calendar'}?`),
          h('div', { class: 'menu-text dim' }, [d.add && `${d.add} new`, d.change && `${d.change} changed`, d.remove && `${d.remove} removed`].filter(Boolean).join(', ') || 'Nothing changed.'),
          h(
            'div',
            { class: 'menu-actions' },
            h('span', { class: 'spacer' }),
            h('button', { class: 'btn', onclick: () => ((mode = 'paint'), paint()) }, 'Back'),
            h('button', { class: 'btn btn-primary', disabled: busy, onclick: save }, busy ? 'Saving…' : 'Save'),
          ),
        ),
      );
    } else {
      side.push(
        message && h('p', { class: 'menu-text dim shift-message' }, message),
        h(
          'div',
          { class: 'menu-actions' },
          h('button', { class: 'btn', disabled: loading || busy, onclick: repeatLastWeeks }, icon('refresh-cw'), ' Repeat last 4 weeks'),
          h('button', { class: 'btn', disabled: loading || brush === ERASE, onclick: () => ((mode = 'pattern'), paint()) }, 'Fill rotation'),
          h('button', { class: 'btn', disabled: loading || !Object.keys(days).length, onclick: () => ((days = {}), paint()) }, 'Clear month'),
          h('span', { class: 'spacer' }),
          h('button', { class: 'btn', onclick: () => (dirty() && !confirm('Close without saving?') ? null : sheet.close()) }, 'Close'),
          h('button', { class: 'btn btn-primary', disabled: loading || busy || !dirty(), onclick: () => ((mode = 'confirm'), paint()) }, 'Save month'),
        ),
      );
    }
    parts.push(h('div', { class: 'shift-main' }, h('div', { class: 'shift-left' }, ...clean(left)), h('div', { class: 'shift-side' }, ...clean(side))));
    paintGrid();
    root.replaceChildren(...clean(parts));
  };

  if (mode === 'setup') startSetup();
  await load();
}

type Part = Node | string | false | null | undefined | 0;
const clean = (parts: Part[]) => parts.filter((p): p is Node | string => Boolean(p));

function sortKeys(d: Days) {
  return Object.fromEntries(Object.entries(d).sort(([a], [b]) => a.localeCompare(b)));
}
