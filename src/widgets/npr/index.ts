// NPR: one tap for the latest hourly newscast (NPR News Now) or a live public radio
// station. Audio plays on this display through the browser; see store.ts.
import { h } from '../../core/dom';
import { icon, type IconName } from '../../core/icons';
import { placePicker, type Places } from '../../core/place-picker';
import { openSheet } from '../../core/sheet';
import { defineWidget } from '../../core/types';
import './npr.css';
import {
  cachedNewscast,
  clock,
  isActive,
  latestNewscast,
  newscastLabel,
  playNewscast,
  playStation,
  searchStations,
  seek,
  setVolume,
  state,
  stop,
  subscribe,
  toggle,
  type FoundStation,
  type Station,
} from './store';

interface NprConfig {
  [key: string]: unknown;
}

interface Saved {
  stations: Station[];
}

// The national stream has a fixed address; local stations are looked up by call sign on
// first play (Radio Browser), so a station moving its stream doesn't break the default.
export const DEFAULT_STATIONS: Station[] = [
  { id: 'kxjz', name: 'CapRadio News 90.9', where: 'Sacramento', url: '', find: 'KXJZ' },
  { id: 'npr-live', name: 'NPR 24-hour stream', where: 'National', url: 'https://npr-ice.streamguys1.com/live.mp3' },
];

const NEWSCAST_REFRESH_MS = 5 * 60 * 1000;

