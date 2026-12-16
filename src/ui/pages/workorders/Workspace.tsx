import { Download, Sparkles, Wrench } from 'lucide-react';
import { useState } from 'react';
import { fmtDateTime, HOUR, MIN, ms, nowMs } from '../../../domain/clock';
import { candidatesFor } from '../../../domain/metrics';
import { can } from '../../../domain/rbac';
import type { ActionType, WOEvidence, WorkOrder } from '../../../domain/types';
import { closureGaps, evidenceOf, holdMinutes, isOverdue, laborMinutes, latestSubmission, nextAction, openHold, partsOf, PRIORITY_LABEL, reviewOf, serviceReportDraft, submissionGaps, tasksOf, templateOf, woVisible } from '../../../domain/workorders';
import { completeTask, correctLabor, logLabor, ownsJob, recordEvidence, type WOLaborCategory } from '../../../services/workorders';
import { useApp, useDb } from '../../app-state';
import { Empty, Fact } from '../../components/primitives';
import { PageTitle, siteName, TabsNav } from '../equipment/common';
import { Denied, errText, hoursText, PriBadge, StatusCell, techName, who, WoStrip } from './common';

const TABS = [['', 'Overview'], ['tasks', 'Tasks'], ['personnel', 'Personnel'], ['labor', 'Labor'], ['parts', 'Parts'], ['evidence', 'Evidence'], ['review', 'Review & closure'], ['timeline', 'Timeline'], ['report', 'Report draft'], ['ai', 'AI assistant']] as const;
/** datetime-local values are read as Riyadh time (the demo clock's zone). */
const toLocal = (t: number) => new Date(t + 3 * HOUR).toISOString().slice(0, 16);
const fromLocal = (v: string) => new Date(`${v}:00+03:00`).toISOString();

