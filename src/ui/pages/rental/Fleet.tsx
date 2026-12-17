import { CalendarRange, Gauge } from 'lucide-react';
import { useState } from 'react';
import { fleetBrief } from '../../../ai/rental-agent';
import { DAY, HOUR, fmtDateTime, ms, nowISO, nowMs } from '../../../domain/clock';
import { siteScope } from '../../../domain/rbac';
import { eligibilityOf, evaluateCandidate, fleetConflicts, fleetMetrics, rentalPool } from '../../../domain/rental';
import type { EquipmentTypeId } from '../../../domain/types';
import { useDb } from '../../app-state';
import { Empty } from '../../components/primitives';
import { PageTitle, custName, siteName, typeName } from '../equipment/common';
import { kpi } from '../inventory/common';
import { DemandLink, GateList, Lanes, NoAccess, RentalLink, ResultBadge, RnStrip, RnTabs, fromLocal, refLink, toLocal, useRentalAccess } from './common';

const dayStart = (t: number) => { const local = t + 3 * HOUR; return local - (local % DAY) - 3 * HOUR; };

/** S01: rental and fleet command center. Every figure drills to records; readiness and the rental pool stay separate. */
export function RnOverview() {
  const db = useDb();
  const user = useRentalAccess();
  const [aiDown, setAiDown] = useState(false);
  if (!user) return <NoAccess />;
  const m = fleetMetrics(db, user);
  const conflicts = fleetConflicts(db, user);
  const ex = [
    ...m.overdue.map((r) => ({ key: `o${r.id}`, item: <RentalLink id={r.id} />, issue: `Overdue return: ${r.assetId} for ${custName(db, r.customerId)} since ${fmtDateTime(r.end)}; custody outstanding`, owner: 'Fleet coordinator', since: r.end })),
    ...conflicts.filter((c) => c.kind !== 'Overdue return' || !m.overdue.some((r) => r.id === c.rentalId)).map((c, i) => ({ key: `c${i}`, item: <RentalLink id={c.rentalId} />, issue: <>{c.kind}: {c.detail} · {refLink(c.ref)}</>, owner: c.owner, since: '' })),
    ...m.review.map((r) => ({ key: `r${r.id}`, item: <RentalLink id={r.id} />, issue: `${r.assetId} returned; awaiting authorized review before reuse`, owner: 'Release reviewer', since: r.returnedAt ?? '' })),
    ...m.pending.map((d) => ({ key: `d${d.id}`, item: <DemandLink id={d.id} />, issue: `New demand: ${d.quantity} × ${typeName(db, d.typeId)} for ${custName(db, d.customerId)} (${d.source})`, owner: 'Fleet coordinator', since: d.createdAt })),
    ...m.open.filter((x) => x.p.remaining > 0).map((x) => ({ key: `u${x.d.id}`, item: <DemandLink id={x.d.id} />, issue: `${x.p.remaining} of ${x.d.quantity} ${x.d.typeId} unallocated for ${fmtDateTime(x.d.start)}`, owner: 'Fleet coordinator', since: x.d.reviewedAt ?? '' })),
  ];
  const brief = fleetBrief(db, user);
  const live = [...new Set([...m.onHire, ...m.upcoming, ...m.review].map((r) => r.assetId))];
  return (
    <div className="page eq bd">
      <PageTitle icon={<Gauge size={20} strokeWidth={1.5} />} title={`${m.freeNow.length} free now · ${m.overdue.length} overdue return · ${m.unallocated} unallocated`} sub={`As of ${fmtDateTime(nowISO())} (demo clock, Riyadh). Technical readiness is the M01 figure; the rental pool is a separate, explicitly approved subset.`} />
      <RnTabs current="rental" counts={{ 'rental/demand': m.pending.length, 'rental/rentals': m.overdue.length + m.review.length }} />
      <RnStrip />
      <section className="kpis eq-kpis" aria-label="Fleet summary">
        {kpi('Technical readiness (M01)', `${m.readinessPct?.toFixed(0)}%`, `${m.ready.length}/${m.active.length} Available + In Use; not bookable units`, '#operations')}
        {kpi('Approved rental pool', m.pool.length, `Of ${m.active.length} active assets; eligibility records only`, '#rental/availability')}
        {kpi('Free now', m.freeNow.length, m.freeNow.map((a) => a.id).join(', ') || 'None', '#rental/availability')}
        {kpi('Active assignments', m.onHire.length, `${m.dueSoon.length} due back within 24 h`, '#rental/rentals?f=active')}
        {kpi('Overdue returns', m.overdue.length, m.overdue.map((r) => `${r.id} ${r.assetId}`).join(', ') || 'None', '#rental/rentals?f=overdue')}
        {kpi('Confirmed ahead', m.upcoming.length, 'Reservations not yet handed over', '#rental/rentals?f=upcoming')}
        {kpi('Demands to review', m.pending.length, m.pending.map((d) => d.id).join(', ') || 'None', '#rental/demand')}
        {kpi('Unallocated units', m.unallocated, 'Reviewed demand not yet covered', '#rental/demand')}
        {kpi('Returns to review', m.review.length, 'Held until an authorized review', '#rental/rentals?f=review')}
        {kpi('Pool on maintenance / hold', m.holdPool.length, m.holdPool.map((a) => `${a.id} ${a.availability}`).join(', ') || 'None', '#rental/availability')}
      </section>
      <div className="rn-grid">
        <section className="card" aria-label="Fleet exceptions">
          <h2 className="card-title">Exceptions ({ex.length})</h2>
          {ex.length ? <div className="tbl-wrap"><table className="tbl"><thead><tr><th>Record</th><th>Issue</th><th>Owner</th><th>Since</th></tr></thead>
            <tbody>{ex.map((x) => <tr key={x.key}><td>{x.item}</td><td>{x.issue}</td><td>{x.owner}</td><td className="faint">{x.since ? fmtDateTime(x.since) : '—'}</td></tr>)}</tbody></table></div> : <Empty>No fleet exceptions in your scope.</Empty>}
        </section>
        <section className="card" aria-label="Fleet Agent brief">
          <h2 className="card-title">Fleet Agent brief <span className="badge sim">Simulated</span>
            <label className="faint" style={{ fontSize: 11, marginInlineStart: 'auto', display: 'inline-flex', gap: 4, alignItems: 'center' }}><input type="checkbox" checked={aiDown} onChange={(e) => setAiDown(e.target.checked)} /> Simulate AI outage</label></h2>
          {aiDown ? <div className="callout warn">The assistant is unavailable. Counts, the evaluator, calendars and all governed actions keep working without it.</div>
            : <ul className="blist">{brief.lines.map((l) => <li key={l}><span>{l}</span></li>)}</ul>}
          <p className="faint" style={{ fontSize: 11 }}>{brief.limitations.join(' ')}</p>
        </section>
      </div>
      <section className="card" aria-label="Next 7 days">
        <h2 className="card-title">Next 7 days: live bookings, returns and maintenance blocks</h2>
        {live.length ? <Lanes db={db} assetIds={live} from={dayStart(nowMs())} days={7} /> : <Empty>No live bookings.</Empty>}
      </section>
    </div>
  );
}

