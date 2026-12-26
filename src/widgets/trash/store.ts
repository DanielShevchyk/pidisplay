// Client side of server/trash.js: one shared copy of the trash day schedule,
// kept current from the `trash` SSE event plus a slow poll.
import { call, onServerEvent } from '../../core/api';

export type BinColor = 'black' | 'gray' | 'blue' | 'green' | 'yellow' | 'brown' | 'red';

export interface Bin {
  id: string;
  name: string;
  color: BinColor;
  /** Goes out every N weeks. */
  every: number;
  /** A regular pickup date this bin goes out on (for every > 1). */
  anchor: string | null;
}

export interface TimeSetting {
  on: boolean;
  hour: number;
  minute: number;
}

export interface TrashConfig {
  pickupDay: number | null;
  bins: Bin[];
  evening: TimeSetting;
  morning: TimeSetting;
  bringIn: TimeSetting;
  changes: Record<string, string | null>;
}

export interface Pickup {
  regular: string;
  date: string;
  bins: string[];
  moved: boolean;
  skipped: boolean;
  outAt: number | null;
  inAt: number | null;
}

export interface TrashState {
  now: number;
  config: TrashConfig;
  upcoming: Pickup[];
}

export const BIN_HEX: Record<BinColor, string> = {
  black: '#2c2c30',
  gray: '#8d939e',
  blue: '#3a82e4',
  green: '#34a853',
  yellow: '#f2c230',
  brown: '#8f5f34',
  red: '#d9473d',
};
export const COLORS = Object.keys(BIN_HEX) as BinColor[];

class TrashStore {
  state: TrashState | null = null;
  private listeners = new Set<() => void>();
  private started = false;

  private start() {
    if (this.started) return;
    this.started = true;
    onServerEvent<TrashState>('trash', (s) => this.apply(s));
    const refresh = () =>
      void call<TrashState>('GET', '/api/trash')
        .then((s) => this.apply(s))
        .catch((err) => console.error('Loading trash day failed', err));
    refresh();
    setInterval(refresh, 5 * 60000);
  }

  private apply(s: TrashState) {
    this.state = s;
    this.listeners.forEach((fn) => fn());
  }

  subscribe(fn: () => void): () => void {
    this.start();
    this.listeners.add(fn);
    if (this.state) fn();
    return () => this.listeners.delete(fn);
  }

  /** The pickup to show first: the next one with bins that isn't skipped. */
  next(): Pickup | null {
    return this.state?.upcoming.find((p) => !p.skipped && p.bins.length) ?? null;
  }

  bin(id: string): Bin | undefined {
    return this.state?.config.bins.find((b) => b.id === id);
  }

  private async act(method: string, url: string, body?: unknown) {
    this.apply(await call<TrashState>(method, url, body));
  }

  saveConfig(patch: Partial<TrashConfig>) {
    return this.act('PUT', '/api/trash/config', patch);
  }
  setOut(date: string, out: boolean) {
    return this.act(out ? 'POST' : 'DELETE', `/api/trash/pickups/${date}/out`);
  }
  setIn(date: string, back: boolean) {
    return this.act(back ? 'POST' : 'DELETE', `/api/trash/pickups/${date}/in`);
  }
  /** to: a new date, null for no pickup, or undefined to undo the change. */
  change(regular: string, to: string | null | undefined) {
    return to === undefined
      ? this.act('DELETE', `/api/trash/pickups/${regular}/change`)
      : this.act('PUT', `/api/trash/pickups/${regular}/change`, { to });
  }
}

export const trash = new TrashStore();

// ---- Dates -------------------------------------------------------------------

export const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
export const DAY_SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

export function fromKey(k: string): Date {
  const [y, m, d] = k.split('-').map(Number);
  return new Date(y, m - 1, d);
}
export function toKey(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
export function addDays(k: string, n: number): string {
  const d = fromKey(k);
  d.setDate(d.getDate() + n);
  return toKey(d);
}
/** Whole days from today (on the Pi's clock) to the date key. */
export function daysAway(k: string, now: number): number {
  const t = new Date(now);
  return Math.round((fromKey(k).getTime() - new Date(t.getFullYear(), t.getMonth(), t.getDate()).getTime()) / 86400000);
}
/** "Today", "Tomorrow", "Tuesday" (this week) or "Tue, Jan 5". */
export function whenLabel(k: string, now: number): string {
  const n = daysAway(k, now);
  const d = fromKey(k);
  if (n === 0) return 'Today';
  if (n === 1) return 'Tomorrow';
  if (n > 1 && n < 7) return DAY_NAMES[d.getDay()];
  return d.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' });
}
export const shortDate = (k: string) => fromKey(k).toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' });