export default function WoWorkspace({ id, tab = '' }: { id: string; tab?: string }) {
  const db = useDb();
  const { user, requestAction } = useApp();
  const w = db.workOrders.find((x) => x.id === id);
  if (!w || !woVisible(db, user, w) || !(user.siteScope === 'all' || user.siteScope.includes(w.siteId))) return <Denied id={id} />;
  const asset = db.assets.find((a) => a.id === w.assetId)!;
  const act = (actionType: ActionType, title: string, params?: Record<string, unknown>, target: { kind: 'workOrder' | 'partRequest'; id: string } = { kind: 'workOrder', id: w.id }) => requestAction({ input: { actionType, target, params }, title: `${target.id} · ${title}` });
  const mine = ownsJob(user, w);
  const sub = latestSubmission(db, w.id);
  const hold = openHold(db, w.id);
  const btn = (show: boolean, label: string, a: ActionType, params?: Record<string, unknown>, primary = false) => show ? <button className={`btn ${primary ? 'primary' : ''}`} onClick={() => act(a, label, params)}>{label}</button> : null;
  const supOwner = db.users.find((u) => u.role === 'supervisor' && (u.siteScope as string[]).includes(w.siteId))?.id;
  const s = w.status;
  const actions = <>
    {btn(s === 'Draft' && can(user.role, 'wo.triage'), 'Triage', 'wo_triage', { templateId: w.templateId, priority: w.priority }, true)}
    {btn(s === 'Triaged' && can(user.role, 'wo.assign'), 'Assign', 'wo_assign', { technicianId: candidatesFor(db, w).find((c) => c.eligible)?.tech.id ?? '' }, true)}
    {btn(['Assigned', 'Correction Required'].includes(s) && can(user.role, 'wo.execute') && mine, s === 'Assigned' ? 'Start work' : 'Restart for corrections', 'wo_start', undefined, true)}
    {btn(s === 'Assigned' && can(user.role, 'wo.assign'), 'Reassign', 'wo_assign', { technicianId: '', reason: '' })}
    {btn(['Triaged', 'Assigned', 'In Progress'].includes(s) && can(user.role, 'wo.hold') && mine, 'Put on hold', 'wo_hold', { reason: '', note: '', ownerUserId: supOwner })}
    {btn(s === 'On Hold' && can(user.role, 'wo.execute') && mine, 'Resume', 'wo_resume', { resolution: '' }, true)}
    {btn(['Triaged', 'Assigned', 'In Progress', 'On Hold', 'Correction Required'].includes(s) && can(user.role, 'wo.parts.request') && mine, 'Request part', 'wo_part_request', { partId: '', qty: 1 })}
    {btn(s === 'In Progress' && can(user.role, 'wo.execute') && mine, 'Submit for review', 'wo_submit', undefined, true)}
    {btn(s === 'Awaiting Review' && sub?.outcome === 'Pending' && can(user.role, 'wo.review.fixture'), 'Record verified review (fixture)', 'wo_review_fixture', undefined, true)}
    {btn(s === 'Awaiting Review' && sub?.outcome === 'Pending' && can(user.role, 'wo.review.correct'), 'Request correction', 'wo_request_correction', { reason: '', taskIds: [] })}
    {btn(s === 'Awaiting Review' && can(user.role, 'wo.close'), 'Close job', 'wo_close', { note: '' }, sub?.outcome === 'Verified (demo fixture)')}
    {btn(['Draft', 'Triaged', 'Assigned', 'On Hold'].includes(s) && can(user.role, 'wo.cancel'), 'Cancel job', 'wo_cancel', { reason: '' })}
  </>;
  const base = `work-orders/${w.id}`;
  return (
    <div className="page eq bd">
      <PageTitle icon={<Wrench size={20} strokeWidth={1.5} />} crumbs={<a href="#work-orders/list">← Jobs</a>}
        title={<>{w.id} <StatusCell w={w} /> <PriBadge p={w.priority} /></>}
        sub={<>{w.title} · <a className="chip ref" href={`#equipment/${asset.id}`}>{asset.id}</a> {asset.model} · {siteName(db, w.siteId)} · {w.type}{w.faultId ? <> · <a className="chip ref" href={`#breakdowns/${w.faultId}`}>{w.faultId}</a></> : null}{w.pmInstanceId ? <> · <a className="chip ref" href={`#preventive/occurrences/${w.pmInstanceId}`}>{w.pmInstanceId}</a></> : null}</>} />
      <TabsNav label="Job sections" current={tab ? `${base}/${tab}` : base} primary={6} items={TABS.map(([r, l]) => ({ route: r ? `${base}/${r}` : base, label: l }))} />
      <WoStrip />
      <section className="card" aria-label="Next step">
        <div className="card-h"><span><b>Next:</b> {nextAction(db, w)}</span><span className="sp">{actions}</span></div>
        {hold && <div className="callout warn" style={{ marginTop: 8 }}><b>On hold: {hold.reason}.</b> {hold.note} · owner {who(db, hold.ownerUserId)} · since {fmtDateTime(hold.openedAt)}{hold.nextReviewAt ? ` · review by ${fmtDateTime(hold.nextReviewAt)}` : ''}</div>}
        {s === 'Correction Required' && sub && <div className="callout warn" style={{ marginTop: 8 }}><b>Correction requested.</b> {sub.reason} (reopened: {sub.reopenedTaskIds?.join(', ') || '—'})</div>}
      </section>
      <div style={{ marginTop: 12 }}>
        {tab === '' && <OverviewTab w={w} />}
        {tab === 'tasks' && <TasksTab w={w} />}
        {tab === 'personnel' && <PersonnelTab w={w} />}
        {tab === 'labor' && <LaborTab w={w} />}
        {tab === 'parts' && <PartsTab w={w} act={act} />}
        {tab === 'evidence' && <EvidenceTab w={w} />}
        {tab === 'review' && <ReviewTab w={w} />}
        {tab === 'timeline' && <TimelineTab w={w} />}
        {tab === 'report' && <ReportTab w={w} />}
        {tab === 'ai' && <AiTab w={w} />}
      </div>
    </div>
  );
}

