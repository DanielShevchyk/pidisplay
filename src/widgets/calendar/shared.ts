// Types and helpers shared by the calendar tile, the event editor, the shift painter and the accounts sheet.
import { h } from '../../core/dom';
import { openSheet } from '../../core/sheet';

/** Mirrors GET /api/calendar (server/calendar.js + server/google-calendar.js). */
export interface CalendarInfo {
  id: string;
  name: string;
  color: string;
  updated: number | null;
  error: string | null;
  /** Google calendars only. */
  writable?: boolean;
  account?: string;
  person?: string;
  /** Google's own calendar id. */
  google?: string;
  /** The account's default calendar for new events. */
  target?: boolean;
}

export interface EventRef {
  account: string;
  calendar: string;
  event: string;
  series: string | null;
}

export interface CalEvent {
  id: string;
  calendar: string;
  title: string;
  location: string;
  description: string;
  allDay: boolean;
  /** 'YYYY-MM-DD' for all-day events (end exclusive), else epoch ms. */
  start: string | number;
  end: string | number;
  /** Google events on a calendar this account can write to. */
  editable?: boolean;
  ref?: EventRef;
  /** Shift type id when the shift painter made it. */
  shift?: string | null;
}

export interface Payload {
  configured: boolean;
  calendars: CalendarInfo[];
  events: CalEvent[];
  google?: { configured: boolean; accounts: number };
}

export interface ShiftType {
  id: string;
  label: string;
  short: string;
  start: string;
  end: string;
  color: string;
  allDay: boolean;
  location: string;
}

export interface ShiftProfile {
  account: string;
  name: string;
  color: string;
  enabled: boolean;
  calendar: string | null;
  calendars: { id: string; summary: string }[];
  types: ShiftType[];
  reminderDay: number;
}

export interface ShiftsStatus {
  profiles: ShiftProfile[];
  due: { account: string; name: string; month: string }[];
}

export interface GoogleAccount {
  id: string;
  email: string;
  name: string;
  color: string;
  target: string | null;
  error: string | null;
  calendars: { id: string; key: string; summary: string; primary: boolean; show: boolean; writable: boolean }[];
}

export interface GoogleStatus {
  configured: boolean;
  accounts: GoogleAccount[];
}

export const zone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

export async function api<T>(method: string, url: string, body?: unknown): Promise<T> {
  const res = await fetch(url, {
    method,
    headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const out = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((out as { error?: string }).error ?? `Failed (${res.status})`);
  return out as T;
}

/** Sends this browser to Google's sign-in page; it comes back here afterwards. */
function goToGoogle(hint?: string) {
  const q = new URLSearchParams({ return: location.pathname + location.search });
  if (hint) q.set('hint', hint);
  location.href = `/api/google/login?${q}`;
}

/**
 * Google sign-in. On the wall display (kiosk) Google's page would have no on-screen keyboard (ours only
 * works on our own pages) and no way back, so it explains the laptop route instead, and only goes there
 * for someone with a USB keyboard plugged in.
 */
export function googleLogin(hint?: string) {
  if (!new URLSearchParams(location.search).has('kiosk')) return goToGoogle(hint);
  const sheet = openSheet('Sign in with Google', [
    h(
      'div',
      { class: 'cal-accounts' },
      h('p', { class: 'menu-text' }, 'Google’s sign-in page can’t use this screen’s keyboard, so sign in from the laptop:'),
      h('p', { class: 'menu-text cal-cmd' }, '.\\deploy\\calendar-google.ps1 -Add'),
      h(
        'p',
        { class: 'menu-text dim' },
        'Run it in the pidisplay folder. It opens Google in the laptop’s browser, linked to this display, and the account shows up here when you’re done. Repeat it for each person.',
      ),
      h(
        'div',
        { class: 'menu-actions' },
        h('button', { class: 'btn btn-ghost', onclick: () => goToGoogle(hint) }, 'I have a USB keyboard: sign in here'),
        h('span', { class: 'spacer' }),
        h('button', { class: 'btn btn-primary', onclick: () => sheet.close() }, 'OK'),
      ),
    ),
  ]);
}

// ---- Dates ------------------------------------------------------------------

export function parseDate(s: string): Date {
  const [y, m, d] = s.split('-').map(Number);
  return new Date(y, m - 1, d);
}
export function dateKey(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
export function monthKey(d: Date): string {
  return dateKey(d).slice(0, 7);
}
export function startOfDay(d: Date) {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate());
}
export function addDays(d: Date, n: number) {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
}
export function startOfWeek(d: Date, weekStart: number) {
  return addDays(startOfDay(d), -((d.getDay() - weekStart + 7) % 7));
}
export function sameDay(a: Date, b: Date) {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}
export const eventStart = (e: CalEvent) => (e.allDay ? parseDate(e.start as string) : new Date(e.start as number));
export const eventEnd = (e: CalEvent) => (e.allDay ? parseDate(e.end as string) : new Date(e.end as number));

export function clock(d: Date) {
  return d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }).replace(':00', '').replace(/\s/g, '').toLowerCase();
}
/** '07:00' -> '7a', '19:30' -> '7:30p'. */
export function shortTime(hhmm: string) {
  const [hh, mm] = hhmm.split(':').map(Number);
  const h12 = hh % 12 || 12;
  return `${h12}${mm ? `:${String(mm).padStart(2, '0')}` : ''}${hh < 12 ? 'a' : 'p'}`;
}
export function shiftHours(t: ShiftType): number {
  if (t.allDay) return 0;
  const [sh, sm] = t.start.split(':').map(Number);
  const [eh, em] = t.end.split(':').map(Number);
  let mins = eh * 60 + em - (sh * 60 + sm);
  if (mins <= 0) mins += 24 * 60;
  return mins / 60;
}
