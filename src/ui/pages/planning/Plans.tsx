import { AlertTriangle, Bot, Download, History } from 'lucide-react';
import { useState } from 'react';
import { DAY, fmtDateTime, fmtTime, ms, nowMs, riyadhDayStart } from '../../../domain/clock';
import { buildPlan, capacityOf, conflicts, today } from '../../../domain/planning';
import { can, siteScope } from '../../../domain/rbac';
import type { PlanVersion } from '../../../domain/types';
import { askCopilot, type CopilotAnswer } from '../../../ai/agents';
import { useApp, useDb } from '../../app-state';
import { Empty } from '../../components/primitives';
import { downloadCsv, PageTitle } from '../equipment/common';
import { who, WoLink } from '../workorders/common';
import { pct, PlStrip, PlTabs } from './common';

const tn = (db: ReturnType<typeof useDb>, ids: string[]) => ids.map((x) => db.technicians.find((t) => t.id === x)?.name ?? x).join(' + ');

/** S06: AI planner / what-if. The heuristic plan is a preview: nothing is assigned until a supervisor publishes it. */
export function PlanAssistant() {
  const db = useDb();
  const { user, requestAction } = useApp();
  const sites = siteScope(user, db);
  const [site, setSite] = useState('all');
  const [days, setDays] = useState(1);
  const [plan, setPlan] = useState<ReturnType<typeof buildPlan> | null>(null);
  const [q, setQ] = useState('Who is qualified and free for WO-014?');
  const [ans, setAns] = useState<CopilotAnswer | null>(null);
  const from = nowMs(), to = riyadhDayStart(nowMs()) + days * DAY;
  const run = () => setPlan(buildPlan(db, user, { siteIds: site === 'all' ? undefined : [site], from, to }));
  const techs = db.technicians.filter((t) => (site === 'all' ? sites : [site]).includes(t.siteId));
  return (
    <div className="page eq bd">
      <PageTitle icon={<Bot size={20} strokeWidth={1.5} />} title="AI planner and what-if" sub="Optimization Agent (simulated): hard constraints first, then a labeled heuristic. Batch allocations never double-book. Published and in-progress slots are preserved." />
      <PlTabs current="planning/assistant" />
      <PlStrip />
      <section className="card" aria-label="What-if plan">
        <div className="filters" style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'end' }}>
          <label>Site<select className="select" value={site} onChange={(e) => { setSite(e.target.value); setPlan(null); }}><option value="all">All sites in scope</option>{sites.map((s) => <option key={s} value={s}>{db.sites.find((x) => x.id === s)?.name}</option>)}</select></label>
          <label>Horizon<select className="select" value={days} onChange={(e) => { setDays(Number(e.target.value)); setPlan(null); }}><option value={1}>Rest of today</option><option value={2}>Today and tomorrow</option></select></label>
          <button className="btn primary" onClick={run}>Generate what-if plan</button>
        </div>
        {plan && <>
          <p style={{ margin: '10px 0 4px' }}><b>{plan.changes.length}</b> allocated, <b>{plan.skipped.length}</b> not allocated, from {plan.considered} jobs in scope. <span className="badge sim">Heuristic plan (demo)</span></p>
          {plan.changes.length > 0 && <div className="tbl-wrap"><table className="tbl"><thead><tr><th>Job</th><th>Crew</th><th>Slot</th><th>Bay</th><th>Due</th></tr></thead><tbody>
            {plan.changes.map((c) => { const w = db.workOrders.find((x) => x.id === c.workOrderId)!; return <tr key={c.workOrderId}><td><WoLink id={c.workOrderId} /> {w.priority}</td><td>{tn(db, c.technicianIds)}</td><td className="mono">{fmtDateTime(c.start)}–{fmtTime(c.end)}</td><td>{c.resourceId ?? '—'}</td><td>{fmtDateTime(w.dueAt)}{c.dueWarning && <span className="badge sev-High" style={{ marginInlineStart: 4 }}>After due: review</span>}</td></tr>; })}
          </tbody></table></div>}
          {plan.skipped.length > 0 && <><h3 style={{ fontSize: 14, margin: '10px 0 4px' }}>Not allocated</h3><ul style={{ margin: 0, paddingInlineStart: 18, fontSize: 13 }}>{plan.skipped.map((s) => <li key={s.workOrderId}><WoLink id={s.workOrderId} /> {s.reason}</li>)}</ul></>}
          <h3 style={{ fontSize: 14, margin: '10px 0 4px' }}>Load today: published vs proposed</h3>
          <div className="tbl-wrap"><table className="tbl"><thead><tr><th>Technician</th><th>Net</th><th>Published</th><th>Proposed (draft)</th></tr></thead><tbody>
            {techs.map((t) => { const draft = plan.changes.filter((c) => c.technicianIds.includes(t.id)).map((c) => [ms(c.start!), ms(c.end!)] as [number, number]); const c = capacityOf(db, t.id, today(), draft);
              return <tr key={t.id}><td>{t.name}</td><td className="mono">{c.netMin}</td><td className="mono">{c.bookedMin} ({pct(c.loadPct)})</td><td className="mono">{c.bookedMin + c.draftMin} ({pct(c.draftLoadPct)})</td></tr>; })}
          </tbody></table></div>
          <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
            <button className="btn primary" disabled={!plan.changes.length || !can(user.role, 'plan.propose')} onClick={() => requestAction({ title: 'Submit plan for approval', input: { actionType: 'plan_propose', target: { kind: 'new', id: 'plan' }, params: { changes: plan.changes, skipped: plan.skipped, mode: 'Heuristic plan (demo)', title: `What-if plan ${fmtDateTime(new Date(from).toISOString())}`, horizonStart: new Date(from).toISOString(), horizonEnd: new Date(to).toISOString() } } })}>Submit for approval…</button>
            <button className="btn" onClick={() => setPlan(null)}>Discard</button>
          </div>
        </>}
      </section>
      <section className="card" aria-label="Ask the planning assistant">
        <h2 className="card-title">Ask the planning assistant</h2>
        <form style={{ display: 'flex', gap: 6 }} onSubmit={(e) => { e.preventDefault(); setAns(askCopilot(user, q, { siteIds: sites, period: 'today' })); }}>
          <input className="input" style={{ flex: 1 }} value={q} onChange={(e) => setQ(e.target.value)} aria-label="Question" />
          <button className="btn primary" type="submit">Ask</button>
        </form>
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 6 }}>{['Who is qualified and free for WO-014?', 'Plan today\'s unassigned work', 'Show schedule conflicts', 'Can we use overtime to finish today?', 'What is T-02 capacity today?'].map((s) => <button key={s} className="btn sm ghost" onClick={() => { setQ(s); setAns(askCopilot(user, s, { siteIds: sites, period: 'today' })); }}>{s}</button>)}</div>
        {ans && <div style={{ marginTop: 10 }}>
          <p><span className="badge sim">Simulated AI · {ans.agent}</span> {ans.summary}</p>
          {ans.facts.length > 0 && <ul style={{ fontSize: 13, paddingInlineStart: 18 }}>{ans.facts.map((f, i) => <li key={i}>{f.text}</li>)}</ul>}
          {ans.recommendation && <p style={{ fontSize: 13 }}><b>Recommendation:</b> {ans.recommendation}</p>}
          {ans.citations.length > 0 && <p className="faint" style={{ fontSize: 12 }}>Sources: {ans.citations.join(', ')}</p>}
          {ans.limitations.length > 0 && <p className="faint" style={{ fontSize: 12 }}>Limits: {ans.limitations.join(' · ')}</p>}
          {ans.actions.map((a, i) => <button key={i} className="btn sm" onClick={() => requestAction({ title: a.label, input: { actionType: a.actionType, target: a.target, params: a.params } })}>{a.label}…</button>)}
        </div>}
      </section>
    </div>
  );
}