/** S02: availability search and calendar. Free now, eligible for a window, conditional and blocked stay separate. */
export function RnAvailability() {
  const db = useDb();
  const user = useRentalAccess();
  const sites = user ? siteScope(user, db) : [];
  const [f, setF] = useState({ site: '', typeId: '', customerId: '*', start: toLocal(new Date(nowMs() + 2 * HOUR).toISOString()), end: toLocal(new Date(nowMs() + 6 * HOUR).toISOString()), days: 7, group: 'all' });
  if (!user) return <NoAccess />;
  const set = (p: Partial<typeof f>) => setF({ ...f, ...p });
  const s0 = fromLocal(f.start), s1 = fromLocal(f.end);
  const validIv = !!s0 && !!s1 && ms(s0) < ms(s1);
  const m = fleetMetrics(db, user);
  const pool = rentalPool(db, f.site ? [f.site] : sites).filter((a) => !f.typeId || a.typeId === f.typeId);
  const rows = pool.map((a) => {
    const c = validIv ? evaluateCandidate(db, a.id, { customerId: f.customerId, siteId: f.site || a.siteId, typeId: a.typeId, start: s0, end: s1 }) : undefined;
    const live = db.rentals.find((r) => r.assetId === a.id && (r.status === 'On hire' || r.status === 'Returned'));
    const next = db.rentals.filter((r) => r.assetId === a.id && r.status === 'Booked').sort((x, y) => ms(x.start) - ms(y.start))[0];
    const pm = db.pmInstances.filter((i) => i.assetId === a.id && i.status === 'Scheduled').sort((x, y) => ms(x.dueAt) - ms(y.dueAt))[0];
    const group = m.freeNow.some((x) => x.id === a.id) && c?.result === 'Eligible' ? 'free' : c?.result === 'Eligible' ? 'eligible' : c?.result === 'Conditional' ? 'conditional' : 'blocked';
    return { a, c, live, next, pm, group };
  });
  const shown = rows.filter((r) => f.group === 'all' || r.group === f.group);
  const count = (g: string) => rows.filter((r) => r.group === g).length;
  const types = [...new Set(rentalPool(db, sites).map((a) => a.typeId))] as EquipmentTypeId[];
  return (
    <div className="page eq bd">
      <PageTitle icon={<CalendarRange size={20} strokeWidth={1.5} />} title="Availability search & calendar" sub="Approved rental pool only. Results come from the deterministic evaluator for the window you choose; stale or open-ended data is never shown as free." />
      <RnTabs current="rental/availability" />
      <RnStrip />
      <section className="card rn-filters" aria-label="Filters">
        <label>Site<select className="select" value={f.site} onChange={(e) => set({ site: e.target.value })}><option value="">All my sites</option>{sites.map((s) => <option key={s} value={s}>{siteName(db, s)}</option>)}</select></label>
        <label>Class<select className="select" value={f.typeId} onChange={(e) => set({ typeId: e.target.value })}><option value="">All classes</option>{types.map((t) => <option key={t} value={t}>{typeName(db, t)}</option>)}</select></label>
        <label>Customer (rights)<select className="select" value={f.customerId} onChange={(e) => set({ customerId: e.target.value })}><option value="*">Any customer</option>{db.customers.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</select></label>
        <label>Window start (Riyadh)<input className="input" type="datetime-local" value={f.start} onChange={(e) => set({ start: e.target.value })} /></label>
        <label>Window end (Riyadh)<input className="input" type="datetime-local" value={f.end} onChange={(e) => set({ end: e.target.value })} /></label>
        <label>Calendar<select className="select" value={f.days} onChange={(e) => set({ days: Number(e.target.value) })}><option value={1}>Day</option><option value={7}>Week</option><option value={30}>Month</option></select></label>
      </section>
      {!validIv && <div className="callout warn">Enter a window with a start before its end to evaluate units.</div>}
      <div className="seg rn-seg" role="tablist" aria-label="Result groups">
        {[['all', `All (${rows.length})`], ['free', `Free now (${count('free')})`], ['eligible', `Eligible for window (${count('eligible')})`], ['conditional', `Conditional (${count('conditional')})`], ['blocked', `Blocked (${count('blocked')})`]].map(([k, l]) =>
          <button key={k} role="tab" aria-pressed={f.group === k} onClick={() => set({ group: k })}>{l}</button>)}
      </div>
      <div className="tbl-wrap"><table className="tbl"><thead><tr><th>Unit</th><th>Class · site</th><th>Technical state</th><th>Rental rights</th><th>Current / next booking</th><th>Next PM</th><th>Window result</th><th>Freshness</th></tr></thead>
        <tbody>{shown.map(({ a, c, live, next, pm }) => { const el = eligibilityOf(db, a.id)!; return <tr key={a.id}>
          <td><a className="chip ref" href={`#equipment/${a.id}`}>{a.id}</a></td>
          <td>{typeName(db, a.typeId)}<div className="faint">{a.modelId} · {a.siteId}</div></td>
          <td>{a.availability}</td>
          <td>{el.customerIds === 'ANY' ? 'Any customer' : el.customerIds.map((x) => custName(db, x)).join(', ')}<div className="faint">{el.siteIds.join(', ')} · {el.applicability}</div></td>
          <td>{live ? <><RentalLink id={live.id} /> {live.status === 'Returned' ? 'returned, review' : `to ${fmtDateTime(live.end)}`}</> : <span className="faint">None now</span>}{next && <div className="faint">Next: <RentalLink id={next.id} /> {fmtDateTime(next.start)}</div>}</td>
          <td className="faint">{pm ? fmtDateTime(pm.dueAt) : '—'}</td>
          <td>{c ? <><ResultBadge r={c.result} />{c.result !== 'Eligible' && <details><summary className="faint">Why</summary><GateList gates={c.gates} onlyIssues /></details>}</> : '—'}</td>
          <td className="faint">{a.availability} since {fmtDateTime(a.availabilitySince ?? '')}</td>
        </tr>; })}</tbody></table></div>
      {!shown.length && <Empty>No pool units match these filters.</Empty>}
      <section className="card" aria-label="Calendar">
        <h2 className="card-title">Calendar ({f.days === 1 ? 'day' : f.days === 7 ? 'week' : 'month'} from today)</h2>
        {shown.length ? <Lanes db={db} assetIds={shown.map((r) => r.a.id)} from={dayStart(nowMs())} days={f.days} /> : <Empty>Nothing to draw.</Empty>}
      </section>
    </div>
  );
}
