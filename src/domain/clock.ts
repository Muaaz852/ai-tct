/**
 * Fixed demo clock (M01 §5). The scenario starts at 16 Dec 2026 08:00 AM
 * Asia/Riyadh (05:00 UTC). It does not follow the wall clock; only controlled
 * scenario events advance it, so every metric is reproducible after reset.
 */
export const DEMO_EPOCH_MS = Date.UTC(2026, 11, 16, 5, 0, 0); // 08:00 AST
export const TZ = 'Asia/Riyadh';
export const MIN = 60_000;
export const HOUR = 3_600_000;
export const DAY = 24 * HOUR;

let clock = DEMO_EPOCH_MS;
export function setClock(ms: number) {
  clock = ms;
}
export const nowMs = () => clock;
export const nowISO = () => new Date(clock).toISOString();
export const rel = (hours: number) => new Date(DEMO_EPOCH_MS + hours * HOUR).toISOString();
export const ms = (iso: string) => new Date(iso).getTime();

const opts = { timeZone: TZ, hour12: true } as const;
const dtf = new Intl.DateTimeFormat('en-US', { ...opts, day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });
const dfDate = new Intl.DateTimeFormat('en-GB', { timeZone: TZ, day: 'numeric', month: 'short', year: 'numeric' });
const dfDay = new Intl.DateTimeFormat('en-GB', { timeZone: TZ, day: 'numeric', month: 'short' });
const dfTime = new Intl.DateTimeFormat('en-US', { ...opts, hour: 'numeric', minute: '2-digit' });
const dfIsoDay = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' });

/** e.g. "16 Dec, 8:00 AM" */
export const fmtDateTime = (iso?: string) => {
  if (!iso) return '—';
  const p = Object.fromEntries(dtf.formatToParts(new Date(iso)).map((x) => [x.type, x.value]));
  return `${p.day} ${p.month}, ${p.hour}:${p.minute} ${p.dayPeriod}`;
};
export const fmtDate = (iso?: string) => (iso ? dfDate.format(new Date(iso)) : '—');
export const fmtDay = (msOrIso: number | string) => dfDay.format(new Date(msOrIso));
export const fmtTime = (iso?: string) => (iso ? dfTime.format(new Date(iso)) : '—');
/** yyyy-mm-dd of the Riyadh calendar day (for date inputs). */
export const isoDay = (t: number) => dfIsoDay.format(new Date(t));
/** Riyadh midnight for a yyyy-mm-dd string. */
export const dayStartFromIso = (d: string) => Date.parse(`${d}T00:00:00+03:00`);

/** Start of the Riyadh calendar day containing t (Riyadh is UTC+3, no DST). */
export function riyadhDayStart(t: number): number {
  const offset = 3 * HOUR;
  return Math.floor((t + offset) / DAY) * DAY - offset;
}

export function fmtDuration(hours: number): string {
  if (!isFinite(hours)) return '—';
  const sign = hours < 0 ? '-' : '';
  const h = Math.abs(hours);
  if (h < 1) return `${sign}${Math.round(h * 60)}m`;
  if (h < 48) return `${sign}${h.toFixed(h < 10 ? 1 : 0)}h`;
  return `${sign}${(h / 24).toFixed(1)}d`;
}

export function ageHours(iso: string, at = nowMs()) {
  return (at - ms(iso)) / HOUR;
}
