// Trash day sheets: setup (pickup day, bins, reminder times) and a holiday change
// for one pickup (a day later, earlier, or none that week).
import { h } from '../../core/dom';
import { icon } from '../../core/icons';
import { openSheet } from '../../core/sheet';
import { formatAlarmTime } from '../../core/timers';
import {
  addDays,
  BIN_HEX,
  COLORS,
  DAY_NAMES,
  DAY_SHORT,
  fromKey,
  shortDate,
  toKey,
  trash,
  type Bin,
  type BinColor,
  type Pickup,
  type TimeSetting,
  type TrashConfig,
} from './store';

const fail = (err: unknown) => console.error(err);

/** A wheelie bin drawn in the bin's color. */
export function binIcon(color: BinColor, cls = 'trash-bin'): SVGSVGElement {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 28');
  svg.setAttribute('class', cls);
  svg.setAttribute('aria-hidden', 'true');
  const c = BIN_HEX[color];
  svg.innerHTML =
    `<path d="M3.6 6.5h16.8l-1.7 17.4a1.8 1.8 0 0 1-1.8 1.6H7.1a1.8 1.8 0 0 1-1.8-1.6z" fill="${c}" stroke="rgba(0,0,0,.28)" stroke-width=".8"/>` +
    `<rect x="2" y="3.2" width="20" height="3.6" rx="1.3" fill="${c}" stroke="rgba(0,0,0,.35)" stroke-width=".8"/>` +
    `<path d="M9 11v10M12 11v10M15 11v10" stroke="rgba(0,0,0,.22)" stroke-width="1.1" stroke-linecap="round"/>` +
    `<circle cx="7.4" cy="26" r="1.7" fill="#222"/><circle cx="16.6" cy="26" r="1.7" fill="#222"/>`;
  return svg;
}

// ---- Holiday change -------------------------------------------------------

export function openChangeSheet(p: Pickup) {
  const choices: [string, string | null | undefined][] = [
    [`Usual day · ${shortDate(p.regular)}`, undefined],
    [`A day later · ${shortDate(addDays(p.regular, 1))}`, addDays(p.regular, 1)],
    [`Two days later · ${shortDate(addDays(p.regular, 2))}`, addDays(p.regular, 2)],
    [`A day earlier · ${shortDate(addDays(p.regular, -1))}`, addDays(p.regular, -1)],
    ['No pickup this week', null],
  ];
  const current = p.skipped ? null : p.moved ? p.date : undefined;
  const sheet = openSheet(`Pickup for ${shortDate(p.regular)}`, [
    h('p', { class: 'trash-hint' }, 'Holidays often push pickup back a day. This only changes this one week.'),
    h(
      'div',
      { class: 'trash-choices' },
      ...choices.map(([label, to]) =>
        h(
          'button',
          {
            class: `chip${to === current ? ' active' : ''}`,
            onclick: () =>
              void trash
                .change(p.regular, to === p.regular ? undefined : to)
                .then(() => sheet.close())
                .catch(fail),
          },
          label,
        ),
      ),
    ),
  ]);
}

// ---- Setup -----------------------------------------------------------------

const PRESETS: Omit<Bin, 'id' | 'anchor'>[] = [
  { name: 'Trash', color: 'gray', every: 1 },
  { name: 'Recycling', color: 'blue', every: 2 },
  { name: 'Green waste', color: 'green', every: 1 },
  { name: 'Compost', color: 'brown', every: 1 },
  { name: 'Glass', color: 'yellow', every: 4 },
];

function timeOptions(fromHour: number, toHour: number): [number, number][] {
  const out: [number, number][] = [];
  for (let hr = fromHour; hr <= toHour; hr++) for (const m of [0, 30]) out.push([hr, m]);
  return out;
}

/** The next few regular pickup dates for a pickup weekday, from today. */
function nextRegular(day: number, now: number, count: number): string[] {
  const t = new Date(now);
  const first = new Date(t.getFullYear(), t.getMonth(), t.getDate() + ((day - t.getDay() + 7) % 7));
  return Array.from({ length: count }, (_, i) => toKey(new Date(first.getFullYear(), first.getMonth(), first.getDate() + i * 7)));
}

/** Rebase an anchor to the first matching date on or after today, so the choice chips can show it. */
function anchorChoice(b: Bin, dates: string[]): string | null {
  if (!b.anchor) return null;
  const weeks = (k: string) => Math.round((fromKey(k).getTime() - fromKey(b.anchor!).getTime()) / (7 * 86400000));
  return dates.find((k) => ((weeks(k) % b.every) + b.every) % b.every === 0) ?? null;
}

