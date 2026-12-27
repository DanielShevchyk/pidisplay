// One audio player shared by every NPR tile and the top bar, kept at module level so
// playback carries on when tiles remount (page swipes, resizes, settings changes).
import { call } from '../../core/api';

/** Mirrors GET /api/npr/newscast (server/npr.js). */
export interface Newscast {
  title: string;
  url: string;
  published: number | null;
  duration: number | null;
  stale?: boolean;
}

/** A saved station. `find` is a search used to look the stream up when `url` is blank. */
export interface Station {
  id: string;
  name: string;
  url: string;
  where?: string;
  find?: string;
}

/** Mirrors GET /api/npr/stations (server/npr.js). */
export interface FoundStation extends Station {
  favicon: string;
  codec: string;
  bitrate: number;
}

export type Status = 'idle' | 'loading' | 'playing' | 'paused' | 'error';

export interface Playing {
  kind: 'newscast' | 'station';
  /** 'newscast' or the station id. */
  id: string;
  title: string;
  sub: string;
}

export interface PlayerState {
  now: Playing | null;
  status: Status;
  error: string;
  position: number;
  duration: number;
  volume: number;
}

/** 'state' = something to re-render for; 'time' = only the progress moved. */
type Listener = (change: 'state' | 'time') => void;

const VOLUME_KEY = 'npr-volume';
const listeners = new Set<Listener>();
let audio: HTMLAudioElement | null = null;
let retried = false;

export const state: PlayerState = {
  now: null,
  status: 'idle',
  error: '',
  position: 0,
  duration: 0,
  volume: Math.min(1, Math.max(0.05, Number(localStorage.getItem(VOLUME_KEY) ?? 0.8) || 0.8)),
};

export function subscribe(fn: Listener): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function emit(change: 'state' | 'time' = 'state') {
  for (const fn of listeners) fn(change);
}

function set(patch: Partial<PlayerState>) {
  Object.assign(state, patch);
  emit();
}

function element(): HTMLAudioElement {
  if (audio) return audio;
  const a = new Audio();
  a.preload = 'none';
  a.volume = state.volume;
  a.addEventListener('playing', () => {
    retried = false;
    set({ status: 'playing', error: '' });
  });
  a.addEventListener('waiting', () => state.status === 'playing' && set({ status: 'loading' }));
  a.addEventListener('pause', () => {
    if (state.status === 'playing' || state.status === 'loading') set({ status: a.ended ? 'idle' : 'paused' });
  });
  a.addEventListener('ended', () => set({ status: 'idle', now: null, position: 0, duration: 0 }));
  a.addEventListener('timeupdate', () => {
    state.position = a.currentTime || 0;
    state.duration = Number.isFinite(a.duration) ? a.duration : 0;
    emit('time');
  });
  a.addEventListener('error', () => {
    if (!state.now || !a.getAttribute('src')) return;
    // Live streams drop now and then; reconnect once before giving up.
    if (state.now.kind === 'station' && !retried) {
      retried = true;
      a.load();
      void a.play().catch(() => {});
      return;
    }
    set({ status: 'error', error: state.now.kind === 'station' ? "This station's stream didn't play" : "The newscast didn't play" });
  });
  return (audio = a);
}

function start(now: Playing, url: string) {
  const a = element();
  retried = false;
  a.src = url;
  set({ now, status: 'loading', error: '', position: 0, duration: 0 });
  a.play().catch((err: Error) => {
    if (err.name === 'AbortError') return; // replaced by a newer play
    set({ status: 'error', error: `Couldn't start playing (${err.message})` });
  });
}

let newscastCache: { at: number; value: Newscast } | null = null;

/** Latest hourly newscast; refreshed at most once a minute. */
export async function latestNewscast(force = false): Promise<Newscast> {
  if (!force && newscastCache && Date.now() - newscastCache.at < 60_000) return newscastCache.value;
  const value = await call<Newscast>('GET', '/api/npr/newscast');
  newscastCache = { at: Date.now(), value };
  return value;
}

export function cachedNewscast(): Newscast | null {
  return newscastCache?.value ?? null;
}

export async function playNewscast(): Promise<void> {
  set({ now: { kind: 'newscast', id: 'newscast', title: 'NPR News Now', sub: 'Getting the latest newscast…' }, status: 'loading', error: '' });
  try {
    const n = await latestNewscast(true);
    start({ kind: 'newscast', id: 'newscast', title: 'NPR News Now', sub: newscastLabel(n) }, n.url);
  } catch (err) {
    set({ status: 'error', error: (err as Error).message });
  }
}

/** Plays a station; returns the stream it found when the station had none saved yet. */
export async function playStation(s: Station): Promise<string | null> {
  const now: Playing = { kind: 'station', id: s.id, title: s.name, sub: s.where ? `Live · ${s.where}` : 'Live' };
  let url = s.url;
  let found: string | null = null;
  if (!url) {
    set({ now, status: 'loading', error: '' });
    try {
      const hits = await searchStations(s.find || s.name);
      url = found = hits[0]?.url ?? '';
    } catch (err) {
      set({ status: 'error', error: (err as Error).message });
      return null;
    }
    if (!url) {
      set({ status: 'error', error: `Couldn't find a stream for ${s.name}` });
      return null;
    }
  }
  start(now, url);
  return found;
}

export function searchStations(q: string): Promise<FoundStation[]> {
  return call<FoundStation[]>('GET', `/api/npr/stations?q=${encodeURIComponent(q)}`);
}

/** Pause, or play again. A live stream resumes at "now", not where it was paused. */
export function toggle(): void {
  const a = audio;
  if (!a || !state.now) return;
  if (state.status === 'playing' || state.status === 'loading') {
    a.pause();
    return;
  }
  if (state.now.kind === 'station') a.load();
  set({ status: 'loading', error: '' });
  void a.play().catch((err: Error) => err.name !== 'AbortError' && set({ status: 'error', error: err.message }));
}

export function stop(): void {
  if (audio) {
    audio.pause();
    audio.removeAttribute('src');
    audio.load();
  }
  set({ now: null, status: 'idle', error: '', position: 0, duration: 0 });
}

export function seek(seconds: number): void {
  if (!audio || state.now?.kind !== 'newscast') return;
  audio.currentTime = Math.max(0, Math.min(state.duration || Infinity, audio.currentTime + seconds));
}

export function setVolume(v: number): void {
  const volume = Math.round(Math.min(1, Math.max(0.05, v)) * 100) / 100;
  if (audio) audio.volume = volume;
  localStorage.setItem(VOLUME_KEY, String(volume));
  set({ volume });
}

export function isActive(kind: Playing['kind'], id: string): boolean {
  return state.now?.kind === kind && state.now.id === id && state.status !== 'error';
}

/** "2 PM newscast · 5 min" in the display's time zone. */
export function newscastLabel(n: Newscast): string {
  const parts: string[] = [];
  if (n.published) {
    const d = new Date(n.published);
    // Newscasts are published a few minutes before the hour they're for.
    const hour = new Date(d.getTime() + 15 * 60 * 1000);
    hour.setMinutes(0, 0, 0);
    parts.push(`${hour.toLocaleTimeString([], { hour: 'numeric' })} newscast`);
  } else parts.push('Latest newscast');
  if (n.duration) parts.push(`${Math.round(n.duration / 60)} min`);
  return parts.join(' · ');
}

export function clock(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}
