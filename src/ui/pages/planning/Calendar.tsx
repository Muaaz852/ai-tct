import { CalendarDays, Warehouse } from 'lucide-react';
import { useState } from 'react';
import { DAY, fmtDay, fmtTime, HOUR, ms, nowMs, riyadhDayStart as riyadhDay } from '../../../domain/clock';
import { liveSlots, overlaps, rostersOf, unavailableOf } from '../../../domain/planning';
import { siteScope } from '../../../domain/rbac';
import { useApp, useDb } from '../../app-state';
import { Empty } from '../../components/primitives';
import { PageTitle, siteName } from '../equipment/common';
import { PlStrip, PlTabs } from './common';

export interface Seg { start: number; end: number; kind: 'roster' | 'break' | 'slot' | 'hold' | 'absence'; label: string; href?: string; warn?: boolean }
const COLOR: Record<Seg['kind'], string> = { roster: 'var(--success-soft)', break: 'var(--bg-hover)', slot: 'var(--accent)', hold: 'var(--warning-soft)', absence: 'var(--critical-soft)' };

/** One row per resource across a day window. Every bar is a link or labelled element (screen-reader text, no drag). */
export function Timeline({ rows, w }: { rows: { id: string; label: string; sub?: string; segs: Seg[] }[]; w: [number, number] }) {
  const span = w[1] - w[0];
  const pos = (s: Seg) => ({ left: `${Math.max(0, ((s.start - w[0]) / span) * 100)}%`, width: `${Math.max(0.6, ((Math.min(s.end, w[1]) - Math.max(s.start, w[0])) / span) * 100)}%` });
  const ticks = Array.from({ length: 8 }, (_, i) => w[0] + i * 3 * HOUR);
  const hh = (t: number) => `${String(new Date(t + 3 * HOUR).getUTCHours()).padStart(2, '0')}:00`;
  const now = nowMs();
  return (
    <div className="pl-tl" role="table" aria-label="Schedule timeline">
      <div role="row" style={{ display: 'grid', gridTemplateColumns: '170px 1fr', fontSize: 11 }} className="faint">
        <span role="columnheader">Resource</span>
        <span role="columnheader" style={{ position: 'relative', height: 16 }}>{ticks.map((t) => <span key={t} style={{ position: 'absolute', left: `${((t - w[0]) / span) * 100}%`, transform: 'translateX(-50%)' }}>{hh(t)}</span>)}</span>
      </div>
      {rows.map((r) => (
        <div role="row" key={r.id} style={{ display: 'grid', gridTemplateColumns: '170px 1fr', alignItems: 'center', borderTop: '1px solid var(--border)', minHeight: 34 }}>
          <span role="rowheader" style={{ fontSize: 12.5 }}><b>{r.label}</b>{r.sub && <div className="faint" style={{ fontSize: 11 }}>{r.sub}</div>}</span>
          <span role="cell" style={{ position: 'relative', height: 28 }}>
            {now > w[0] && now < w[1] && <span aria-hidden style={{ position: 'absolute', left: `${((now - w[0]) / span) * 100}%`, top: 0, bottom: 0, borderLeft: '2px solid var(--critical)', zIndex: 3 }} />}
            {r.segs.filter((s) => s.end > w[0] && s.start < w[1]).map((s, i) => {
              const style = { position: 'absolute' as const, ...pos(s), top: s.kind === 'roster' ? 2 : s.kind === 'slot' ? 6 : 2, bottom: s.kind === 'roster' ? 2 : s.kind === 'slot' ? 6 : 2, background: COLOR[s.kind], borderRadius: 3, zIndex: s.kind === 'roster' ? 0 : s.kind === 'slot' ? 2 : 1,
                color: s.kind === 'slot' ? 'var(--accent-ink)' : 'var(--text-2)', fontSize: 10.5, overflow: 'hidden', whiteSpace: 'nowrap' as const, padding: '0 3px', lineHeight: s.kind === 'slot' ? '16px' : '24px', outline: s.warn ? '2px solid var(--critical)' : undefined };
              const text = `${s.label} ${fmtTime(new Date(s.start).toISOString())}–${fmtTime(new Date(s.end).toISOString())}`;
              return s.href ? <a key={i} href={s.href} style={{ ...style, textDecoration: 'none' }} title={text} aria-label={text}>{s.label}</a> : <span key={i} style={style} title={text} aria-label={text}>{s.kind === 'roster' ? '' : s.label}</span>;
            })}
          </span>
        </div>))}
      <p className="faint" style={{ fontSize: 11.5 }}>Green: rostered · grey: break · amber bar: published slot · pink: approved absence · red outline: conflict · red line: now. Times in Riyadh.</p>
    </div>
  );
}