export function openSetupSheet() {
  const s = trash.state;
  if (!s) return;
  const draft: TrashConfig = structuredClone(s.config);
  const body = h('div', { class: 'trash-setup' });
  const error = h('p', { class: 'trash-error', hidden: true });
  const save = h('button', { class: 'btn btn-primary trash-save' }, icon('check'), ' Save');
  const sheet = openSheet('Trash day', [body, error, save]);

  save.addEventListener('click', () => {
    save.disabled = true;
    const { changes: _skip, ...patch } = draft;
    trash
      .saveConfig(patch)
      .then(() => sheet.close())
      .catch((err: Error) => {
        error.textContent = err.message;
        error.hidden = false;
        save.disabled = false;
      });
  });

  const section = (title: string, ...kids: Node[]) => h('div', { class: 'trash-section' }, h('h3', {}, title), ...kids);

  function render() {
    const now = trash.state?.now ?? Date.now();
    const dates = draft.pickupDay === null ? [] : nextRegular(draft.pickupDay, now, 4);
    // Bins that alternate need to know which week is theirs (on the current pickup weekday); default to the first date.
    for (const b of draft.bins) if (b.every > 1 && dates.length) b.anchor = anchorChoice(b, dates) ?? dates[0];

    const dayChips = h(
      'div',
      { class: 'chips' },
      ...DAY_SHORT.map((d, i) =>
        h('button', { class: `chip${draft.pickupDay === i ? ' active' : ''}`, onclick: () => ((draft.pickupDay = i), render()) }, d),
      ),
    );

    const binRows = draft.bins.map((b, idx) => {
      const name = h('input', { type: 'text', class: 'trash-name', value: b.name, maxLength: 30, 'aria-label': 'Bin name' }) as HTMLInputElement;
      name.addEventListener('input', () => (b.name = name.value));
      const every = h(
        'div',
        { class: 'chips' },
        ...[1, 2, 3, 4].map((n) =>
          h(
            'button',
            { class: `chip${b.every === n ? ' active' : ''}`, onclick: () => ((b.every = n), (b.anchor = n === 1 ? null : b.anchor), render()) },
            n === 1 ? 'Every week' : `Every ${n} weeks`,
          ),
        ),
      );
      const which =
        b.every > 1 && dates.length
          ? h(
              'div',
              { class: 'trash-which' },
              h('span', { class: 'trash-label' }, 'Next one goes out'),
              h(
                'div',
                { class: 'chips' },
                ...dates.slice(0, b.every).map((k) =>
                  h('button', { class: `chip${anchorChoice(b, dates) === k ? ' active' : ''}`, onclick: () => ((b.anchor = k), render()) }, shortDate(k)),
                ),
              ),
            )
          : null;
      return h(
        'div',
        { class: 'trash-binrow' },
        h(
          'div',
          { class: 'trash-binhead' },
          binIcon(b.color, 'trash-bin trash-bin-lg'),
          name,
          draft.bins.length > 1 &&
            h('button', { class: 'btn btn-ghost', 'aria-label': `Remove ${b.name}`, onclick: () => (draft.bins.splice(idx, 1), render()) }, icon('trash-2')),
        ),
        h(
          'div',
          { class: 'trash-colors' },
          ...COLORS.map((c) =>
            h(
              'button',
              { class: `trash-color${b.color === c ? ' active' : ''}`, style: `--c:${BIN_HEX[c]}`, 'aria-label': c, onclick: () => ((b.color = c), render()) },
            ),
          ),
        ),
        every,
        which,
      );
    });

    const used = new Set(draft.bins.map((b) => b.name.toLowerCase()));
    const add =
      draft.bins.length < 8
        ? h(
            'div',
            { class: 'chips' },
            ...PRESETS.filter((p) => !used.has(p.name.toLowerCase())).map((p) =>
              h(
                'button',
                {
                  class: 'chip',
                  onclick: () => {
                    draft.bins.push({ ...p, id: `${p.name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${Date.now().toString(36)}`, anchor: null });
                    render();
                  },
                },
                icon('plus'),
                ` ${p.name}`,
              ),
            ),
          )
        : null;

    const timeRow = (label: string, t: TimeSetting, range: [number, number][]) => {
      const toggle = h('input', { type: 'checkbox', class: 'toggle', checked: t.on }) as HTMLInputElement;
      toggle.addEventListener('change', () => ((t.on = toggle.checked), render()));
      if (!range.some(([hr, m]) => hr === t.hour && m === t.minute)) range = [...range, [t.hour, t.minute] as [number, number]].sort((a, b) => a[0] * 60 + a[1] - (b[0] * 60 + b[1]));
      const select = h(
        'select',
        { disabled: !t.on, 'aria-label': `${label} time` },
        ...range.map(([hr, m]) => h('option', { value: `${hr}:${m}`, selected: hr === t.hour && m === t.minute }, formatAlarmTime(hr, m))),
      ) as HTMLSelectElement;
      select.addEventListener('change', () => {
        const [hr, m] = select.value.split(':').map(Number);
        t.hour = hr;
        t.minute = m;
      });
      return h('label', { class: 'field trash-time' }, h('span', {}, label), h('span', { class: 'trash-time-ctl' }, select, toggle));
    };

    body.replaceChildren(
      section('Pickup day', dayChips),
      section('Bins', ...binRows, add ?? h('span', {})),
      section(
        'Reminders',
        timeRow('The evening before', draft.evening, timeOptions(16, 23)),
        timeRow('The morning of', draft.morning, timeOptions(5, 10)),
        timeRow('Bring them back in', draft.bringIn, timeOptions(12, 21)),
        h('p', { class: 'trash-hint' }, 'Tap Done on the reminder (or Bins are out on the tile) and it stops.'),
      ),
    );
    save.disabled = draft.pickupDay === null;
  }
  render();
}

export const dayName = (k: string) => DAY_NAMES[fromKey(k).getDay()];