type T = { w: WorkOrder };
function OverviewTab({ w }: T) {
  const db = useDb();
  const asset = db.assets.find((a) => a.id === w.assetId)!;
  const tasks = tasksOf(db, w.id);
  const tpl = templateOf(db, w.templateId);
  return (
    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(320px, 1fr))', gap: 12 }}>
      <section className="card" aria-label="Job facts">
        <div className="facts">
          <Fact l="Priority">{w.priority} · {PRIORITY_LABEL[w.priority]}</Fact>
          <Fact l="Due target">{fmtDateTime(w.dueAt)}{isOverdue(w) ? ' (overdue)' : ''}</Fact>
          {w.slaDueAt && <Fact l="Customer commitment (example)">{fmtDateTime(w.slaDueAt)}</Fact>}
          <Fact l="Technician">{techName(db, w.assignedTechnicianId)}</Fact>
          <Fact l="Source">{w.source ?? 'Manual request'}{w.serviceRequestId ? ` · ${w.serviceRequestId}` : ''}{w.reworkOf ? ` · follow-up of ${w.reworkOf}` : ''}</Fact>
          <Fact l="Template">{tpl ? `${tpl.id} (${tpl.state})` : 'Not bound'}</Fact>
          <Fact l="Tasks">{tasks.filter((t) => t.status === 'Done' || t.status === 'Not applicable').length}/{tasks.length} done</Fact>
          <Fact l="Labor (actual)">{hoursText(laborMinutes(db, w.id))} of {w.estimatedHours} h estimated</Fact>
          <Fact l="Time on hold">{hoursText(holdMinutes(db, w.id))}</Fact>
          <Fact l="Equipment">{asset.availability}</Fact>
          <Fact l="Created">{fmtDateTime(w.createdAt)} · {who(db, w.createdBy)} · {w.origin}</Fact>
        </div>
      </section>
      <section className="card" aria-label="Scope">
        <div className="card-h"><h2>Request and approved scope</h2></div>
        <p style={{ margin: '4px 0' }}><span className="faint">Reported:</span> {w.originalReport ?? w.title}</p>
        <p style={{ margin: '4px 0' }}><span className="faint">Scope:</span> {w.scope ?? w.description}</p>
        {w.distinctScopeReason && <p className="faint" style={{ fontSize: 12 }}>Distinct from an existing job: {w.distinctScopeReason}</p>}
        {w.status === 'In Progress' && submissionGaps(db, w).length > 0 && <div className="callout"><b>Before submitting:</b><ul className="blist">{submissionGaps(db, w).map((g) => <li key={g}>{g}</li>)}</ul></div>}
      </section>
    </div>
  );
}

function useRun() {
  const { toast } = useApp();
  return (f: () => unknown, ok: string) => { try { f(); toast('ok', ok); return true; } catch (e) { toast('err', errText(e)); return false; } };
}