function PlanRow({ p }: { p: PlanVersion }) {
  const db = useDb();
  const { user, requestAction } = useApp();
  return <tr>
    <td className="mono">{p.id}</td><td>{p.title}<div className="faint" style={{ fontSize: 11.5 }}>{p.mode} · by {who(db, p.createdBy)} {fmtDateTime(p.createdAt)}</div></td>
    <td style={{ fontSize: 12 }}>{p.changes.map((c) => <div key={c.workOrderId}><WoLink id={c.workOrderId} /> {tn(db, c.technicianIds)} {fmtDateTime(c.start)}–{fmtTime(c.end)}</div>)}{p.skipped.length > 0 && <div className="faint">{p.skipped.length} not allocated</div>}</td>
    <td><span className="badge">{p.status}</span>{p.decidedBy && <div className="faint" style={{ fontSize: 11.5 }}>{who(db, p.decidedBy)}{p.decisionNote ? `: ${p.decisionNote}` : ''}</div>}</td>
    <td>{p.status === 'Pending approval' && can(user.role, 'plan.publish') && <div style={{ display: 'flex', gap: 4 }}>
      <button className="btn sm primary" onClick={() => requestAction({ title: `Publish ${p.id}`, input: { actionType: 'plan_publish', target: { kind: 'plan', id: p.id }, params: {} } })}>Review & publish…</button>
      <button className="btn sm" onClick={() => requestAction({ title: `Reject ${p.id}`, input: { actionType: 'plan_reject', target: { kind: 'plan', id: p.id }, params: {} } })}>Reject…</button></div>}</td>
  </tr>;
}

