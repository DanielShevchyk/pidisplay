// The add / edit event sheet: big touch targets, sensible defaults (the tapped day, the next half hour, an hour
// long, the person's own calendar), and the place field with suggestions while typing.
import { h } from '../../core/dom';
import { openSheet } from '../../core/sheet';
import { placePicker, type Places } from '../../core/place-picker';
import { icon } from '../../core/icons';
import { addDays, api, dateKey, eventEnd, eventStart, parseDate, zone, type CalEvent, type CalendarInfo } from './shared';

const REPEATS = [
  ['', 'Never'],
  ['daily', 'Daily'],
  ['weekly', 'Weekly'],
  ['monthly', 'Monthly'],
  ['yearly', 'Yearly'],
] as const;
const DURATIONS = [
  [30, '30 min'],
  [60, '1 hr'],
  [120, '2 hr'],
  [180, '3 hr'],
  [480, '8 hr'],
  [720, '12 hr'],
] as const;
const LAST_CALENDAR = 'pidisplay.calendar.lastCalendar';

export interface EditorOptions {
  /** Writable calendars to choose from. */
  calendars: CalendarInfo[];
  /** Places used by events already on screen, offered first in the location field. */
  recentPlaces: string[];
  /** The event being edited; absent = a new one. */
  event?: CalEvent;
  /** For a new event: the day tapped. */
  day?: Date;
  onSaved(): void;
}

const pad = (n: number) => String(n).padStart(2, '0');
const timeValue = (d: Date) => `${pad(d.getHours())}:${pad(d.getMinutes())}`;
function withTime(day: Date, hhmm: string): Date {
  const [hh, mm] = hhmm.split(':').map(Number);
  return new Date(day.getFullYear(), day.getMonth(), day.getDate(), hh || 0, mm || 0);
}

/** The next half hour from now (on the tapped day, if it isn't today). */
function defaultStart(day: Date | undefined): Date {
  const now = new Date();
  if (day && dateKey(day) !== dateKey(now)) return withTime(day, '09:00');
  const d = new Date(now);
  d.setSeconds(0, 0);
  d.setMinutes(d.getMinutes() < 30 ? 30 : 60);
  return d;
}

async function searchPlaces(q: string, recent: string[]): Promise<Places> {
  const out: Places = {};
  const ql = q.toLowerCase();
  for (const p of recent) if (p.toLowerCase().includes(ql)) out[p] = { name: 'Used before', tag: p };
  try {
    const res = await fetch(`/api/weather/places?${new URLSearchParams({ q })}`);
    if (res.ok) for (const p of (await res.json()) as { label: string; country: string }[]) out[p.label] ??= { name: p.country, tag: p.label };
  } catch {
    // Offline: the places used before are still offered.
  }
  return out;
}

