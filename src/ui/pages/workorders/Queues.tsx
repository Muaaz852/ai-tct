import { AlertTriangle, ClipboardCheck, ClipboardList, Download, History, Smartphone } from 'lucide-react';
import { useState } from 'react';
import { DAY, fmtDateTime, fmtDay, ms, nowMs } from '../../../domain/clock';
import { can } from '../../../domain/rbac';
import { evidenceOf, holdMinutes, latestSubmission, nextAction, openHold, partsOf, queryWorkOrders, submissionGaps, tasksOf, woMetrics } from '../../../domain/workorders';
import { useApp, useDb } from '../../app-state';
import { Empty, WOBadge } from '../../components/primitives';
import { downloadCsv, PageTitle, siteName } from '../equipment/common';
import { hoursText, PriBadge, StatusCell, techName, who, WoLink, WoStrip, WoTabs } from './common';

/** S05: technician's assigned jobs, phone-first cards. Shows only jobs assigned to the signed-in technician. */
export function WoAssigned() {
  const db = useDb();
  const { user } = useApp();
  const rows = queryWorkOrders(db, user, { status: 'open', technicianId: user.role === 'technician' ? user.technicianId : undefined })
    .filter((w) => user.role !== 'technician' || w.assignedTechnicianId === user.technicianId)
    .filter((w) => user.role === 'technician' || ['Assigned', 'In Progress', 'On Hold', 'Correction Required'].includes(w.status))
    .sort((a, b) => a.priority.localeCompare(b.priority) || ms(a.dueAt) - ms(b.dueAt));
  return (
    <div className="page eq bd">
      <PageTitle icon={<Smartphone size={20} strokeWidth={1.5} />} title={user.role === 'technician' ? `${rows.length} job${rows.length === 1 ? '' : 's'} assigned to you` : `${rows.length} jobs in execution`} sub="Start, record tasks, labor and evidence, then submit. Offline capture is M07." />
      <WoTabs current="work-orders/assigned" />
      <WoStrip />
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(280px, 1fr))', gap: 10 }}>
        {rows.map((w) => {
          const t = tasksOf(db, w.id);
          const done = t.filter((x) => x.status === 'Done' || x.status === 'Not applicable').length;
          const gaps = w.status === 'In Progress' ? submissionGaps(db, w) : [];
          return (
            <a key={w.id} href={`#work-orders/${w.id}/tasks`} className="card" style={{ display: 'block', color: 'inherit', textDecoration: 'none', padding: 12 }}>
              <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}><b className="mono">{w.id}</b><PriBadge p={w.priority} /><StatusCell w={w} /></div>
              <div style={{ fontSize: 15, margin: '6px 0 2px' }}>{w.assetId} · {w.title}</div>
              <div className="faint" style={{ fontSize: 12 }}>{siteName(db, w.siteId)} · due {fmtDateTime(w.dueAt)}{user.role !== 'technician' ? ` · ${techName(db, w.assignedTechnicianId)}` : ''}</div>
              <div style={{ background: 'var(--bg-hover)', borderRadius: 4, height: 6, margin: '8px 0' }} aria-label={`${done} of ${t.length} tasks done`}><div style={{ width: `${t.length ? (done / t.length) * 100 : 0}%`, height: '100%', borderRadius: 4, background: 'var(--chart-1)' }} /></div>
              <div style={{ fontSize: 12.5 }}><b>Next:</b> {nextAction(db, w)}</div>
              {gaps.length > 0 && <div className="faint" style={{ fontSize: 11, marginTop: 4 }}>{gaps.slice(0, 2).join(' · ')}{gaps.length > 2 ? ` · +${gaps.length - 2} more` : ''}</div>}
            </a>);
        })}
      </div>
      {!rows.length && <Empty>No jobs assigned right now.</Empty>}
    </div>
  );
}