/** S07: conflicts, urgent reallocation and approval queue. Acknowledging a conflict does not hide it. */
export function PlanConflicts() {
  const db = useDb();
  const { user } = useApp();
  const sites = siteScope(user, db);
  const cf = conflicts(db, user);
  const pending = db.plans.filter((p) => p.status === 'Pending approval' && p.siteIds.some((s) => sites.includes(s)));
  const reports = db.scheduleAcks.filter((a) => a.kind === 'Conflict reported').slice(-10).reverse();
  return (
    <div className="page eq bd">
      <PageTitle icon={<AlertTriangle size={20} strokeWidth={1.5} />} title={`${cf.filter((c) => c.severity === 'Hard').length} hard conflicts · ${pending.length} plans awaiting approval`} sub="Conflicts are recomputed from current records. They stay listed until the underlying slot, roster or job changes." />
      <PlTabs current="planning/conflicts" />
      <PlStrip />
      <section className="card" aria-label="Approval queue">
        <h2 className="card-title">Awaiting approval</h2>
        {pending.length ? <div className="tbl-wrap"><table className="tbl"><thead><tr><th>Plan</th><th>Title</th><th>Changes</th><th>Status</th><th /></tr></thead><tbody>{pending.map((p) => <PlanRow key={p.id} p={p} />)}</tbody></table></div> : <Empty>No plan versions awaiting approval.</Empty>}
      </section>
      <section className="card" aria-label="Conflicts">
        <h2 className="card-title">Schedule conflicts and risks</h2>
        {cf.length ? <div className="tbl-wrap"><table className="tbl"><thead><tr><th>Severity</th><th>Type</th><th>Detail</th><th>Records</th><th>Resolve in</th></tr></thead><tbody>
          {cf.map((c) => <tr key={c.key}><td><span className={`badge ${c.severity === 'Hard' ? 'sev-High' : 'sev-Medium'}`}>{c.severity}</span></td><td>{c.type}</td><td style={{ fontSize: 12.5 }}>{c.detail}</td><td>{c.workOrderIds.map((id) => <WoLink key={id} id={id} />)}</td><td><a href="#planning/dispatch" className="btn sm ghost">Dispatch board</a></td></tr>)}
        </tbody></table></div> : <Empty>No conflicts in scope.</Empty>}
      </section>
      <section className="card" aria-label="Technician reports">
        <h2 className="card-title">Conflicts reported by technicians</h2>
        {reports.length ? <ul style={{ margin: 0, paddingInlineStart: 18, fontSize: 13 }}>{reports.map((a) => <li key={a.id}><WoLink id={a.workOrderId} /> {who(db, a.technicianId)} · {fmtDateTime(a.at)}: {a.note}</li>)}</ul> : <Empty>None reported.</Empty>}
      </section>
    </div>
  );
}