function TasksTab({ w }: T) {
  const db = useDb();
  const { user } = useApp();
  const run = useRun();
  const [note, setNote] = useState<Record<string, string>>({});
  const live = can(user.role, 'wo.execute') && ownsJob(user, w) && ['In Progress', 'Correction Required'].includes(w.status);
  const tasks = tasksOf(db, w.id);
  return (
    <section className="card" aria-label="Tasks">
      <div className="card-h"><h2>Tasks from {w.templateId ?? 'no template'}</h2>{!live && <span className="sp faint" style={{ fontSize: 12 }}>{w.status === 'Assigned' ? 'Start work to record outcomes.' : 'Read only in this state or role.'}</span>}</div>
      {tasks.length ? <div className="tbl-wrap"><table className="tbl"><thead><tr><th>#</th><th>Task</th><th>Rule</th><th>Status</th><th>Evidence</th><th>Outcome</th></tr></thead><tbody>
        {tasks.map((t) => {
          const ev = evidenceOf(db, w.id).filter((e) => e.taskId === t.id);
          const open = t.status === 'Open' || t.status === 'Reopened';
          return <tr key={t.id}>
            <td className="mono">{t.order}</td>
            <td>{t.label}{t.note && <div className="faint" style={{ fontSize: 11 }}>{t.note}</div>}</td>
            <td style={{ fontSize: 12 }}>{t.required ? 'Required' : 'Optional'}{t.evidenceRequired ? ' · evidence' : ''}</td>
            <td><span className={`badge ${t.status === 'Done' ? 'st-Available' : t.status === 'Reopened' ? 'sev-High' : 'sev-Low'}`}>{t.status}</span>{t.completedAt && <div className="faint" style={{ fontSize: 11 }}>{who(db, t.completedBy)} · {fmtDateTime(t.completedAt)}</div>}</td>
            <td style={{ fontSize: 12 }}>{ev.length ? ev.map((e) => e.id).join(', ') : t.evidenceRequired ? <span className="err-t">Missing</span> : '—'}</td>
            <td>{live && open ? <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
              <input className="input" style={{ maxWidth: 160 }} aria-label={`Note for ${t.label}`} placeholder="Note" value={note[t.id] ?? ''} onChange={(e) => setNote({ ...note, [t.id]: e.target.value })} />
              <button className="btn sm" onClick={() => run(() => completeTask(user, w.id, t.id, 'Done', note[t.id]), `${t.label}: done`)}>Done</button>
              <button className="btn sm ghost" onClick={() => run(() => completeTask(user, w.id, t.id, 'Not applicable', note[t.id]), `${t.label}: not applicable`)}>N/A</button>
            </div> : null}</td>
          </tr>;
        })}
      </tbody></table></div> : <Empty>No tasks yet. Triage binds an approved template, which creates the task list.</Empty>}
    </section>
  );
}

function PersonnelTab({ w }: T) {
  const db = useDb();
  const cands = candidatesFor(db, w);
  return (
    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(320px, 1fr))', gap: 12 }}>
      <section className="card" aria-label="Assignment history">
        <div className="card-h"><h2>Assignment history</h2></div>
        {(w.assignmentHistory ?? []).length ? <ul className="blist">{w.assignmentHistory!.map((a, k) => <li key={k}>{fmtDateTime(a.at)} · {techName(db, a.technicianId)} by {who(db, a.by)}{a.reason ? ` · ${a.reason}` : ''}</li>)}</ul> : <Empty>Not assigned yet.</Empty>}
      </section>
      <section className="card" aria-label="Eligible technicians">
        <div className="card-h"><h2>Eligibility</h2><span className="faint" style={{ fontSize: 12 }}>Site, skill, shift and certification (M07 owns rosters)</span></div>
        <ul className="blist">{cands.slice(0, 8).map((c) => <li key={c.tech.id}>{c.eligible ? '✓' : '✕'} {c.tech.name} · {c.eligible ? `${c.bookedMinutes}/${c.capacityMinutes} min booked${c.warnings.length ? ` · ${c.warnings.join('; ')}` : ''}` : c.reasons.join('; ')}</li>)}</ul>
      </section>
    </div>
  );
}