export default defineWidget<NprConfig>({
  type: 'npr',
  name: 'NPR',
  description: 'Hourly NPR newscast and live public radio',
  icon: '📻',
  sizes: ['small', 'medium', 'tall', 'large', 'xlarge', 'full'],
  defaultSize: 'medium',
  supportsBar: true,
  defaultConfig: {},
  settings: [],

  mount(el, { placement, sharedStorage }) {
    const root = h('div', { class: `npr size-${placement}` });
    el.append(root);
    let stations: Station[] = DEFAULT_STATIONS;
    let editing = false;
    let alive = true;

    const load = async () => {
      const saved = await sharedStorage.load<Saved>({ stations: DEFAULT_STATIONS });
      stations = Array.isArray(saved.stations) ? saved.stations : DEFAULT_STATIONS;
      paint();
    };
    const save = (next: Station[]) => {
      stations = next;
      paint();
      void sharedStorage.save({ stations: next });
    };

    const refreshNewscast = () =>
      latestNewscast()
        .then(() => alive && paint())
        .catch(() => {});

    const play = async (s: Station) => {
      const found = await playStation(s);
      // Remember the stream a search found, so later plays start straight away.
      if (found) save(stations.map((x) => (x.id === s.id ? { ...x, url: found } : x)));
    };

    // ---- pieces ----

    const newsButton = (big: boolean) => {
      const active = isActive('newscast', 'newscast');
      const n = cachedNewscast();
      return h(
        'button',
        {
          class: `npr-choice npr-news${active ? ' on' : ''}${big ? ' big' : ''}`,
          onclick: () => (active ? toggle() : void playNewscast()),
        },
        h('span', { class: 'npr-choice-icon' }, icon(active && state.status !== 'paused' ? 'pause' : 'newspaper')),
        h(
          'span',
          { class: 'npr-choice-text' },
          h('span', { class: 'npr-choice-title' }, 'Hourly news'),
          h('span', { class: 'npr-choice-sub' }, n ? newscastLabel(n) : 'NPR News Now'),
        ),
      );
    };

    const stationButton = (s: Station) => {
      const active = isActive('station', s.id);
      const btn = h(
        'button',
        {
          class: `npr-choice npr-station${active ? ' on' : ''}`,
          onclick: () => {
            if (editing) return;
            if (active) toggle();
            else void play(s);
          },
        },
        h('span', { class: 'npr-choice-icon' }, icon(active && state.status !== 'paused' ? 'pause' : 'radio')),
        h(
          'span',
          { class: 'npr-choice-text' },
          h('span', { class: 'npr-choice-title' }, s.name),
          h('span', { class: 'npr-choice-sub' }, active && state.status === 'playing' ? 'Live now' : s.where || 'Live radio'),
        ),
      );
      if (!editing) return btn;
      return h(
        'div',
        { class: 'npr-edit-row' },
        btn,
        h(
          'button',
          {
            class: 'btn npr-icon-btn',
            'aria-label': `Move ${s.name} up`,
            disabled: stations[0] === s,
            onclick: () => {
              const i = stations.indexOf(s);
              const next = stations.slice();
              [next[i - 1], next[i]] = [next[i], next[i - 1]];
              save(next);
            },
          },
          icon('chevron-left', 'npr-up'),
        ),
        h(
          'button',
          {
            class: 'btn btn-danger npr-icon-btn',
            'aria-label': `Remove ${s.name}`,
            onclick: () => save(stations.filter((x) => x !== s)),
          },
          icon('trash-2'),
        ),
      );
    };

    const nowPlaying = (compact: boolean) => {
      const now = state.now;
      if (!now) return null;
      const statusText =
        state.status === 'error'
          ? state.error
          : state.status === 'loading'
            ? 'Connecting…'
            : state.status === 'paused'
              ? 'Paused'
              : now.sub;
      const playing = state.status === 'playing' || state.status === 'loading';
      const controls: Node[] = [];
      if (now.kind === 'newscast' && !compact) controls.push(ctrl('rotate-ccw', 'Back 15 seconds', () => seek(-15)));
      controls.push(
        ctrl(playing ? 'pause' : 'play', playing ? 'Pause' : 'Play', toggle, 'primary'),
        ctrl('square', 'Stop', stop),
      );
      return h(
        'div',
        { class: `npr-now${state.status === 'error' ? ' error' : ''}` },
        h(
          'div',
          { class: 'npr-now-info' },
          h('div', { class: 'npr-now-title' }, playing && state.status === 'playing' ? h('span', { class: 'npr-live-dot' }) : null, now.title),
          h('div', { class: 'npr-now-sub' }, statusText),
          now.kind === 'newscast' && !compact
            ? h('div', { class: 'npr-progress' }, h('span', { class: 'npr-track' }, h('i')), h('span', { class: 'npr-time' }))
            : null,
        ),
        h('div', { class: 'npr-controls' }, ...controls),
      );
    };

    const volume = () =>
      h(
        'div',
        { class: 'npr-volume' },
        ctrl('volume-1', 'Quieter', () => setVolume(state.volume - 0.1)),
        h('span', { class: 'npr-volume-num' }, `${Math.round(state.volume * 100)}%`),
        ctrl('volume-2', 'Louder', () => setVolume(state.volume + 0.1)),
      );

    const addButton = () =>
      h(
        'button',
        { class: 'btn npr-add', onclick: () => openAddSheet(stations, (s) => save([...stations, s])) },
        icon('plus'),
        'Add station',
      );

    const editButton = () =>
      h(
        'button',
        {
          class: `btn ${editing ? 'btn-primary' : 'btn-ghost'} npr-icon-btn`,
          'aria-label': editing ? 'Done editing stations' : 'Edit stations',
          onclick: () => {
            editing = !editing;
            paint();
          },
        },
        icon(editing ? 'check' : 'pencil'),
      );

    // ---- layouts ----

    function paint() {
      if (!alive) return;
      if (placement === 'bar') return root.replaceChildren(renderBar());
      const first = stations[0];
      if (placement === 'small' || placement === 'medium') {
        const now = state.now ? nowPlaying(true) : null;
        const choices = h(
          'div',
          { class: 'npr-choices' },
          newsButton(false),
          first ? stationButton(first) : addButton(),
        );
        // A small tile swaps the two buttons for the player while something plays.
        if (placement === 'small') root.replaceChildren(now ?? choices);
        else root.replaceChildren(...(now ? [now, choices] : [choices]));
        updateTime();
        return;
      }
      root.replaceChildren(
        h(
          'div',
          { class: 'npr-head' },
          h('span', { class: 'npr-brand' }, icon('radio'), 'NPR'),
          h('span', { class: 'npr-head-tools' }, volume(), editButton()),
        ),
        nowPlaying(false) ?? '',
        // The player already shows the newscast while it plays.
        state.now?.kind === 'newscast' ? '' : newsButton(true),
        h('div', { class: 'npr-label' }, 'Live radio'),
        h(
          'div',
          { class: `npr-stations${editing ? ' editing' : ''}` },
          ...stations.map(stationButton),
          editing || !stations.length ? addButton() : null,
        ),
      );
      updateTime();
    }

    function renderBar(): Node {
      const now = state.now;
      if (!now)
        return h(
          'button',
          { class: 'npr-bar', onclick: () => void playNewscast() },
          icon('radio'),
          h('span', {}, 'NPR news'),
        );
      const playing = state.status === 'playing' || state.status === 'loading';
      return h(
        'div',
        { class: 'npr-bar' },
        icon('radio'),
        h('span', { class: 'npr-bar-title' }, now.kind === 'newscast' ? 'NPR News' : now.title),
        ctrl(playing ? 'pause' : 'play', playing ? 'Pause' : 'Play', toggle),
        ctrl('square', 'Stop', stop),
      );
    }

    function updateTime() {
      const bar = root.querySelector<HTMLElement>('.npr-progress i');
      const time = root.querySelector<HTMLElement>('.npr-time');
      if (!bar || !time) return;
      const pct = state.duration ? (state.position / state.duration) * 100 : 0;
      bar.style.width = `${Math.min(100, pct)}%`;
      time.textContent = state.duration ? `${clock(state.position)} / ${clock(state.duration)}` : clock(state.position);
    }

    const unsub = subscribe((change) => (change === 'time' ? updateTime() : paint()));
    const timer = window.setInterval(refreshNewscast, NEWSCAST_REFRESH_MS);
    paint();
    void load();
    void refreshNewscast();

    return {
      destroy() {
        alive = false;
        unsub();
        clearInterval(timer);
      },
    };
  },
});

