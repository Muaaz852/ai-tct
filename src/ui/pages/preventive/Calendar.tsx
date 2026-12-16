import { CalendarDays, ChevronLeft, ChevronRight } from 'lucide-react';
import { useState } from 'react';
import { fmtDay, isoDay, nowMs } from '../../../domain/clock';
import { addInterval, localDay, occurrences, type PmOcc } from '../../../domain/pm';
import { can } from '../../../domain/rbac';
import { useApp, useDb } from '../../app-state';
import { Empty } from '../../components/primitives';
import { PageTitle } from '../equipment/common';
import { DueBadge, OccLink, PmFilterBar, PmStrip, PmTabs, targetText, usePmFilters } from './common';

type View = 'day' | 'week' | 'month';
const WD = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

export default function PmCalendar() {
  const db = useDb();
  const { user, requestAction } = useApp();
  const [f, setF, filters] = usePmFilters();
  const [view, setView] = useState<View>('week');
  const [anchor, setAnchor] = useState(isoDay(nowMs()));
  const [crew, setCrew] = useState('all');
  const today = isoDay(nowMs());
  const all = occurrences(db, user, { ...filters, state: 'Open' }).filter((o) => o.state !== 'Needs data' || o.inst.dueBasis === 'date');
  const days: string[] = view === 'day' ? [anchor] : view === 'week' ? Array.from({ length: 7 }, (_, k) => addInterval(anchor, k, 'days')) : (() => {
    const first = anchor.slice(0, 8) + '01';
    const dow = (new Date(`${first}T12:00:00Z`).getUTCDay() + 6) % 7;
    const start = addInterval(first, -dow, 'days');
    return Array.from({ length: 42 }, (_, k) => addInterval(start, k, 'days'));
  })();
  const shift = (n: number) => setAnchor(view === 'month' ? addInterval(anchor.slice(0, 8) + '01', n, 'months') : addInterval(anchor, n * (view === 'week' ? 7 : 1), 'days'));
  const slotOf = (o: PmOcc) => (o.inst.plannedSlot ? localDay(o.inst.plannedSlot.start) : undefined);
  const crewOk = (o: PmOcc) => crew === 'all' || o.inst.plannedSlot?.technicianId === crew;
  const dueOn = (d: string) => all.filter((o) => o.inst.dueBasis !== 'estimate' && !(o.inst.needsData && o.inst.dueBasis !== 'date') && (o.state === 'Overdue' ? d === today : localDay(o.inst.dueAt) === d));
  const slotsOn = (d: string) => all.filter((o) => slotOf(o) === d && crewOk(o));
  const unscheduled = all.filter((o) => !o.inst.plannedSlot && ['Overdue', 'Due today', 'Upcoming'].includes(o.state));
  const noDate = all.filter((o) => o.inst.dueBasis === 'estimate' && ['Upcoming', 'Later'].includes(o.state) && o.state === 'Upcoming');
  const plan = (o: PmOcc) => requestAction({ input: { actionType: 'pm_plan_slot', target: { kind: 'pmInstance', id: o.inst.id }, params: { slotDay: o.inst.plannedSlot ? slotOf(o) : today, hours: o.policy?.estimatedHours ?? 4 } }, title: `${o.inst.id} · ${o.inst.plannedSlot ? 'Reschedule' : 'Propose'} slot` });
  const techs = db.technicians.filter((t) => filters.siteIds ? filters.siteIds.includes(t.siteId) : true);
  const load = (d: string) => techs.map((t) => ({ t, h: db.pmInstances.filter((i) => i.plannedSlot?.technicianId === t.id && i.status === 'Scheduled' && localDay(i.plannedSlot.start) === d).reduce((n, i) => n + i.plannedSlot!.hours, 0) })).filter((x) => x.h > 0);
  const canPlan = can(user.role, 'assignment.propose');
  const label = view === 'month' ? new Date(`${anchor}T12:00:00Z`).toLocaleDateString('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' }) : `${fmtDay(Date.parse(`${days[0]}T12:00:00+03:00`))} – ${fmtDay(Date.parse(`${days[days.length - 1]}T12:00:00+03:00`))}`;

  return (
    <div className="page eq bd">
      <PageTitle icon={<CalendarDays size={20} strokeWidth={1.5} />} title={<>Service calendar <span className="muted-serif">{label}</span></>}
        sub="Required due dates (◆) and planned slots (▮) are different things. Moving a slot never moves the due target. Meter-driven items with no confirmed date stay in the queue, not on a day." />
      <PmTabs current="preventive/calendar" />
      <PmStrip />
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
        <button className="btn sm" aria-label="Previous" onClick={() => shift(-1)}><ChevronLeft size={14} /></button>
        <button className="btn sm" onClick={() => setAnchor(today)}>Today</button>
        <button className="btn sm" aria-label="Next" onClick={() => shift(1)}><ChevronRight size={14} /></button>
        <select className="select" aria-label="View" value={view} onChange={(e) => setView(e.target.value as View)}><option value="day">Day</option><option value="week">Week</option><option value="month">Month</option></select>
        <select className="select" aria-label="Technician or crew" value={crew} onChange={(e) => setCrew(e.target.value)}><option value="all">All technicians</option>{techs.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}</select>
        <span className="faint" style={{ fontSize: 12 }}>◆ required due · ▮ planned slot (confirmed or awaiting approval) · est. = projection, not a due date</span>
      </div>
      <PmFilterBar f={f} set={setF} show={['site', 'type', 'policy']} />

      <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 3fr) minmax(260px, 1fr)', gap: 12 }} className="cal-wrap">
        <section className="card" aria-label="Calendar grid">
          <div style={{ display: 'grid', gridTemplateColumns: view === 'day' ? '1fr' : 'repeat(7, minmax(0, 1fr))', gap: 4 }}>
            {view !== 'day' && WD.map((w) => <div key={w} className="faint" style={{ fontSize: 11, textAlign: 'center' }}>{w}</div>)}
            {days.map((d) => {
              const dues = dueOn(d), slots = slotsOn(d);
              const dim = view === 'month' && d.slice(0, 7) !== anchor.slice(0, 7);
              return (
                <div key={d} style={{ border: '1px solid var(--border)', borderRadius: 8, padding: 6, minHeight: view === 'month' ? 72 : 120, opacity: dim ? 0.45 : 1, background: d === today ? 'var(--accent-soft, var(--bg-hover))' : undefined }}>
                  <div style={{ fontSize: 11, fontWeight: 600 }}>{fmtDay(Date.parse(`${d}T12:00:00+03:00`))}{d === today ? ' · today' : ''}</div>
                  {dues.map((o) => <div key={`d${o.inst.id}`} style={{ fontSize: 11, marginTop: 2 }}>◆ <OccLink id={o.inst.id} label={`${o.asset.id}${o.state === 'Overdue' ? ' (overdue)' : ''}`} /></div>)}
                  {slots.map((o) => <div key={`s${o.inst.id}`} style={{ fontSize: 11, marginTop: 2, background: 'var(--bg-hover)', borderRadius: 4, padding: '1px 4px' }}>▮ <OccLink id={o.inst.id} label={o.asset.id} /> {o.inst.plannedSlot!.hours} h{o.inst.plannedSlot!.status === 'Awaiting approval' ? ' · awaiting' : ''}</div>)}
                </div>);
            })}
          </div>
          {view === 'day' && (
            <div style={{ marginTop: 10 }}><div className="section-l">Technician bookings from PM slots</div>
              {load(anchor).length ? <ul className="blist">{load(anchor).map((x) => <li key={x.t.id}>{x.t.name}: {x.h} planned hour(s) of {x.t.shiftHoursToday} h shift capacity</li>)}</ul> : <p className="faint">No PM slot booked this day. Full workload view arrives with M06.</p>}</div>)}
        </section>

        <section className="card" aria-label="Unscheduled queue">
          <div className="card-h"><h2>Unscheduled ({unscheduled.length})</h2></div>
          {unscheduled.length ? <ul className="blist" style={{ display: 'grid', gap: 8, paddingInlineStart: 0, listStyle: 'none' }}>
            {unscheduled.map((o) => (
              <li key={o.inst.id}><OccLink id={o.inst.id} /> {o.asset.id} <DueBadge s={o.state} /><div className="faint" style={{ fontSize: 11 }}>{targetText(o.inst)}</div>
                {canPlan && <button className="btn sm" style={{ marginTop: 4 }} onClick={() => plan(o)}>Propose slot</button>}</li>))}
          </ul> : <Empty>Everything due is planned.</Empty>}
          {noDate.length > 0 && <><div className="section-l">Meter-driven, no confirmed date</div><ul className="blist">{noDate.map((o) => <li key={o.inst.id}><OccLink id={o.inst.id} /> {o.asset.id}: {targetText(o.inst)}</li>)}</ul></>}
          {all.some((o) => o.inst.plannedSlot) && canPlan && <><div className="section-l">Planned</div><ul className="blist">{all.filter((o) => o.inst.plannedSlot).map((o) => <li key={o.inst.id}><OccLink id={o.inst.id} /> {slotOf(o)} ({o.inst.plannedSlot!.status}) <button className="btn sm ghost" onClick={() => plan(o)}>Reschedule</button></li>)}</ul></>}
          <p className="faint" style={{ fontSize: 11 }}>Assignment commitments and full resource optimization are M06. Slots here are proposals checked against skills, site and booked workload.</p>
        </section>
      </div>
    </div>
  );
}