/** S06: blockers — holds by reason, owner, age and next review. */
export function WoBlockers() {
  const db = useDb();
  const { user } = useApp();
  const [reason, setReason] = useState('all');
  const rows = queryWorkOrders(db, user, { status: 'On Hold' }).filter((w) => reason === 'all' || (openHold(db, w.id)?.reason ?? w.holdReason) === reason);
  const reasons = ['Parts Unavailable', 'Access', 'Awaiting customer', 'Other'];
  return (
    <div className="page eq bd">
      <PageTitle icon={<AlertTriangle size={20} strokeWidth={1.5} />} title={`${rows.length} job${rows.length === 1 ? '' : 's'} on hold`} sub="Each hold has a reason, an owner and a review time. Resume is blocked until the blocker is resolved." />
      <WoTabs current="work-orders/blockers" />
      <WoStrip />
      <div className="filters" style={{ display: 'flex', gap: 8, margin: '8px 0' }}><select className="select" aria-label="Hold reason" value={reason} onChange={(e) => setReason(e.target.value)}><option value="all">All reasons</option>{reasons.map((r) => <option key={r}>{r}</option>)}</select></div>
      <section className="card" aria-label="Holds">
        {rows.length ? <div className="tbl-wrap"><table className="tbl"><thead><tr><th>Job</th><th>Priority</th><th>Reason</th><th>Owner</th><th>On hold</th><th>Next review</th><th>Parts</th><th>Next action</th></tr></thead><tbody>
          {rows.map((w) => { const h = openHold(db, w.id); const pr = partsOf(db, w.id); const late = h?.nextReviewAt && ms(h.nextReviewAt) < nowMs(); return <tr key={w.id}>
            <td><WoLink id={w.id} /><div className="faint" style={{ fontSize: 11 }}>{w.assetId} · {w.title}</div></td><td><PriBadge p={w.priority} /></td>
            <td>{h?.reason ?? w.holdReason}<div className="faint" style={{ fontSize: 11 }}>{h?.note ?? w.holdNote}</div></td><td>{who(db, h?.ownerUserId)}</td>
            <td className="mono">{hoursText(holdMinutes(db, w.id))}</td><td className={late ? 'err-t' : ''}>{h?.nextReviewAt ? fmtDateTime(h.nextReviewAt) : '—'}{late ? ' (past)' : ''}</td>
            <td style={{ fontSize: 12 }}>{pr.length ? pr.map((p) => `${p.id} ${p.status}`).join(', ') : '—'}</td><td style={{ fontSize: 12 }}>{nextAction(db, w)}</td>
          </tr>; })}
        </tbody></table></div> : <Empty>No jobs on hold in your scope.</Empty>}
      </section>
    </div>
  );
}

/** S07: review queue — submitted jobs awaiting review, plus corrections in flight. */
export function WoReviews() {
  const db = useDb();
  const { user } = useApp();
  const rows = queryWorkOrders(db, user, {}).filter((w) => ['Awaiting Review', 'Completed by Technician', 'Correction Required'].includes(w.status));
  return (
    <div className="page eq bd">
      <PageTitle icon={<ClipboardCheck size={20} strokeWidth={1.5} />} title={`${rows.filter((w) => w.status !== 'Correction Required').length} awaiting review, ${rows.filter((w) => w.status === 'Correction Required').length} in correction`} sub="Verify the submission, request a specific correction, or close once a verified review reference exists." />
      <WoTabs current="work-orders/reviews" />
      <WoStrip />
      <section className="card" aria-label="Review queue">
        {rows.length ? <div className="tbl-wrap"><table className="tbl"><thead><tr><th>Job</th><th>Status</th><th>Submission</th><th>Tasks</th><th>Evidence</th><th>Gaps</th><th>Submitted</th></tr></thead><tbody>
          {rows.map((w) => { const s = latestSubmission(db, w.id); const g = submissionGaps(db, w).filter((x) => !x.startsWith('An open hold')); return <tr key={w.id}>
            <td><WoLink id={w.id} /><div className="faint" style={{ fontSize: 11 }}>{w.assetId} · {techName(db, w.assignedTechnicianId)}</div></td><td><WOBadge s={w.status} /></td>
            <td>{s ? `v${s.version} · ${s.outcome}` : '—'}</td><td className="mono">{s ? `${s.tasksDone}/${s.tasksRequired}` : '—'}</td><td className="mono">{evidenceOf(db, w.id).length}</td>
            <td style={{ fontSize: 12 }} className={g.length ? 'err-t' : ''}>{g.length ? g.join('; ') : 'None'}</td><td>{s ? fmtDateTime(s.submittedAt) : '—'}</td>
          </tr>; })}
        </tbody></table></div> : <Empty>Nothing waiting for review.</Empty>}
      </section>
      {can(user.role, 'quality.view') && <p className="faint" style={{ fontSize: 12 }}>Acceptance and authorized release happen in <a href="#quality/queue">Inspection &amp; Quality (M08)</a>; this list is the M05 view of the same records.</p>}
    </div>
  );
}