function ctrl(name: IconName, label: string, onclick: () => void, kind: 'primary' | '' = ''): HTMLElement {
  return h(
    'button',
    {
      class: `btn npr-icon-btn${kind ? ` btn-${kind}` : ''}`,
      'aria-label': label,
      onclick: (e: Event) => {
        e.stopPropagation();
        onclick();
      },
    },
    icon(name),
  );
}

/** Search Radio Browser by station name, call sign or city, with suggestions while typing. */
function openAddSheet(current: Station[], onAdd: (s: Station) => void) {
  let found = new Map<string, FoundStation>();
  const note = h('p', { class: 'npr-sheet-note' }, 'Type a station name, call sign (KQED) or city. Tap a station or press Enter to add the top one.');
  const toPlaces = (list: FoundStation[]): Places => {
    found = new Map(list.map((s) => [s.id, s]));
    const out: Places = {};
    for (const s of list) {
      if (current.some((c) => c.url === s.url)) continue;
      out[s.id] = { name: [s.name, s.where].filter(Boolean).join(' · '), tag: s.codec ? `${s.codec}${s.bitrate ? ` ${s.bitrate}k` : ''}` : 'Live' };
    }
    return out;
  };
  const picker = placePicker({
    placeholder: 'Station, call sign or city',
    places: () => searchStations('').then(toPlaces).catch(() => ({})),
    search: (q) => searchStations(q).then(toPlaces).catch((err: Error) => {
      note.textContent = err.message;
      return {};
    }),
    emptyText: 'No stations found',
    onPick: (id) => {
      const s = found.get(id);
      if (!s) return;
      onAdd({ id: s.id, name: s.name, url: s.url, where: s.where });
      sheet.close();
    },
  });
  const sheet = openSheet('Add a radio station', [picker, note]);
  sheet.body.querySelector<HTMLInputElement>('input')?.focus();
}