export function openEventEditor(opts: EditorOptions) {
  const ev = opts.event;
  const writable = opts.calendars.filter((c) => c.writable);
  if (!writable.length) return;
  const remembered = localStorage.getItem(LAST_CALENDAR);
  let calendarId =
    (ev && writable.find((c) => c.id === ev.calendar)?.id) ??
    writable.find((c) => c.id === remembered)?.id ??
    writable.find((c) => c.target)?.id ??
    writable[0].id;

  let allDay = ev ? ev.allDay : false;
  let start = ev ? eventStart(ev) : defaultStart(opts.day);
  let end = ev ? (ev.allDay ? addDays(eventEnd(ev), -1) : eventEnd(ev)) : new Date(start.getTime() + 60 * 60_000);
  let repeat = '';
  let location = ev?.location ?? '';

  const title = h('input', { type: 'text', class: 'cal-ed-title', placeholder: 'What is it?', value: ev?.title ?? '', maxlength: 300 }) as HTMLInputElement;
  const notes = h('textarea', { class: 'cal-ed-notes', placeholder: 'Notes (optional)', rows: 2 }) as HTMLTextAreaElement;
  notes.value = ev?.description ?? '';
  const error = h('div', { class: 'cal-ed-error', hidden: true });

  const calChips = h('div', { class: 'chips cal-ed-cals' });
  const paintCals = () =>
    calChips.replaceChildren(
      ...writable.map((c) =>
        h(
          'button',
          {
            class: `chip cal-ed-cal${c.id === calendarId ? ' active' : ''}`,
            style: `--c: ${c.color}`,
            onclick: () => ((calendarId = c.id), paintCals()),
          },
          h('span', { class: 'cal-dot' }),
          ` ${c.name}`,
        ),
      ),
    );

  const allDayToggle = h('input', { type: 'checkbox', class: 'toggle', checked: allDay }) as HTMLInputElement;
  const startDate = h('input', { type: 'date', class: 'cal-ed-input' }) as HTMLInputElement;
  const startTime = h('input', { type: 'time', class: 'cal-ed-input', step: 300 }) as HTMLInputElement;
  const endDate = h('input', { type: 'date', class: 'cal-ed-input' }) as HTMLInputElement;
  const endTime = h('input', { type: 'time', class: 'cal-ed-input', step: 300 }) as HTMLInputElement;
  const durations = h('div', { class: 'chips cal-ed-durations' });

  const paintTimes = () => {
    startDate.value = dateKey(start);
    endDate.value = dateKey(end);
    startTime.value = timeValue(start);
    endTime.value = timeValue(end);
    startTime.hidden = allDay;
    endTime.hidden = allDay;
    durations.hidden = allDay;
    const mins = Math.round((end.getTime() - start.getTime()) / 60_000);
    durations.replaceChildren(
      ...DURATIONS.map(([m, label]) =>
        h('button', { class: `chip${mins === m ? ' active' : ''}`, onclick: () => ((end = new Date(start.getTime() + m * 60_000)), paintTimes()) }, label),
      ),
    );
  };
  allDayToggle.addEventListener('change', () => {
    allDay = allDayToggle.checked;
    if (allDay) end = new Date(Math.max(start.getTime(), new Date(end.getFullYear(), end.getMonth(), end.getDate()).getTime()));
    paintTimes();
  });
  // Moving the start keeps the length, like every calendar app.
  const moveStart = (next: Date) => {
    const len = end.getTime() - start.getTime();
    start = next;
    end = new Date(start.getTime() + Math.max(0, len));
    paintTimes();
  };
  startDate.addEventListener('change', () => startDate.value && moveStart(withTime(parseDate(startDate.value), timeValue(start))));
  startTime.addEventListener('change', () => startTime.value && moveStart(withTime(start, startTime.value)));
  endDate.addEventListener('change', () => {
    if (!endDate.value) return;
    end = withTime(parseDate(endDate.value), timeValue(end));
    if (end < start) end = allDay ? new Date(start) : new Date(start.getTime() + 60 * 60_000);
    paintTimes();
  });
  endTime.addEventListener('change', () => {
    if (!endTime.value) return;
    end = withTime(end, endTime.value);
    // An end before the start on the same day means past midnight (a night out, a night shift).
    if (end <= start && dateKey(end) === dateKey(start)) end = addDays(end, 1);
    paintTimes();
  });

  const quickDays = h(
    'div',
    { class: 'chips' },
    ...[
      ['Today', 0],
      ['Tomorrow', 1],
    ].map(([label, n]) =>
      h('button', { class: 'chip', onclick: () => moveStart(withTime(addDays(new Date(), n as number), allDay ? '00:00' : timeValue(start))) }, label as string),
    ),
  );

  const repeatChips = h('div', { class: 'chips' });
  const paintRepeat = () =>
    repeatChips.replaceChildren(
      ...REPEATS.map(([v, label]) => h('button', { class: `chip${repeat === v ? ' active' : ''}`, onclick: () => ((repeat = v), paintRepeat()) }, label)),
    );

  const place = placePicker({
    placeholder: 'Where? (optional)',
    value: location,
    places: {},
    search: (q) => searchPlaces(q, opts.recentPlaces),
    freeText: true,
    emptyText: 'No match. Keep typing an address, or leave it as typed.',
    onPick: (v) => (location = v),
    onClear: () => (location = ''),
  });

  const fail = (err: unknown) => {
    error.textContent = err instanceof Error ? err.message : String(err);
    error.hidden = false;
    saveBtn.disabled = false;
  };

  const body = (scope: 'one' | 'series') => {
    const cal = writable.find((c) => c.id === calendarId)!;
    const times = allDay
      ? { allDay: true, start: dateKey(start), end: dateKey(addDays(end, 1)) }
      : { allDay: false, start: start.getTime(), end: end.getTime() };
    return {
      account: cal.account,
      calendar: cal.google,
      title: title.value.trim(),
      location: location.trim(),
      description: notes.value.trim(),
      tz: zone(),
      scope,
      ...times,
    };
  };

  const save = async (scope: 'one' | 'series') => {
    if (!title.value.trim()) {
      fail(new Error('Give the event a name.'));
      title.focus();
      return;
    }
    saveBtn.disabled = true;
    try {
      if (ev?.ref) await api('PATCH', '/api/calendar/events', { ...body(scope), ref: ev.ref });
      else await api('POST', '/api/calendar/events', { ...body(scope), repeat });
      localStorage.setItem(LAST_CALENDAR, calendarId);
      sheet.close();
      opts.onSaved();
    } catch (err) {
      fail(err);
    }
  };

  const remove = async (scope: 'one' | 'series') => {
    try {
      await api('DELETE', '/api/calendar/events', { ref: ev!.ref, scope });
      sheet.close();
      opts.onSaved();
    } catch (err) {
      fail(err);
    }
  };

  const recurring = Boolean(ev?.ref?.series);
  const actions = h('div', { class: 'menu-actions' });
  const saveBtn = h('button', { class: 'btn btn-primary', onclick: () => (recurring ? askScope('Save', save) : save('one')) }, ev ? 'Save' : 'Add event') as HTMLButtonElement;
  const defaultActions = () => {
    actions.replaceChildren(
      ev ? h('button', { class: 'btn btn-danger', onclick: () => (recurring ? askScope('Delete', remove) : confirmDelete()) }, icon('trash-2'), ' Delete') : '',
      h('span', { class: 'spacer' }),
      h('button', { class: 'btn', onclick: () => sheet.close() }, 'Cancel'),
      saveBtn,
    );
  };
  const confirmDelete = () =>
    actions.replaceChildren(
      h('span', { class: 'cal-ed-ask' }, `Delete “${ev!.title}”?`),
      h('span', { class: 'spacer' }),
      h('button', { class: 'btn', onclick: defaultActions }, 'Keep'),
      h('button', { class: 'btn btn-danger', onclick: () => remove('one') }, 'Delete'),
    );
  /** A repeating event: this one, or every one (a whole-series edit changes the words, not the times). */
  const askScope = (verb: string, run: (scope: 'one' | 'series') => void) =>
    actions.replaceChildren(
      h('span', { class: 'cal-ed-ask' }, verb === 'Save' ? 'Change which events?' : 'Delete which events?'),
      h('span', { class: 'spacer' }),
      h('button', { class: 'btn', onclick: defaultActions }, 'Back'),
      h('button', { class: 'btn', onclick: () => run('one') }, 'Only this one'),
      h('button', { class: verb === 'Delete' ? 'btn btn-danger' : 'btn btn-primary', onclick: () => run('series') }, verb === 'Save' ? 'All (name, place, notes)' : 'All of them'),
    );

  const sheet = openSheet(ev ? 'Edit event' : 'New event', [
    h(
      'div',
      { class: 'cal-editor' },
      title,
      writable.length > 1 && h('div', { class: 'cal-ed-label' }, 'Calendar'),
      writable.length > 1 && calChips,
      h('label', { class: 'field' }, h('span', {}, 'All day'), allDayToggle),
      h('div', { class: 'cal-ed-label' }, 'Starts'),
      h('div', { class: 'cal-ed-row' }, startDate, startTime, quickDays),
      h('div', { class: 'cal-ed-label' }, 'Ends'),
      h('div', { class: 'cal-ed-row' }, endDate, endTime),
      durations,
      !ev && h('div', { class: 'cal-ed-label' }, 'Repeat'),
      !ev && repeatChips,
      h('div', { class: 'cal-ed-label' }, 'Place'),
      place,
      notes,
      error,
      actions,
    ),
  ]);
  paintCals();
  paintTimes();
  paintRepeat();
  defaultActions();
  if (!ev) title.focus();
}
