import { Smartphone, Users } from 'lucide-react';
import { useState } from 'react';
import { DAY, fmtDate, fmtDateTime, fmtTime, HOUR, ms, nowMs } from '../../../domain/clock';
import { capacityOf, liveSlots, today } from '../../../domain/planning';
import { can, siteScope } from '../../../domain/rbac';
import type { Technician } from '../../../domain/types';
import { useApp, useDb } from '../../app-state';
import { Empty } from '../../components/primitives';
import { PageTitle, siteName } from '../equipment/common';
import { WoLink } from '../workorders/common';
import { fromLocal, pct, PlStrip, PlTabs, toLocal } from './common';

/** Roster exception request form, shared by the roster page and the technician's own shift view. */
function ExceptionForm({ techs }: { techs: Technician[] }) {
  const { requestAction } = useApp();
  const t0 = nowMs() + DAY;
  const [f, set] = useState({ technicianId: techs[0]?.id ?? '', kind: 'Absence', start: toLocal(t0), end: toLocal(t0 + 4 * HOUR), reason: '' });
  if (!techs.length) return null;
  return (
    <form className="form-grid" onSubmit={(e) => { e.preventDefault(); requestAction({ title: 'Request roster exception', input: { actionType: 'roster_exception_request', target: { kind: 'technician', id: f.technicianId }, params: { kind: f.kind, start: fromLocal(f.start), end: fromLocal(f.end), reason: f.reason } } }); }}>
      {techs.length > 1 && <label>Technician<select className="select" value={f.technicianId} onChange={(e) => set({ ...f, technicianId: e.target.value })}>{techs.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}</select></label>}
      <label>Type<select className="select" value={f.kind} onChange={(e) => set({ ...f, kind: e.target.value })}>{['Absence', 'Leave', 'Training', 'Restricted access'].map((k) => <option key={k}>{k}</option>)}</select></label>
      <label>From<input className="input" type="datetime-local" value={f.start} onChange={(e) => set({ ...f, start: e.target.value })} /></label>
      <label>To<input className="input" type="datetime-local" value={f.end} onChange={(e) => set({ ...f, end: e.target.value })} /></label>
      <label className="full">Reason<input className="input" value={f.reason} onChange={(e) => set({ ...f, reason: e.target.value })} /></label>
      <div><button className="btn" type="submit">Preview request</button></div>
    </form>
  );
}

/** S04: roster, qualifications and capacity. Qualification labels are synthetic demo records. */
export function PlanRoster() {
  const db = useDb();
  const { user, requestAction } = useApp();
  const sites = siteScope(user, db);
  const techs = db.technicians.filter((t) => sites.includes(t.siteId));
  const pending = db.rosterExceptions.filter((x) => techs.some((t) => t.id === x.technicianId));
  return (
    <div className="page eq bd">
      <PageTitle icon={<Users size={20} strokeWidth={1.5} />} title="Roster, qualifications and capacity" sub="Only verified, unexpired qualifications make a technician eligible. Planners cannot grant eligibility." />
      <PlTabs current="planning/roster" />
      <PlStrip />
      <section className="card" aria-label="Roster">
        <div className="tbl-wrap"><table className="tbl"><thead><tr><th>Technician</th><th>Shifts (today, tomorrow)</th><th>Net / booked / remaining today</th><th>Load</th><th>Qualifications</th><th>Safety certifications</th></tr></thead><tbody>
          {techs.map((t) => { const c = capacityOf(db, t.id, today()); const ros = db.rosters.filter((r) => r.technicianId === t.id);
            return <tr key={t.id}>
              <td><b>{t.name}</b><div className="faint" style={{ fontSize: 11.5 }}>{t.id} · {t.grade} · {siteName(db, t.siteId)}</div></td>
              <td style={{ fontSize: 12 }}>{ros.map((r) => <div key={r.id}>{fmtDate(r.start)} {fmtTime(r.start)}–{fmtTime(r.end)}{ms(r.end) - ms(r.start) > 0 && new Date(ms(r.end) + 3 * HOUR).getUTCDate() !== new Date(ms(r.start) + 3 * HOUR).getUTCDate() ? ' (+1 day)' : ''} · break {r.breaks.map((b) => fmtTime(b.start)).join(', ') || 'none'}</div>)}<div className="faint">{ros[0]?.source}</div></td>
              <td className="mono">{c.netMin} / {c.bookedMin} / {c.remainingMin}</td><td className="mono">{pct(c.loadPct)}</td>
              <td style={{ fontSize: 12 }}>{db.quals.filter((q) => q.technicianId === t.id).map((q) => { const bad = q.status !== 'Verified' || (q.expiresAt && ms(q.expiresAt) < nowMs() + 2 * DAY);
                return <div key={q.id}><span className={`badge ${bad ? 'sev-High' : 'sev-Low'}`}>{q.capability}</span> {q.status}{q.expiresAt ? ` · expires ${fmtDateTime(q.expiresAt)}` : ''}</div>; })}</td>
              <td style={{ fontSize: 12 }}>{t.certifications.map((x) => <div key={x.name}><span className={`badge ${x.status === 'Valid' ? 'sev-Low' : 'sev-High'}`}>{x.status}</span> {x.name.replace(' (demo label)', '')}</div>)}</td></tr>; })}
        </tbody></table></div>
        <p className="faint" style={{ fontSize: 12 }}>Net = roster minus the union of breaks and approved absence. Booked = published slots inside net time. Overnight shifts show "+1 day".</p>
      </section>
      <section className="card" aria-label="Roster exceptions">
        <h2 className="card-title">Roster exceptions</h2>
        {pending.length ? <div className="tbl-wrap"><table className="tbl"><thead><tr><th>ID</th><th>Technician</th><th>Type</th><th>Window</th><th>Reason</th><th>Status</th><th /></tr></thead><tbody>
          {pending.map((x) => <tr key={x.id}><td className="mono">{x.id}</td><td>{db.technicians.find((t) => t.id === x.technicianId)?.name}</td><td>{x.kind}</td><td style={{ fontSize: 12 }}>{fmtDateTime(x.start)}–{fmtTime(x.end)}</td><td>{x.reason}</td><td><span className="badge">{x.status}</span></td>
            <td>{x.status === 'Requested' && can(user.role, 'roster.approve') && <div style={{ display: 'flex', gap: 4 }}>
              <button className="btn sm primary" onClick={() => requestAction({ title: `Approve ${x.id}`, input: { actionType: 'roster_exception_decide', target: { kind: 'rosterException', id: x.id }, params: { decision: 'Approved' } } })}>Approve…</button>
              <button className="btn sm" onClick={() => requestAction({ title: `Reject ${x.id}`, input: { actionType: 'roster_exception_decide', target: { kind: 'rosterException', id: x.id }, params: { decision: 'Rejected' } } })}>Reject…</button></div>}</td></tr>)}
        </tbody></table></div> : <Empty>No roster exceptions.</Empty>}
        {can(user.role, 'roster.request') && <><h3 style={{ fontSize: 14, marginTop: 12 }}>New request</h3><ExceptionForm techs={techs} /></>}
      </section>
    </div>
  );
}

