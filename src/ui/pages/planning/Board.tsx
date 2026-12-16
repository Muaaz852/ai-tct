import { Gauge, LayoutGrid } from 'lucide-react';
import { useMemo, useState } from 'react';
import { fmtDateTime, fmtTime, ms, nowMs } from '../../../domain/clock';
import { candidates, capacityOf, conflicts, demand, findSlot, horizon, presence, reqFor, slotEnd, today, type DemandClass } from '../../../domain/planning';
import { can, siteScope } from '../../../domain/rbac';
import { useApp, useDb } from '../../app-state';
import { Empty } from '../../components/primitives';
import { PageTitle, siteName } from '../equipment/common';
import { PriBadge, StatusCell, WoLink } from '../workorders/common';
import { fromLocal, pct, PlStrip, PlTabs, toLocal } from './common';

/** S01: planning overview. Staff counts reconcile with M01 (booked = has an Assigned or In Progress job now). */
export function PlanOverview() {
  const db = useDb();
  const { user } = useApp();
  const sites = siteScope(user, db);
  const techs = db.technicians.filter((t) => sites.includes(t.siteId));
  const pres = techs.map((t) => presence(db, t));
  const n = (s: string) => pres.filter((p) => p === s).length;
  const caps = techs.map((t) => capacityOf(db, t.id, today()));
  const net = caps.reduce((a, c) => a + c.netMin, 0), booked = caps.reduce((a, c) => a + c.bookedMin, 0);
  const rows = demand(db, user);
  const cls = (c: DemandClass) => rows.filter((r) => r.cls === c).length;
  const cf = conflicts(db, user);
  const pending = db.plans.filter((p) => p.status === 'Pending approval' && p.siteIds.some((s) => sites.includes(s)));
  const kpi = (label: string, v: string | number, sub: string, href?: string) => href ? <a className="kpi" href={href}><div className="k-label">{label}</div><div className="k-val">{v}</div><div className="k-sub">{sub}</div></a> : <div className="kpi"><div className="k-label">{label}</div><div className="k-val">{v}</div><div className="k-sub">{sub}</div></div>;
  return (
    <div className="page eq bd">
      <PageTitle icon={<Gauge size={20} strokeWidth={1.5} />} title={`${techs.length} technicians: ${n('Booked now')} booked, ${n('Available now') + n('On break')} available, ${n('Off shift')} off shift`} sub={`Snapshot at ${fmtDateTime(new Date(nowMs()).toISOString())} (demo clock). Published plan only; drafts are shown separately.`} />
      <PlTabs current="planning" />
      <PlStrip />
      <section className="kpis eq-kpis" aria-label="Planning summary">
        {kpi('Net roster today', `${Math.round(net / 60)} h`, `${techs.length} staff, breaks and approved absence removed`, '#planning/roster')}
        {kpi('Planned load today', pct(net ? (booked / net) * 100 : null), `${Math.round(booked / 60)} h published of ${Math.round(net / 60)} h net`, '#planning/calendar')}
        {kpi('Ready to plan', cls('Ready to plan'), `${cls('Review required')} review required · ${cls('Needs triage')} need triage in M05`, '#planning/dispatch')}
        {kpi('Blocked or frozen', cls('Blocked') + cls('Frozen (in progress)'), `${cls('Blocked')} blocked (parts/access) · ${cls('Frozen (in progress)')} in progress`)}
        {kpi('Conflicts', cf.filter((c) => c.severity === 'Hard').length, `${cf.filter((c) => c.severity !== 'Hard').length} warnings`, '#planning/conflicts')}
        {kpi('Awaiting approval', pending.length, pending.length ? pending.map((p) => p.id).join(', ') : 'No pending plan versions', '#planning/conflicts')}
      </section>
      <section className="card" aria-label="Technicians now">
        <h2 className="card-title">Technicians now</h2>
        <div className="tbl-wrap"><table className="tbl"><thead><tr><th>Technician</th><th>Site</th><th>Now</th><th>Roster today</th><th>Net</th><th>Booked</th><th>Remaining</th><th>Load</th></tr></thead><tbody>
          {techs.map((t, i) => { const c = caps[i]; const r = db.rosters.find((x) => x.technicianId === t.id && ms(x.end) > today()[0] && ms(x.start) < today()[1]); return <tr key={t.id}>
            <td><b>{t.name}</b> <span className="faint mono">{t.id}</span></td><td>{siteName(db, t.siteId)}</td><td><span className={`badge ${pres[i] === 'Booked now' ? 'sev-Medium' : pres[i] === 'Off shift' ? '' : 'sev-Low'}`}>{pres[i]}</span></td>
            <td className="mono">{r ? `${fmtTime(r.start)}–${fmtTime(r.end)}` : '—'}</td><td className="mono">{c.netMin}</td><td className="mono">{c.bookedMin}</td><td className="mono">{c.remainingMin}</td><td className="mono">{pct(c.loadPct)}</td></tr>; })}
        </tbody></table></div>
        <p className="faint" style={{ fontSize: 12 }}>Minutes for today in Riyadh time. Load = published minutes inside net roster ÷ net roster; overlapping bookings are counted once. Actual labor stays in M05.</p>
      </section>
    </div>
  );
}