function LaborTab({ w }: T) {
  const db = useDb();
  const { user } = useApp();
  const run = useRun();
  const [start, setStart] = useState(toLocal(nowMs() - 60 * MIN));
  const [end, setEnd] = useState(toLocal(nowMs()));
  const [category, setCat] = useState<WOLaborCategory>('Repair');
  const [note, setNote] = useState('');
  const [fix, setFix] = useState<{ id: string; start: string; end: string; reason: string } | null>(null);
  const live = can(user.role, 'wo.execute') && ownsJob(user, w) && ['In Progress', 'On Hold', 'Correction Required'].includes(w.status);
  const all = db.woLabor.filter((l) => l.workOrderId === w.id).sort((a, b) => ms(a.start) - ms(b.start));
  return (
    <section className="card" aria-label="Labor">
      <div className="card-h"><h2>Actual labor</h2><span className="sp faint" style={{ fontSize: 12 }}>{hoursText(laborMinutes(db, w.id))} valid · estimate {w.estimatedHours} h (planning only)</span></div>
      {all.length ? <div className="tbl-wrap"><table className="tbl"><thead><tr><th>Entry</th><th>Technician</th><th>Interval</th><th>Minutes</th><th>Category</th><th>Status</th><th></th></tr></thead><tbody>
        {all.map((l) => <tr key={l.id} className={l.status === 'Superseded' ? 'dim' : ''}>
          <td className="mono">{l.id}</td><td>{techName(db, l.technicianId)}</td><td>{fmtDateTime(l.start)} → {fmtDateTime(l.end)}</td><td className="mono">{l.minutes}</td><td>{l.category}</td>
          <td>{l.status}{l.correctionOf && <div className="faint" style={{ fontSize: 11 }}>Corrects {l.correctionOf}: {l.correctionReason}</div>}</td>
          <td>{live && l.status === 'Valid' && <button className="btn sm ghost" onClick={() => setFix({ id: l.id, start: toLocal(ms(l.start)), end: toLocal(ms(l.end)), reason: '' })}>Correct</button>}</td>
        </tr>)}
      </tbody></table></div> : <Empty>No labor recorded.</Empty>}
      {fix && <div className="callout" style={{ marginTop: 8 }}><b>Correct {fix.id}.</b> The original stays on record as superseded.
        <div className="form-grid" style={{ marginTop: 6 }}>
          <label>Start<input className="input" type="datetime-local" value={fix.start} onChange={(e) => setFix({ ...fix, start: e.target.value })} /></label>
          <label>End<input className="input" type="datetime-local" value={fix.end} onChange={(e) => setFix({ ...fix, end: e.target.value })} /></label>
          <label className="full">Reason (required)<input className="input" value={fix.reason} onChange={(e) => setFix({ ...fix, reason: e.target.value })} /></label>
        </div>
        <div style={{ display: 'flex', gap: 6, marginTop: 6 }}><button className="btn sm primary" onClick={() => run(() => correctLabor(user, fix.id, { start: fromLocal(fix.start), end: fromLocal(fix.end), reason: fix.reason }), 'Labor corrected') && setFix(null)}>Save correction</button><button className="btn sm" onClick={() => setFix(null)}>Cancel</button></div>
      </div>}
      {live && <div style={{ marginTop: 12 }}>
        <div className="section-l">Record time worked (Riyadh time)</div>
        <div className="form-grid" style={{ marginTop: 8 }}>
          <label>Start<input className="input" type="datetime-local" value={start} onChange={(e) => setStart(e.target.value)} /></label>
          <label>End<input className="input" type="datetime-local" value={end} onChange={(e) => setEnd(e.target.value)} /></label>
          <label>Category<select className="select" value={category} onChange={(e) => setCat(e.target.value as WOLaborCategory)}>{['Repair', 'Diagnosis', 'Travel', 'Waiting'].map((c) => <option key={c}>{c}</option>)}</select></label>
          <label>Note<input className="input" value={note} onChange={(e) => setNote(e.target.value)} /></label>
        </div>
        <button className="btn primary" style={{ marginTop: 8 }} onClick={() => run(() => logLabor(user, w.id, { start: fromLocal(start), end: fromLocal(end), category, note }), 'Labor recorded') && setNote('')}>Add labor entry</button>
        <span className="faint" style={{ fontSize: 12, marginInlineStart: 8 }}>Rejected if it overlaps your other entries, is in the future, or exceeds 12 h.</span>
      </div>}
    </section>
  );
}