/** S08: technician's own published slots, acknowledgement and conflict reporting. No other technician's roster is shown. */
export function PlanMyShift() {
  const db = useDb();
  const { user, requestAction } = useApp();
  const me = db.technicians.find((t) => t.id === user.technicianId);
  if (!me) return <div className="page"><Empty>My shift is for technicians. Switch to a technician role in the top bar.</Empty></div>;
  const ros = db.rosters.filter((r) => r.technicianId === me.id && ms(r.end) > nowMs() - 12 * HOUR);
  const slots = liveSlots(db).filter((s) => s.technicianIds.includes(me.id)).sort((a, b) => ms(a.start) - ms(b.start));
  const c = capacityOf(db, me.id, today());
  return (
    <div className="page eq bd">
      <PageTitle icon={<Smartphone size={20} strokeWidth={1.5} />} title={`${slots.length} planned slot${slots.length === 1 ? '' : 's'} for you`} sub={`${ros.map((r) => `${fmtDate(r.start)} ${fmtTime(r.start)}–${fmtTime(r.end)}`).join(' · ')}. Today: ${c.bookedMin} of ${c.netMin} net minutes planned.`} />
      <PlTabs current="planning/my-shift" />
      <PlStrip />
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(280px, 1fr))', gap: 10 }}>
        {slots.map((s) => { const w = db.workOrders.find((x) => x.id === s.workOrderId)!; const ack = [...db.scheduleAcks].reverse().find((a) => a.slotId === s.id && a.technicianId === me.id);
          return <div key={s.id} className="card" style={{ padding: 12 }}>
            <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}><WoLink id={w.id} /><span className="badge">{w.status}</span>{ack && <span className={`badge ${ack.kind === 'Acknowledged' ? 'sev-Low' : 'sev-High'}`}>{ack.kind}</span>}</div>
            <div style={{ fontSize: 15, margin: '6px 0 2px' }}>{fmtDateTime(s.start)}–{fmtTime(s.end)}</div>
            <div className="faint" style={{ fontSize: 12.5 }}>{w.assetId} · {w.title}{s.resourceId ? ` · ${db.planResources.find((r) => r.id === s.resourceId)?.name}` : ''}{s.technicianIds.length > 1 ? ' · crew of ' + s.technicianIds.length : ''}</div>
            {can(user.role, 'schedule.ack') && <div style={{ display: 'flex', gap: 6, marginTop: 8 }}>
              <button className="btn sm primary" disabled={ack?.kind === 'Acknowledged'} onClick={() => requestAction({ title: `Acknowledge ${w.id}`, input: { actionType: 'schedule_ack', target: { kind: 'planSlot', id: s.id }, params: { kind: 'Acknowledged' } } })}>Acknowledge</button>
              <button className="btn sm" onClick={() => requestAction({ title: `Report conflict on ${w.id}`, input: { actionType: 'schedule_ack', target: { kind: 'planSlot', id: s.id }, params: { kind: 'Conflict reported' } } })}>Report conflict…</button></div>}
          </div>; })}
      </div>
      {!slots.length && <Empty>No published slots.</Empty>}
      <section className="card" aria-label="Request time off" style={{ marginTop: 12 }}>
        <h2 className="card-title">Request a roster exception</h2>
        <p className="faint" style={{ fontSize: 12 }}>Goes to your supervisor. Your planned slots are flagged only if it is approved; nothing is reassigned automatically.</p>
        <ExceptionForm techs={[me]} />
      </section>
    </div>
  );
}