function DayPicker({ day, setDay }: { day: number; setDay: (d: number) => void }) {
  const d0 = riyadhDay(nowMs());
  return <div style={{ display: 'flex', gap: 6, margin: '8px 0' }} role="group" aria-label="Day">{[0, 1].map((i) => <button key={i} className={`btn sm ${day === d0 + i * DAY ? 'primary' : ''}`} aria-pressed={day === d0 + i * DAY} onClick={() => setDay(d0 + i * DAY)}>{i ? 'Tomorrow' : 'Today'} · {fmtDay(d0 + i * DAY)}</button>)}</div>;
}

/** S03: technician calendar (own row only for technicians). */
export function PlanCalendar() {
  const db = useDb();
  const { user } = useApp();
  const [day, setDay] = useState(riyadhDay(nowMs()));
  const w: [number, number] = [day, day + DAY];
  const sites = siteScope(user, db);
  const techs = db.technicians.filter((t) => (user.role === 'technician' ? t.id === user.technicianId : sites.includes(t.siteId)));
  const slots = liveSlots(db);
  const rows = techs.map((t) => {
    const ros = rostersOf(db, t.id, w);
    const mine = slots.filter((s) => s.technicianIds.includes(t.id));
    return { id: t.id, label: t.name, sub: `${t.id} · ${siteName(db, t.siteId)}`, segs: [
      ...ros.map((r) => ({ start: ms(r.start), end: ms(r.end), kind: 'roster' as const, label: 'Shift' })),
      ...unavailableOf(db, t.id, w).map(([a, b]) => ({ start: a, end: b, kind: db.rosterExceptions.some((x) => x.technicianId === t.id && x.status === 'Approved' && ms(x.start) === a) ? 'absence' as const : 'break' as const, label: 'Break' })),
      ...mine.map((s) => ({ start: ms(s.start), end: ms(s.end), kind: 'slot' as const, label: s.workOrderId, href: `#work-orders/${s.workOrderId}`,
        warn: !ros.some((r) => ms(r.start) <= ms(s.start) && ms(r.end) >= ms(s.end)) || mine.some((o) => o.id !== s.id && overlaps([ms(o.start), ms(o.end)], [ms(s.start), ms(s.end)])) })),
    ] };
  });
  return (
    <div className="page eq bd">
      <PageTitle icon={<CalendarDays size={20} strokeWidth={1.5} />} title="Technician calendar" sub="Published slots against rosters, breaks and approved absences. Use the Dispatch board to change a slot; every change is previewed." />
      <PlTabs current="planning/calendar" />
      <PlStrip />
      <DayPicker day={day} setDay={setDay} />
      <section className="card" aria-label="Calendar">{rows.length ? <Timeline rows={rows} w={w} /> : <Empty>No technicians in scope.</Empty>}</section>
    </div>
  );
}

/** S05: workshop resource calendar. */
export function PlanResources() {
  const db = useDb();
  const { user } = useApp();
  const [day, setDay] = useState(riyadhDay(nowMs()));
  const w: [number, number] = [day, day + DAY];
  const res = db.planResources.filter((r) => siteScope(user, db).includes(r.siteId));
  const slots = liveSlots(db);
  return (
    <div className="page eq bd">
      <PageTitle icon={<Warehouse size={20} strokeWidth={1.5} />} title={`${res.length} workshop bays`} sub="Configured capacity, non-job holds and published bookings. Field jobs do not need a bay." />
      <PlTabs current="planning/resources" />
      <PlStrip />
      <DayPicker day={day} setDay={setDay} />
      <section className="card" aria-label="Bay calendar">
        <Timeline w={w} rows={res.map((r) => ({ id: r.id, label: r.name, sub: `${siteName(db, r.siteId)} · capacity ${r.capacity} · ${r.compatibleTypes.join(', ')}`, segs: [
          ...r.holds.map((h) => ({ start: ms(h.start), end: ms(h.end), kind: 'hold' as const, label: h.reason })),
          ...slots.filter((s) => s.resourceId === r.id).map((s) => ({ start: ms(s.start), end: ms(s.end), kind: 'slot' as const, label: s.workOrderId, href: `#work-orders/${s.workOrderId}` })),
        ] }))} />
      </section>
      <section className="card" aria-label="Bay details">
        <div className="tbl-wrap"><table className="tbl"><thead><tr><th>Bay</th><th>Site</th><th>Capacity</th><th>Compatible</th><th>Holds</th><th>Source</th></tr></thead><tbody>
          {res.map((r) => <tr key={r.id}><td><b>{r.name}</b></td><td>{siteName(db, r.siteId)}</td><td>{r.capacity}</td><td>{r.compatibleTypes.join(', ')}</td><td style={{ fontSize: 12 }}>{r.holds.map((h) => `${fmtTime(h.start)}–${fmtTime(h.end)} ${h.reason}`).join('; ') || '—'}</td><td className="faint" style={{ fontSize: 12 }}>{r.source}</td></tr>)}
        </tbody></table></div>
      </section>
    </div>
  );
}