function PartsTab({ w, act }: T & { act: (a: ActionType, t: string, p?: Record<string, unknown>, target?: { kind: 'workOrder' | 'partRequest'; id: string }) => void }) {
  const db = useDb();
  const { user } = useApp();
  const reqs = partsOf(db, w.id);
  const store = can(user.role, 'wo.parts.fulfil');
  return (
    <section className="card" aria-label="Parts">
      <div className="card-h"><h2>Part requests</h2><span className="chip sim">M09 fixture for stores decisions</span></div>
      {reqs.length ? <div className="tbl-wrap"><table className="tbl"><thead><tr><th>Request</th><th>Part</th><th>Qty</th><th>Status</th><th>Stock at job site</th><th>Requested</th><th></th></tr></thead><tbody>
        {reqs.map((r) => { const p = db.parts.find((x) => x.id === r.partId); const st = db.stock.find((x) => x.partId === r.partId && x.siteId === r.siteId); const open = ['Requested', 'Short'].includes(r.status); return <tr key={r.id}>
          <td className="mono">{r.id}</td><td>{p?.partNumber} · {p?.name}</td><td className="mono">{r.qty}</td><td><span className={`badge ${open ? 'sev-High' : 'st-Available'}`}>{r.status}</span>{r.fixtureNote && <div className="faint" style={{ fontSize: 11 }}>{r.fixtureNote}</div>}</td>
          <td className="mono">{st ? `${st.onHand - st.reserved} free / ${st.onHand}` : '0'}</td><td style={{ fontSize: 12 }}>{fmtDateTime(r.requestedAt)} · {who(db, r.requestedBy)}</td>
          <td>{store && open && <div style={{ display: 'flex', gap: 4 }}>
            <button className="btn sm" onClick={() => act('wo_fulfil_part', 'Reserve', { mode: 'reserve' }, { kind: 'partRequest', id: r.id })}>Reserve</button>
            <button className="btn sm" onClick={() => act('wo_fulfil_part', 'Transfer', { mode: 'transfer', fromSiteId: '' }, { kind: 'partRequest', id: r.id })}>Transfer</button>
            {r.status === 'Requested' && <button className="btn sm ghost" onClick={() => act('wo_fulfil_part', 'Confirm short', { mode: 'short' }, { kind: 'partRequest', id: r.id })}>Short</button>}
          </div>}</td>
        </tr>; })}
      </tbody></table></div> : <Empty>No parts requested. A request never changes stock; stores decide reservations and transfers.</Empty>}
    </section>
  );
}

const EV_KINDS: WOEvidence['kind'][] = ['Note', 'Measurement', 'Photo (synthetic demo)', 'Voice note (manual transcript)'];
function EvidenceTab({ w }: T) {
  const db = useDb();
  const { user } = useApp();
  const run = useRun();
  const [kind, setKind] = useState<WOEvidence['kind']>('Measurement');
  const [label, setLabel] = useState('');
  const [text, setText] = useState('');
  const [taskId, setTask] = useState('');
  const live = can(user.role, 'wo.execute') && ownsJob(user, w) && ['In Progress', 'On Hold', 'Correction Required'].includes(w.status);
  const ev = evidenceOf(db, w.id);
  return (
    <section className="card" aria-label="Evidence">
      <div className="card-h"><h2>Evidence</h2><span className="chip sim">Synthetic demo items; no real uploads</span></div>
      {ev.length ? <ul className="blist">{ev.map((e) => <li key={e.id}><span><b className="mono">{e.id}</b> {e.kind} · {e.label}{e.taskId ? ` · task ${tasksOf(db, w.id).find((t) => t.id === e.taskId)?.label ?? e.taskId}` : ''}{e.text ? <div className="faint" style={{ fontSize: 12 }}>{e.text}</div> : null}<div className="faint" style={{ fontSize: 11 }}>{who(db, e.authorId)} · {fmtDateTime(e.at)}</div></span></li>)}</ul> : <Empty>No evidence yet.</Empty>}
      {live && <div style={{ marginTop: 12 }}>
        <div className="section-l">Add evidence</div>
        <div className="form-grid" style={{ marginTop: 8 }}>
          <label>Kind<select className="select" value={kind} onChange={(e) => setKind(e.target.value as WOEvidence['kind'])}>{EV_KINDS.map((k) => <option key={k}>{k}</option>)}</select></label>
          <label>For task<select className="select" value={taskId} onChange={(e) => setTask(e.target.value)}><option value="">Job level</option>{tasksOf(db, w.id).map((t) => <option key={t.id} value={t.id}>{t.label}</option>)}</select></label>
          <label className="full">Label<input className="input" value={label} onChange={(e) => setLabel(e.target.value)} placeholder="e.g. Output voltage under load" /></label>
          <label className="full">{kind === 'Voice note (manual transcript)' ? 'Transcript (typed by you)' : kind === 'Photo (synthetic demo)' ? 'Caption (optional)' : 'Text or reading'}<input className="input" value={text} onChange={(e) => setText(e.target.value)} placeholder={kind === 'Measurement' ? 'e.g. 115 V AC, 400 Hz, stable at 80 kVA' : ''} /></label>
        </div>
        <button className="btn primary" style={{ marginTop: 8 }} onClick={() => run(() => recordEvidence(user, w.id, { kind, label, text: text || undefined, taskId: taskId || undefined }), 'Evidence attached') && (setLabel(''), setText(''))}>Attach</button>
      </div>}
    </section>
  );
}