/** S02: dispatch board. Keyboard-accessible alternative to drag and drop: pick a job, a crew and a start, then preview. */
export function PlanDispatch() {
  const db = useDb();
  const { user, requestAction } = useApp();
  const rows = demand(db, user);
  const ready = rows.filter((r) => r.cls === 'Ready to plan' || r.cls === 'Review required' || r.cls === 'Planned');
  const [sel, setSel] = useState<string>(ready.find((r) => r.cls !== 'Planned')?.w.id ?? '');
  const w = db.workOrders.find((x) => x.id === sel);
  const [h0, h1] = horizon(2);
  const best = useMemo(() => (w ? findSlot(db, w, h0, h1) : undefined), [db, w, h0, h1]);
  const [start, setStart] = useState('');
  const [crew, setCrew] = useState<string[]>([]);
  const [bay, setBay] = useState('');
  const [reason, setReason] = useState('');
  const startMs = start ? ms(fromLocal(start)) : best?.slot?.start ?? nowMs();
  const cands = w ? candidates(db, w, startMs).filter((c) => c.tech.siteId === w.siteId || c.eligible) : [];
  const req = w ? reqFor(db, w) : undefined;
  const chosen = crew.length ? crew : best?.slot?.techIds ?? [];
  const end = w && chosen[0] ? slotEnd(db, chosen[0], startMs, req!.minutes) : undefined;
  const pick = (id: string) => { setSel(id); setStart(''); setCrew([]); setBay(''); setReason(''); };
  const preview = () => {
    if (!w) return;
    const p = { technicianIds: chosen, start: new Date(startMs).toISOString(), end: end ? new Date(end).toISOString() : undefined, resourceId: bay || best?.slot?.resourceId, reason: reason || undefined };
    if (can(user.role, 'plan.publish')) requestAction({ title: `Schedule ${w.id}`, input: { actionType: 'plan_slot_change', target: { kind: 'workOrder', id: w.id }, params: p } });
    else requestAction({ title: `Propose slot for ${w.id}`, input: { actionType: 'plan_propose', target: { kind: 'new', id: 'plan' }, params: { title: `Slot for ${w.id}`, changes: [{ workOrderId: w.id, kind: 'assign', ...p, end: p.end }] } } });
  };
  const bays = w ? db.planResources.filter((r) => r.siteId === w.siteId) : [];
  return (
    <div className="page eq bd">
      <PageTitle icon={<LayoutGrid size={20} strokeWidth={1.5} />} title={`${rows.filter((r) => r.cls === 'Ready to plan').length} jobs ready to plan`} sub="Select a job to see its requirement, eligible and excluded candidates and the earliest feasible slot. Every change goes through preview and approval." />
      <PlTabs current="planning/dispatch" />
      <PlStrip />
      <div style={{ display: 'grid', gridTemplateColumns: 'minmax(260px, 1fr) minmax(300px, 1.4fr)', gap: 12 }} className="pl-split">
        <section className="card" aria-label="Planning demand">
          <h2 className="card-title">Demand in scope</h2>
          <div className="tbl-wrap"><table className="tbl"><thead><tr><th>Job</th><th>Pri</th><th>Class</th><th>Due</th></tr></thead><tbody>
            {rows.map((r) => <tr key={r.w.id} aria-selected={r.w.id === sel} style={r.w.id === sel ? { background: 'var(--accent-soft)' } : undefined}>
              <td><button className="btn sm ghost mono" onClick={() => pick(r.w.id)} disabled={!['Ready to plan', 'Review required', 'Planned'].includes(r.cls)} title={r.reason}>{r.w.id}</button><div className="faint" style={{ fontSize: 11.5 }}>{r.w.assetId} · {r.w.title.slice(0, 34)}</div></td>
              <td><PriBadge p={r.w.priority} /></td><td><span className="badge">{r.cls}</span><div className="faint" style={{ fontSize: 11 }}>{r.reason}</div></td><td className="mono" style={{ fontSize: 12 }}>{fmtDateTime(r.w.dueAt)}</td></tr>)}
          </tbody></table></div>
        </section>
        <section className="card" aria-label="Allocation">
          {!w ? <Empty>Select a job on the left.</Empty> : <>
            <h2 className="card-title"><WoLink id={w.id} /> {w.title}</h2>
            <p style={{ margin: '4px 0' }}><StatusCell w={w} /> {w.assetId} · {siteName(db, w.siteId)} · due <b>{fmtDateTime(w.dueAt)}</b> (unchanged by planning)</p>
            <p className="faint" style={{ fontSize: 12.5 }}>Requirement: {req!.skill} qualification · {req!.headcount} technician{req!.headcount > 1 ? 's' : ''} · {req!.minutes} min{req!.resourceType ? ` · ${req!.resourceType}` : ''}{req!.accessKnown ? '' : ' · access window unknown'}. Source: {req!.source}{req!.note ? `. ${req!.note}` : ''}.</p>
            <div className="callout" style={{ margin: '8px 0' }}>{best?.slot ? <>Earliest feasible: <b>{best.slot.techIds.map((x) => db.technicians.find((t) => t.id === x)?.name).join(' + ')}</b>, {fmtDateTime(new Date(best.slot.start).toISOString())}–{fmtTime(new Date(best.slot.end).toISOString())}{best.slot.resourceId ? ` in ${db.planResources.find((r) => r.id === best.slot!.resourceId)?.name}` : ''}.</> : <>No feasible slot in the next two days: {best?.blocker}. Escalate the capacity gap; hard constraints cannot be overridden.</>}</div>
            <div className="form-grid">
              <label>Start (Riyadh)<input className="input" type="datetime-local" step={1800} value={start || toLocal(startMs)} onChange={(e) => setStart(e.target.value)} /></label>
              {bays.length > 0 && req!.resourceType && <label>Workshop bay<select className="select" value={bay || best?.slot?.resourceId || ''} onChange={(e) => setBay(e.target.value)}><option value="">Choose…</option>{bays.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}</select></label>}
              <label className="full">Reason (required when replacing a technician)<input className="input" value={reason} onChange={(e) => setReason(e.target.value)} /></label>
            </div>
            <div className="tbl-wrap" style={{ marginTop: 8 }}><table className="tbl"><thead><tr><th scope="col">Crew</th><th>Technician</th><th>Result at {fmtTime(new Date(startMs).toISOString())}</th><th>Booked today</th></tr></thead><tbody>
              {cands.map((c) => <tr key={c.tech.id}>
                <td><input type="checkbox" aria-label={`Include ${c.tech.name}`} checked={chosen.includes(c.tech.id)} disabled={!c.eligible && !chosen.includes(c.tech.id)} onChange={(e) => setCrew(e.target.checked ? [...chosen, c.tech.id] : chosen.filter((x) => x !== c.tech.id))} /></td>
                <td><b>{c.tech.name}</b> <span className="faint">{c.tech.grade}</span></td>
                <td>{c.eligible ? <span className="badge sev-Low">Eligible · ends {c.end ? fmtTime(new Date(c.end).toISOString()) : '—'}</span> : <span className="faint" style={{ fontSize: 12 }}>{c.reasons.join('; ')}</span>}</td>
                <td className="mono">{c.bookedMin} min</td></tr>)}
            </tbody></table></div>
            <p className="faint" style={{ fontSize: 11.5 }}>Ranking (heuristic, demo): eligible first, then fewest booked minutes today, then ID. Travel time is not modelled.</p>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <button className="btn primary" disabled={!chosen.length || !can(user.role, 'plan.propose')} onClick={preview}>{can(user.role, 'plan.publish') ? 'Preview schedule change' : 'Preview proposal for approval'}</button>
              {!can(user.role, 'plan.propose') && <span className="faint" style={{ fontSize: 12 }}>Read-only for your role.</span>}
            </div>
          </>}
        </section>
      </div>
    </div>
  );
}