/** S08: history and reports — closed and cancelled jobs, with period metrics. */
export function WoHistory() {
  const db = useDb();
  const { user } = useApp();
  const [days, setDays] = useState(30);
  const range = { start: nowMs() - days * DAY, end: nowMs() };
  const m = woMetrics(db, user, {}, range);
  const rows = queryWorkOrders(db, user, { status: 'terminal' }).sort((a, b) => ms(b.closedAt ?? b.createdAt) - ms(a.closedAt ?? a.createdAt));
  const exportCsv = () => downloadCsv('work-order-history-demo.csv', [['Job', 'Status', 'Type', 'Asset', 'Closed', 'Labor h', 'Review ref'], ...rows.map((w) => [w.id, w.status, w.type, w.assetId, w.closedAt ?? '', (db.woLabor.filter((l) => l.workOrderId === w.id && l.status === 'Valid').reduce((s, l) => s + l.minutes, 0) / 60).toFixed(1), w.closure?.reviewRef ?? ''])]);
  return (
    <div className="page eq bd">
      <PageTitle icon={<History size={20} strokeWidth={1.5} />} title={`${m.closedInRange.length} closed in the last ${days} days`} sub="Closed and cancelled jobs keep their tasks, labor, evidence and audit. Open a job for its report draft."
        actions={<><select className="select" aria-label="Period" value={days} onChange={(e) => setDays(Number(e.target.value))}>{[7, 30, 90].map((d) => <option key={d} value={d}>Last {d} days</option>)}</select><button className="btn" onClick={exportCsv}><Download size={15} />Export CSV</button></>} />
      <WoTabs current="work-orders/history" />
      <WoStrip />
      <section className="kpis eq-kpis" aria-label="Period metrics">
        <div className="kpi"><div className="k-label">Closed in period</div><div className="k-val">{m.closedInRange.length}</div><div className="k-sub">By closure time, {fmtDay(range.start)} to today</div></div>
        <div className="kpi"><div className="k-label">Average turnaround</div><div className="k-val">{m.turnaroundAvgHours == null ? 'N/A' : `${m.turnaroundAvgHours.toFixed(1)} h`}</div><div className="k-sub">Created to closed; no denominator means N/A</div></div>
        <div className="kpi"><div className="k-label">Labor on closed jobs</div><div className="k-val">{m.laborHoursClosed.toFixed(1)} h</div><div className="k-sub">Actual valid intervals only</div></div>
        <div className="kpi"><div className="k-label">Cancelled (all time)</div><div className="k-val">{m.cancelled.length}</div><div className="k-sub">Reasons kept on record</div></div>
      </section>
      <section className="card" aria-label="Job history" style={{ marginTop: 12 }}>
        {rows.length ? <div className="tbl-wrap"><table className="tbl"><thead><tr><th>Job</th><th>Status</th><th>Asset</th><th>Type</th><th>Closed / cancelled</th><th>Review reference</th><th>Report</th></tr></thead><tbody>
          {rows.map((w) => <tr key={w.id}><td><WoLink id={w.id} /><div className="faint" style={{ fontSize: 11 }}>{w.title}</div></td><td><WOBadge s={w.status} /></td><td>{w.assetId}</td><td>{w.type}</td>
            <td>{w.closedAt ? fmtDateTime(w.closedAt) : w.cancelReason ? `Cancelled: ${w.cancelReason}` : '—'}</td><td className="mono" style={{ fontSize: 12 }}>{w.closure?.reviewRef ?? '—'}</td><td><a className="btn sm" href={`#work-orders/${w.id}/report`}>Report draft</a></td></tr>)}
        </tbody></table></div> : <Empty>No closed or cancelled jobs.</Empty>}
      </section>
    </div>
  );
}

/** Templates and the M05 automation rules with their run log. */
export function WoTemplates() {
  const db = useDb();
  const rules = db.automationRules.filter((r) => ['AR-28', 'AR-29', 'AR-30', 'AR-31', 'AR-32', 'AR-33', 'AR-34'].includes(r.id));
  const runs = db.automationRuns.filter((r) => rules.some((x) => x.id === r.ruleId)).slice(-15).reverse();
  return (
    <div className="page eq bd">
      <PageTitle icon={<ClipboardList size={20} strokeWidth={1.5} />} title="Job templates and automation" sub="Only approved, current template revisions are offered at triage. Rules notify and route; they never close, release or bypass review." />
      <WoTabs current="work-orders/templates" />
      <WoStrip />
      <section className="card" aria-label="Templates">
        <div className="tbl-wrap"><table className="tbl"><thead><tr><th>Template</th><th>Name</th><th>State</th><th>Job types</th><th>Equipment</th><th>Tasks</th><th>Source</th></tr></thead><tbody>
          {db.woTemplates.map((t) => <tr key={t.id} className={t.state === 'Approved (demo)' ? '' : 'dim'}><td className="mono">{t.id}</td><td>{t.name}</td><td><span className={`badge ${t.state === 'Approved (demo)' ? 'st-Available' : 'sev-Low'}`}>{t.state}</span></td>
            <td>{t.woTypes.join(', ')}</td><td>{t.typeIds.join(', ')}</td><td>{t.tasks.length} ({t.tasks.filter((k) => k.evidence).length} with evidence)</td><td className="mono" style={{ fontSize: 12 }}>{t.kbRef}</td></tr>)}
        </tbody></table></div>
      </section>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(320px, 1fr))', gap: 12, marginTop: 12 }}>
        <section className="card" aria-label="Rules"><div className="card-h"><h2>Rules</h2><span className="chip sim">Simulated scheduler</span></div>
          <ul className="blist">{rules.map((r) => <li key={r.id}><span><b className="mono">{r.id}</b> {r.name}<div className="faint" style={{ fontSize: 12 }}>{r.trigger} → {r.action}</div></span></li>)}</ul></section>
        <section className="card" aria-label="Runs"><div className="card-h"><h2>Recent runs</h2></div>
          {runs.length ? <ul className="blist">{runs.map((r) => <li key={r.id}><span><span className="mono faint">{fmtDateTime(r.at)}</span> · {r.ruleId} · {r.outcome}<div className="faint" style={{ fontSize: 12 }}>{r.detail}</div></span></li>)}</ul> : <Empty>No runs yet. Actions on jobs trigger these rules.</Empty>}</section>
      </div>
    </div>
  );
}