/** S08: plan versions and slot history (supersession kept, never overwritten). */
export function PlanHistory() {
  const db = useDb();
  const { user } = useApp();
  const sites = siteScope(user, db);
  const plans = [...db.plans].filter((p) => p.siteIds.some((s) => sites.includes(s))).reverse();
  const slots = [...db.planSlots].filter((s) => sites.includes(db.workOrders.find((w) => w.id === s.workOrderId)!.siteId)).reverse().slice(0, 40);
  const inSites = (woId?: string) => sites.includes(db.workOrders.find((w) => w.id === woId)?.siteId ?? '');
  const audit = db.audit.filter((a) =>
    a.entity === 'plan' ? !!db.plans.find((p) => p.id === a.entityId)?.siteIds.some((s) => sites.includes(s))
    : a.entity === 'planSlot' ? inSites(db.planSlots.find((s) => s.id === a.entityId)?.workOrderId)
    : a.entity === 'rosterException' ? sites.includes(db.technicians.find((t) => t.id === db.rosterExceptions.find((r) => r.id === a.entityId)?.technicianId)?.siteId ?? '')
    : /Schedule changed|Job scheduled/.test(a.action) && inSites(a.entityId)).slice(-25).reverse();
  return (
    <div className="page eq bd">
      <PageTitle icon={<History size={20} strokeWidth={1.5} />} title={`${plans.length} plan versions`} sub="Every published, rejected and superseded version is kept with its approver and time."
        actions={<button className="btn sm" onClick={() => downloadCsv('plan-slots.csv', [['Slot', 'Job', 'Technicians', 'Start', 'End', 'Bay', 'Status', 'Plan'], ...slots.map((s) => [s.id, s.workOrderId, s.technicianIds.join(' '), s.start, s.end, s.resourceId ?? '', s.status, s.planId])])}><Download size={14} /> Slots CSV</button>} />
      <PlTabs current="planning/history" />
      <PlStrip />
      <section className="card" aria-label="Plan versions">
        <div className="tbl-wrap"><table className="tbl"><thead><tr><th>Plan</th><th>Title</th><th>Changes</th><th>Status</th><th /></tr></thead><tbody>{plans.map((p) => <PlanRow key={p.id} p={p} />)}</tbody></table></div>
      </section>
      <section className="card" aria-label="Slot history">
        <h2 className="card-title">Slot records (latest 40)</h2>
        <div className="tbl-wrap"><table className="tbl"><thead><tr><th>Slot</th><th>Job</th><th>Crew</th><th>Interval</th><th>Status</th><th>Plan</th></tr></thead><tbody>
          {slots.map((s) => <tr key={s.id}><td className="mono">{s.id}</td><td><WoLink id={s.workOrderId} /></td><td>{tn(db, s.technicianIds)}</td><td className="mono" style={{ fontSize: 12 }}>{fmtDateTime(s.start)}–{fmtTime(s.end)}</td><td><span className="badge">{s.status}</span></td><td className="mono">{s.planId}</td></tr>)}
        </tbody></table></div>
      </section>
      <section className="card" aria-label="Planning audit">
        <h2 className="card-title">Audit</h2>
        {audit.length ? <ul style={{ margin: 0, paddingInlineStart: 18, fontSize: 13 }}>{audit.map((a) => <li key={a.id}>{fmtDateTime(a.at)} · {who(db, a.actorUserId)} · {a.action} · {a.entityId}: {a.detail}</li>)}</ul> : <Empty>No planning changes yet.</Empty>}
      </section>
    </div>
  );
}