function ReviewTab({ w }: T) {
  const db = useDb();
  const subs = db.woSubmissions.filter((s) => s.workOrderId === w.id).sort((a, b) => b.version - a.version);
  const rv = reviewOf(db, w.id);
  const gaps = w.status === 'Awaiting Review' ? closureGaps(db, w) : [];
  return (
    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(320px, 1fr))', gap: 12 }}>
      <section className="card" aria-label="Submissions">
        <div className="card-h"><h2>Submissions</h2></div>
        {subs.length ? <ul className="blist">{subs.map((s) => <li key={s.id}><span><b>v{s.version}</b> · {fmtDateTime(s.submittedAt)} by {who(db, s.submittedBy)} · {s.tasksDone}/{s.tasksRequired} required tasks · {s.evidenceIds.length} evidence · {hoursText(s.laborMinutes)}
          <div><span className={`badge ${s.outcome === 'Verified (demo fixture)' ? 'st-Available' : s.outcome === 'Pending' ? 'sev-Medium' : 'sev-High'}`}>{s.outcome}</span> {s.decidedBy && <span className="faint" style={{ fontSize: 12 }}>{who(db, s.decidedBy)} · {fmtDateTime(s.decidedAt)}{s.reason ? ` · ${s.reason}` : ''}{s.verificationRef ? ` · ${s.verificationRef}` : ''}</span>}</div></span></li>)}</ul> : <Empty>Not submitted yet.</Empty>}
      </section>
      <section className="card" aria-label="Closure">
        <div className="card-h"><h2>Review and closure</h2></div>
        <p style={{ margin: 0 }}>Quality review: {rv ? `${rv.id} · ${rv.status}` : 'none'}</p>
        {w.closure ? <div className="callout ok" style={{ marginTop: 8 }}>Closed {fmtDateTime(w.closure.at)} by {who(db, w.closure.by)} · {w.closure.reviewRef}{w.closure.note ? ` · ${w.closure.note}` : ''}</div>
          : w.status === 'Awaiting Review' ? (gaps.length ? <div className="callout warn" style={{ marginTop: 8 }}><b>Closure blocked:</b><ul className="blist">{gaps.map((g) => <li key={g}>{g}</li>)}</ul></div> : <div className="callout ok" style={{ marginTop: 8 }}>Ready for administrative closure.</div>) : null}
        <p className="faint" style={{ fontSize: 12 }}>Closure is administrative. It never sets the equipment to Available; release happens only through the authorized M08 workflow. Verified references here are labeled demo fixtures.</p>
      </section>
    </div>
  );
}

function TimelineTab({ w }: T) {
  const db = useDb();
  const rows = [
    ...w.history.map((h) => ({ at: h.at, text: `${h.from ?? 'created'} → ${h.to}${h.note ? `: ${h.note}` : ''}`, by: h.by, via: 'Status' })),
    ...db.audit.filter((a) => a.entityId === w.id || a.detail.includes(w.id)).map((a) => ({ at: a.at, text: `${a.action}: ${a.detail}${a.outcome && a.outcome !== 'success' ? ` (${a.outcome})` : ''}`, by: a.actorUserId, via: a.via })),
    ...db.woHolds.filter((h) => h.workOrderId === w.id).flatMap((h) => [{ at: h.openedAt, text: `Hold ${h.id} opened: ${h.reason}`, by: h.ownerUserId, via: 'Hold' }, ...(h.resolvedAt ? [{ at: h.resolvedAt, text: `Hold ${h.id} resolved: ${h.resolution ?? ''}`, by: h.ownerUserId, via: 'Hold' }] : [])]),
  ].sort((a, b) => ms(a.at) - ms(b.at));
  return (
    <section className="card" aria-label="Timeline">
      <div className="card-h"><h2>Timeline and audit</h2><span className="sp faint" style={{ fontSize: 12 }}>{rows.length} events · append-only</span></div>
      <ul className="blist">{rows.map((r, k) => <li key={k}><span><span className="mono faint">{fmtDateTime(r.at)}</span> · {r.text} <span className="faint">({who(db, r.by)} · {r.via})</span></span></li>)}</ul>
    </section>
  );
}

function ReportTab({ w }: T) {
  const db = useDb();
  const { user } = useApp();
  const [aud, setAud] = useState<'internal' | 'customer'>(user.role === 'customer' ? 'customer' : 'internal');
  const r = serviceReportDraft(db, w, aud);
  const download = () => { const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([r.text], { type: 'text/plain' })); a.download = `${w.id}-${aud}-report-draft.txt`; a.click(); URL.revokeObjectURL(a.href); };
  return (
    <section className="card" aria-label="Report draft">
      <div className="card-h"><h2>{r.title}</h2><span className={`badge ${r.status === 'Draft' ? 'sev-Medium' : 'st-Available'}`}>{r.status}</span>
        <span className="sp">{user.role !== 'customer' && <select className="select" aria-label="Audience" value={aud} onChange={(e) => setAud(e.target.value as 'internal' | 'customer')}><option value="internal">Internal</option><option value="customer">Customer-safe</option></select>}<button className="btn" onClick={download}><Download size={15} />Download draft</button></span></div>
      <pre style={{ whiteSpace: 'pre-wrap', fontSize: 12.5, background: 'var(--bg-hover)', padding: 12, borderRadius: 6 }}>{r.text}</pre>
      <p className="faint" style={{ fontSize: 12 }}>Built only from recorded tasks, parts, labor, evidence and review status. Nothing is sent; customer communication is M11.</p>
    </section>
  );
}

function AiTab({ w }: T) {
  const { openDrawer } = useApp();
  const qs = [
    w.status === 'On Hold' ? `What is blocking ${w.id} and how can it be unblocked?` : `What is the next step for ${w.id}?`,
    `Is the evidence for ${w.id} complete?`,
    `Draft the service report for ${w.id}`,
  ];
  return (
    <section className="card" aria-label="AI assistant">
      <div className="card-h"><h2>Ask about this job</h2><span className="chip sim"><Sparkles size={11} />Simulated AI</span></div>
      <p className="muted" style={{ marginTop: 0 }}>Answers come from this job's record and approved KB-WO-008 guidance through scoped MCP tools. Suggestions open the same preview and checks as the buttons above; nothing is changed without your confirmation.</p>
      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>{qs.map((q) => <button key={q} className="btn" onClick={() => openDrawer({ type: 'copilot', question: q })}>{q}</button>)}</div>
      <p className="faint" style={{ fontSize: 12 }}>MCP tools used: get_job_context, get_job_evidence, get_job_parts, query_job_knowledge, draft_service_report. Every call is logged in Activity & audit.</p>
    </section>
  );
}
