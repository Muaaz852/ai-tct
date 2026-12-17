import { AlertTriangle, Camera, CheckCircle2, Mic, QrCode, Square } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { fmtDateTime, fmtTime, HOUR, MIN, ms, nowMs } from '../../../domain/clock';
import { lastAccepted, modelOf } from '../../../domain/equipment';
import { assetMatch, myJobs, SAMPLE_TRANSCRIPTS, structureNote, todayView, translateDraft, type JobFilter, type VoiceDraft } from '../../../domain/mobile';
import { can } from '../../../domain/rbac';
import type { ActionType, InspectionResult, WorkOrder } from '../../../domain/types';
import { inspectionFor, inspectionGaps, templateFor, templateOf } from '../../../domain/quality';
import { evidenceOf, laborOf, latestSubmission, nextAction, openHold, partsOf, submissionGaps, tasksOf } from '../../../domain/workorders';
import { lookupAsset } from '../../../services/equipment';
import { capture, type OpKind } from '../../../services/mobile';
import { ownsJob, type WOLaborCategory } from '../../../services/workorders';
import { useApp, useDb } from '../../app-state';
import { AvailabilityBadge, Empty, WOBadge } from '../../components/primitives';
import { Chips, errMsg, go, JobCard, MobileFrame, useLocal } from './common';

const toLocal = (t: number) => new Date(t + 3 * HOUR).toISOString().slice(0, 16);
const fromLocal = (v: string) => new Date(`${v}:00+03:00`).toISOString();

// ---------- S01 Today ----------
export function MobToday() {
  const db = useDb();
  const { user, requestAction } = useApp();
  const l = useLocal(user.id);
  const t = todayView(db, user);
  const ack = (slotId: string, woId: string) => {
    if (!l.offline) return requestAction({ title: `Acknowledge ${woId} slot`, input: { actionType: 'schedule_ack', target: { kind: 'planSlot', id: slotId }, params: { kind: 'Acknowledged' } } });
    capture(user, 'ack', woId, `Acknowledge ${woId} slot`, { slotId, kind: 'Acknowledged' });
  };
  if (!t.tech) return <MobileFrame title="Today" section=""><Empty>No technician profile is linked to this demo user.</Empty></MobileFrame>;
  return (
    <MobileFrame title={`${t.jobs.length} open job${t.jobs.length === 1 ? '' : 's'} today`} section="">
      <section className="card" aria-label="My shift">
        <div className="faint" style={{ fontSize: 12 }}>My confirmed shift (M06 roster)</div>
        {t.shifts.length ? t.shifts.map((s) => <div key={s.start} style={{ fontSize: 15 }}>{fmtDateTime(s.start)}–{fmtTime(s.end)}{s.breaks.length ? <span className="faint" style={{ fontSize: 12 }}> · break {s.breaks.map((b) => `${fmtTime(b.start)}–${fmtTime(b.end)}`).join(', ')}</span> : null}</div>) : <div>No rostered shift.</div>}
      </section>
      {t.next && <section className="card" aria-label="Next job">
        <div className="faint" style={{ fontSize: 12 }}>Next confirmed job</div>
        <JobCard w={t.next.w} slot={t.next.slot} />
      </section>}
      {t.unacked.length > 0 && <section className="card" aria-label="Schedule to acknowledge">
        <b>Acknowledge your schedule ({t.unacked.length})</b>
        <p className="faint" style={{ fontSize: 12, margin: '4px 0 8px' }}>Acknowledging confirms you have seen the slot. It does not start the job.</p>
        {t.unacked.map(({ w, slot }) => <div key={w.id} style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 6 }}><span className="mono">{w.id}</span><span className="faint" style={{ fontSize: 12 }}>{fmtTime(slot!.start)}–{fmtTime(slot!.end)}</span><button className="btn sm primary" style={{ marginInlineStart: 'auto' }} onClick={() => ack(slot!.id, w.id)}>Acknowledge</button></div>)}
      </section>}
      {[['Corrections requested', t.corrections, 'warn'], ['Blocked / on hold', t.blocked, 'warn'], ['Ready to submit', t.readyToSubmit, 'ok'], ['In progress', t.inProgress.filter((j) => !t.readyToSubmit.includes(j)), '']].map(([label, rows, tone]) => (rows as typeof t.jobs).length > 0 && (
        <section key={label as string} className={`callout ${tone}`} aria-label={label as string}><b>{label as string}</b>
          <div style={{ display: 'grid', gap: 6, marginTop: 6 }}>{(rows as typeof t.jobs).map(({ w, slot }) => <JobCard key={w.id} w={w} slot={slot} extra={<span className="s">{nextAction(db, w)}</span>} />)}</div>
        </section>))}
      <a className="mob-card" href={go('more')}><span className="t">Notifications</span><span className="s">{t.unread} unread · {l.ops.filter((o) => o.status === 'Queued').length} queued offline</span></a>
      <p className="faint" style={{ fontSize: 11.5 }}>Planned slots come from M06 and are not actual labor. Actual time is recorded on each job.</p>
    </MobileFrame>
  );
}

// ---------- S02 My jobs ----------
export function MobJobs() {
  const db = useDb();
  const { user } = useApp();
  const [f, setF] = useState<JobFilter>(() => (sessionStorage.getItem('m07:filter') as JobFilter) || (user.role === 'technician' ? 'today' : 'all'));
  const [q, setQ] = useState(() => sessionStorage.getItem('m07:q') ?? '');
  useEffect(() => { sessionStorage.setItem('m07:filter', f); sessionStorage.setItem('m07:q', q); }, [f, q]);
  const rows = myJobs(db, user, f, q);
  return (
    <MobileFrame title={user.role === 'technician' ? 'My jobs' : 'Site jobs'} section="jobs">
      <input className="input" type="search" placeholder="Search job or asset ID" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search jobs" />
      <Chips label="Job filter" value={f} onChange={setF} options={[['today', 'Today'], ['upcoming', 'Upcoming'], ['active', 'In progress'], ['on_hold', 'On hold'], ['review', 'Awaiting review'], ['closed', 'Closed'], ['all', 'All']]} />
      {rows.length ? rows.map(({ w, slot }) => <JobCard key={w.id} w={w} slot={slot} />) : <Empty>{q ? 'No job matches this search.' : 'No jobs in this view.'}</Empty>}
    </MobileFrame>
  );
}

// ---------- S04 Job detail (+ S05, S06, S08, S09, S10, S11 sections) ----------
const SECTIONS = [['', 'Overview'], ['tasks', 'Tasks'], ['inspect', 'Inspection'], ['evidence', 'Evidence'], ['notes', 'Voice & notes'], ['time', 'Time & parts'], ['submit', 'Submit']] as const;
export function MobJob({ id, section = '' }: { id: string; section?: string }) {
  const db = useDb();
  const { user } = useApp();
  const w = db.workOrders.find((x) => x.id === id);
  const visible = w && user.role !== 'customer' && (user.role === 'technician' ? w.assignedTechnicianId === user.technicianId : (user.siteScope === 'all' || user.siteScope.includes(w.siteId)));
  if (!w || !visible) return <MobileFrame title="Job not available" section="jobs"><div className="callout err" role="alert">{id} is not assigned to you or is outside your scope. Nothing about it is shown. If it was reassigned, any unsent drafts stay in More → Sync for review.</div></MobileFrame>;
  return (
    <MobileFrame title={`${w.id} · ${w.assetId}`} section="jobs">
      <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}><WOBadge s={w.status} /><span className="badge">{w.priority}</span><span className="faint" style={{ fontSize: 12 }}>v{w.version} · {w.type}</span></div>
      <Chips label="Job sections" value={section} onChange={(v) => { location.hash = go(`jobs/${w.id}${v ? `/${v}` : ''}`).slice(1); }} options={SECTIONS.map(([a, b]) => [a, b]) as [string, string][]} />
      {section === '' && <JobOverview w={w} />}
      {section === 'tasks' && <JobTasks w={w} />}
      {section === 'inspect' && <JobInspection w={w} />}
      {section === 'evidence' && <JobEvidence w={w} />}
      {section === 'notes' && <JobNotes w={w} />}
      {section === 'time' && <JobTimeParts w={w} />}
      {section === 'submit' && <JobSubmit w={w} />}
    </MobileFrame>
  );
}

function useCapture(w: WorkOrder) {
  const { user, toast } = useApp();
  return (kind: OpKind, label: string, payload: Record<string, unknown>, after?: () => void) => {
    try {
      const op = capture(user, kind, w.id, label, payload);
      toast(op.status === 'Confirmed' ? 'ok' : op.status === 'Upload failed' ? 'err' : 'info', op.status === 'Confirmed' ? `Saved: ${op.receipt}` : op.status === 'Upload failed' ? op.reason! : 'Saved on this device only (queued). Not sent until you sync.');
      after?.();
    } catch (e) { toast('err', errMsg(e)); }
  };
}

function JobOverview({ w }: { w: WorkOrder }) {
  const db = useDb();
  const { user, requestAction } = useApp();
  const l = useLocal(user.id);
  const slot = db.planSlots.find((s) => s.workOrderId === w.id && s.status === 'Published');
  const hold = openHold(db, w.id);
  const sub = latestSubmission(db, w.id);
  const mine = ownsJob(user, w);
  const sup = db.users.find((u) => u.role === 'supervisor' && (u.siteScope as string[]).includes(w.siteId));
  const act = (a: ActionType, title: string, params?: Record<string, unknown>) => requestAction({ title: `${w.id} · ${title}`, input: { actionType: a, target: { kind: 'workOrder', id: w.id }, params } });
  const s = w.status;
  const exec = can(user.role, 'wo.execute') && mine;
  return <>
    <section className="card" aria-label="Job summary">
      <b>{w.title}</b>
      <div className="faint" style={{ fontSize: 12.5, marginTop: 4 }}>Asset <a href={go(`assets/${w.assetId}`)}>{w.assetId}</a> · planned {slot ? `${fmtTime(slot.start)}–${fmtTime(slot.end)}` : 'not scheduled'} · due {w.dueAt ? fmtDateTime(w.dueAt) : '—'} · supervisor {sup?.name ?? '—'}</div>
      {w.scope && <p style={{ fontSize: 13, margin: '8px 0 0' }}>{w.scope}</p>}
      <div className="faint" style={{ fontSize: 12, marginTop: 6 }}>{[w.faultId && `Incident ${w.faultId}`, w.pmInstanceId && `PM occurrence ${w.pmInstanceId}`, `Template ${w.templateId}`].filter(Boolean).join(' · ')}</div>
    </section>
    <section className="card" aria-label="Next step">
      <div><b>Next:</b> {nextAction(db, w)}</div>
      {hold && <div className="callout warn" style={{ marginTop: 8 }}><b>On hold: {hold.reason}.</b> {hold.note}</div>}
      {s === 'Correction Required' && sub && <div className="callout warn" style={{ marginTop: 8 }}><b>Correction requested (v{sub.version} kept).</b> {sub.reason} · reopened {sub.reopenedTaskIds?.join(', ')}</div>}
      {l.offline && <div className="callout" style={{ marginTop: 8 }}>Offline: state changes (start, hold, resume, submit) need a connection. You can still record tasks, notes, photos, time and meter readings as queued drafts.</div>}
      <div className="mob-actions" style={{ marginTop: 10 }}>
        <a className="btn full" href={`${go('scan')}?job=${w.id}`}><QrCode size={16} /> Confirm equipment by scan or code</a>
        {exec && ['Assigned', 'Correction Required'].includes(s) && <button className="btn primary full" disabled={l.offline} onClick={() => act('wo_start', s === 'Assigned' ? 'Start work' : 'Restart for corrections')}>{s === 'Assigned' ? 'Start work' : 'Restart for corrections'}</button>}
        {exec && ['Assigned', 'In Progress'].includes(s) && <button className="btn" disabled={l.offline} onClick={() => act('wo_hold', 'Put on hold', { reason: '', note: '', ownerUserId: sup?.id })}>Hold…</button>}
        {exec && s === 'On Hold' && <button className="btn primary" disabled={l.offline} onClick={() => act('wo_resume', 'Resume', { resolution: '' })}>Resume…</button>}
        {can(user.role, 'wo.parts.request') && mine && ['Assigned', 'In Progress', 'On Hold', 'Correction Required'].includes(s) && <button className="btn" disabled={l.offline} onClick={() => act('wo_part_request', 'Request part', { partId: '', qty: 1 })}>Request part…</button>}
        {exec && s === 'In Progress' && <a className="btn primary full" href={go(`jobs/${w.id}/submit`)}>Review and submit</a>}
      </div>
      <p className="faint" style={{ fontSize: 11.5, marginTop: 8 }}>There is no release button. Inspection and equipment release are done by an authorized reviewer in M08.</p>
    </section>
  </>;
}

function JobTasks({ w }: { w: WorkOrder }) {
  const db = useDb();
  const { user } = useApp();
  const save = useCapture(w);
  const [open, setOpen] = useState<string | null>(null);
  const [outcome, setOutcome] = useState<'' | 'Done' | 'Not applicable'>('');
  const [note, setNote] = useState('');
  const tasks = tasksOf(db, w.id);
  const ev = evidenceOf(db, w.id);
  const req = tasks.filter((t) => t.required);
  const done = req.filter((t) => t.status === 'Done' || t.status === 'Not applicable').length;
  const editable = ownsJob(user, w) && ['In Progress', 'Correction Required'].includes(w.status);
  return <>
    <div className="card"><b>{done} of {req.length} required items recorded</b><div className="faint" style={{ fontSize: 12 }}>Template {w.templateId}. Recorded is not the same as technically passed or released.</div></div>
    {!editable && <div className="callout">{w.status === 'Assigned' ? 'Start the job to record task outcomes.' : `Tasks are read-only while the job is ${w.status}.`}</div>}
    {tasks.map((t) => {
      const hasEv = ev.some((e) => e.taskId === t.id);
      return <section key={t.id} className="card" aria-label={t.label}>
        <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}><span className="mono faint" style={{ fontSize: 11 }}>{t.id}</span><span className={`badge ${t.status === 'Done' ? 'st-Available' : t.status === 'Reopened' ? 'sev-High' : ''}`}>{t.status}</span>{t.required ? <span className="badge">Required</span> : <span className="badge sev-Low">Optional</span>}{t.evidenceRequired && <span className={`badge ${hasEv ? 'st-Available' : 'sev-Medium'}`}>{hasEv ? 'Evidence attached' : 'Evidence required'}</span>}</div>
        <div style={{ marginTop: 6 }}>{t.label}</div>
        {t.note && <div className="faint" style={{ fontSize: 12 }}>Note: {t.note}{t.completedAt ? ` · ${fmtDateTime(t.completedAt)}` : ''}</div>}
        {editable && t.status !== 'Done' && t.status !== 'Not applicable' && (open === t.id ? <form style={{ display: 'grid', gap: 8, marginTop: 8 }} onSubmit={(e) => { e.preventDefault(); save('task', `${t.id} ${outcome}`, { taskId: t.id, outcome, note }, () => { setOpen(null); setOutcome(''); setNote(''); }); }}>
          <Chips label="Outcome" value={outcome} onChange={setOutcome} options={[['Done', 'Done (recorded)'], ['Not applicable', 'Not applicable']]} />
          <textarea className="input" rows={2} placeholder={outcome === 'Not applicable' ? 'Reason it does not apply (required)' : 'What you observed or did (optional)'} value={note} onChange={(e) => setNote(e.target.value)} aria-label="Task note" />
          {t.evidenceRequired && !hasEv && outcome === 'Done' && <div className="callout warn">This item needs evidence. Add it under Evidence or submission will be blocked.</div>}
          <div className="mob-actions"><button className="btn primary" disabled={!outcome || (outcome === 'Not applicable' && note.trim().length < 5)}>Save outcome</button><button type="button" className="btn" onClick={() => setOpen(null)}>Cancel</button></div>
        </form> : <button className="btn sm" style={{ marginTop: 8 }} onClick={() => { setOpen(t.id); setOutcome(''); setNote(''); }}>Record outcome…</button>)}
      </section>;
    })}
    {!tasks.length && <Empty>No approved task list is bound to this job.</Empty>}
    <p className="faint" style={{ fontSize: 11.5 }}>Items come from the approved template only. Nothing is pre-filled or completed by AI.</p>
  </>;
}

/** S04 (M08): inspection checklist on the phone. Explicit outcomes only; nothing defaults to a pass. */
function JobInspection({ w }: { w: WorkOrder }) {
  const db = useDb();
  const { user } = useApp();
  const save = useCapture(w);
  const [open, setOpen] = useState<string | null>(null);
  const [outcome, setOutcome] = useState<'' | InspectionResult['outcome']>('');
  const [note, setNote] = useState('');
  const [evid, setEvid] = useState('');
  const ins = inspectionFor(db, w.id);
  const tpl = ins ? templateOf(db, ins) : templateFor(db, db.assets.find((a) => a.id === w.assetId));
  const ev = evidenceOf(db, w.id);
  const editable = ownsJob(user, w) && w.status === 'In Progress';
  const gaps = ins ? inspectionGaps(db, ins) : [];
  const findings = db.qFindings.filter((f) => f.workOrderId === w.id && f.status === 'Open');
  if (!tpl) return <div className="callout warn">No approved inspection template applies to this equipment type. Submission is blocked until Quality approves one (owner: Quality).</div>;
  return <>
    <div className="card"><b>{tpl.id} rev {tpl.revision}</b> <span className="badge sim">Approved for demo</span><div className="faint" style={{ fontSize: 12 }}>Source {tpl.sourceRef}. Generic demo items with no numeric limits. Recorded is not a pass, acceptance or release.</div>
      {ins && <div style={{ fontSize: 12, marginTop: 4 }} className={gaps.length ? 'err-t' : ''}>{gaps.length ? `${gaps.length} item(s) still needed: ${gaps.join('; ')}` : 'All required items recorded'}</div>}</div>
    {findings.map((f) => <div key={f.id} className="callout warn"><b>Correction requested ({f.id}, v{f.submissionVersion}):</b> {f.description}. {f.correction}. The earlier submission stays on record; record the corrected item below.</div>)}
    {!editable && <div className="callout">{w.status === 'Correction Required' ? 'Tap "Restart for corrections" on Overview to record corrected items.' : w.status === 'Assigned' ? 'Start the job to record inspection items.' : `Inspection is read-only while the job is ${w.status}.`}</div>}
    {tpl.items.map((it) => { const r = ins?.results.find((x) => x.itemId === it.id);
      return <section key={it.id} className="card" aria-label={it.label}>
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}><span className="mono faint" style={{ fontSize: 11 }}>{it.id}</span>{r ? <span className={`badge ${r.outcome === 'Observed as required' ? 'st-Available' : r.outcome === 'Not applicable' ? 'sev-Medium' : 'sev-High'}`}>{r.outcome}</span> : <span className="badge">Not recorded</span>}{it.required ? <span className="badge">Required</span> : <span className="badge sev-Low">Optional</span>}{it.evidenceRequired && <span className={`badge ${r?.evidenceId ? 'st-Available' : 'sev-Medium'}`}>{r?.evidenceId ? r.evidenceId : 'Evidence required'}</span>}</div>
        <div style={{ marginTop: 6 }}>{it.label}</div>
        {r?.note && <div className="faint" style={{ fontSize: 12 }}>Note: {r.note} · {fmtDateTime(r.at)}</div>}
        {editable && (open === it.id ? <form style={{ display: 'grid', gap: 8, marginTop: 8 }} onSubmit={(e) => { e.preventDefault(); save('inspect', `${it.id} ${outcome}`, { itemId: it.id, outcome, note, ...(evid.startsWith('task:') ? { evidenceForTask: evid.slice(5) } : evid ? { evidenceId: evid } : {}) }, () => { setOpen(null); setOutcome(''); setNote(''); setEvid(''); }); }}>
          <Chips label="Observed result" value={outcome} onChange={setOutcome} options={[['Observed as required', 'As required'], ['Not as required', 'Not as required'], ['Not observed', 'Not observed'], ...(it.naAllowed ? [['Not applicable', 'N/A'] as [InspectionResult['outcome'], string]] : [])]} />
          <textarea className="input" rows={2} placeholder={outcome === 'Not applicable' ? 'Reason it does not apply (required)' : 'What you observed (optional)'} value={note} onChange={(e) => setNote(e.target.value)} aria-label="Observation note" />
          {it.evidenceRequired && <label>Evidence for this item<select className="select" value={evid} onChange={(e) => setEvid(e.target.value)}><option value="">Choose evidence on this job…</option>{ev.map((x) => <option key={x.id} value={x.id}>{x.id} · {x.label}</option>)}{tasksOf(db, w.id).filter((t) => t.evidenceRequired).map((t) => <option key={t.id} value={`task:${t.id}`}>Latest evidence for {t.id} (links at sync)</option>)}</select></label>}
          <div className="mob-actions"><button className="btn primary" disabled={!outcome || (outcome === 'Not applicable' && note.trim().length < 5)}>Save observation</button><button type="button" className="btn" onClick={() => setOpen(null)}>Cancel</button></div>
        </form> : <button className="btn sm" style={{ marginTop: 8 }} onClick={() => { setOpen(it.id); setOutcome(''); setNote(''); setEvid(''); }}>{r ? 'Re-record…' : 'Record…'}</button>)}
      </section>; })}
    <p className="faint" style={{ fontSize: 11.5 }}>Only evidence on this job can be linked. Offline observations are drafts until synced; review and release need the server.</p>
  </>;
}

function JobEvidence({ w }: { w: WorkOrder }) {
  const db = useDb();
  const { user } = useApp();
  const save = useCapture(w);
  const [taskId, setTaskId] = useState('');
  const [label, setLabel] = useState('');
  const [file, setFile] = useState<{ name: string; type: string; sizeKb: number } | null>(null);
  const [fail, setFail] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const ev = evidenceOf(db, w.id);
  const editable = ownsJob(user, w) && ['In Progress', 'On Hold', 'Correction Required'].includes(w.status);
  const bad = file && !['image/jpeg', 'image/png', 'application/pdf'].includes(file.type) ? `${file.name}: ${file.type || 'unknown'} is not accepted (JPEG, PNG, PDF).` : file && file.sizeKb > 10_240 ? `${file.name} is larger than 10 MB.` : '';
  return <>
    {editable ? <form className="card" style={{ display: 'grid', gap: 8 }} onSubmit={(e) => { e.preventDefault(); save('evidence', label, { label, taskId: taskId || undefined, kind: 'Photo (synthetic demo)', text: file ? `${file.name} · ${file.type} · ${file.sizeKb} KB (metadata only in this demo)` : 'Synthetic demo photo fixture', simulateUploadFailure: fail }, () => { setLabel(''); setFile(null); setConfirm(false); }); }}>
      <b>Add photo or file</b>
      <label className="btn"><Camera size={16} /> Take photo or choose file<input type="file" accept="image/jpeg,image/png,application/pdf" capture="environment" hidden onChange={(e) => { const f = e.target.files?.[0]; setFile(f ? { name: f.name, type: f.type, sizeKb: Math.ceil(f.size / 1024) } : null); }} /></label>
      <button type="button" className="btn sm" onClick={() => setFile({ name: `demo-${w.assetId}-photo.jpg`, type: 'image/jpeg', sizeKb: 840 })}>Use labeled demo photo</button>
      {file && <div className={bad ? 'callout err' : 'callout'}>{bad || `${file.name} · ${file.sizeKb} KB · preview before saving. Only file details are kept in this demo; content is not uploaded to a server.`}</div>}
      <select className="select" value={taskId} onChange={(e) => setTaskId(e.target.value)} aria-label="Link to task"><option value="">Link to job (no specific task)</option>{tasksOf(db, w.id).map((t) => <option key={t.id} value={t.id}>{t.id} {t.label}</option>)}</select>
      <input className="input" placeholder="Caption: what the photo shows" value={label} onChange={(e) => setLabel(e.target.value)} aria-label="Caption" />
      <label style={{ fontSize: 13, display: 'flex', gap: 8 }}><input type="checkbox" checked={confirm} onChange={(e) => setConfirm(e.target.checked)} /> I confirm this shows {w.assetId} for {w.id} and no unrelated people, aircraft or security areas.</label>
      <label className="faint" style={{ fontSize: 12, display: 'flex', gap: 8 }}><input type="checkbox" checked={fail} onChange={(e) => setFail(e.target.checked)} /> Demo control: simulate a failed upload</label>
      <button className="btn primary" disabled={!file || !!bad || label.trim().length < 3 || !confirm}>Save evidence</button>
    </form> : <div className="callout">Evidence can be added while the job is in progress, on hold or in correction.</div>}
    <b>On record ({ev.length})</b>
    {ev.map((e) => <div key={e.id} className="mob-card"><span className="t"><span className="mono">{e.id}</span><span className="badge sim">{e.kind}</span>{e.taskId && <span className="faint" style={{ fontSize: 12 }}>{e.taskId}</span>}</span><span>{e.label}</span><span className="s">{e.text} · {fmtDateTime(e.at)} · {db.users.find((u) => u.id === e.authorId)?.name ?? e.authorId}</span></div>)}
    {!ev.length && <Empty>No evidence yet.</Empty>}
    <p className="faint" style={{ fontSize: 11.5 }}>Evidence is kept after submission. Corrections add new records; nothing is erased.</p>
  </>;
}

// S06: push-to-record (real microphone if allowed, no transcription provider) → transcript → AI draft → technician confirms.
function JobNotes({ w }: { w: WorkOrder }) {
  const { user } = useApp();
  const save = useCapture(w);
  const [text, setText] = useState('');
  const [source, setSource] = useState<'typed' | 'sample' | 'recorded'>('typed');
  const [draft, setDraft] = useState<VoiceDraft | null>(null);
  const [edits, setEdits] = useState<Record<string, string>>({});
  const [rec, setRec] = useState<{ state: 'idle' | 'recording' | 'stopped' | 'denied' | 'unsupported'; secs: number; msg?: string }>({ state: 'idle', secs: 0 });
  const [tr, setTr] = useState<ReturnType<typeof translateDraft> | null>(null);
  const media = useRef<{ r?: MediaRecorder; stream?: MediaStream; t?: number }>({});
  useEffect(() => () => { media.current.stream?.getTracks().forEach((t) => t.stop()); clearInterval(media.current.t); }, []);
  const start = async () => {
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') return setRec({ state: 'unsupported', secs: 0, msg: 'Recording is not supported in this browser. Type the note or use a labeled sample.' });
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const r = new MediaRecorder(stream); r.start();
      const t0 = Date.now();
      media.current = { r, stream, t: window.setInterval(() => setRec((x) => ({ ...x, secs: Math.round((Date.now() - t0) / 1000) })), 500) };
      setRec({ state: 'recording', secs: 0 });
    } catch { setRec({ state: 'denied', secs: 0, msg: 'Microphone permission was denied. Type the note or use a labeled sample.' }); }
  };
  const stop = () => { media.current.r?.stop(); media.current.stream?.getTracks().forEach((t) => t.stop()); clearInterval(media.current.t); setRec((x) => ({ ...x, state: 'stopped', msg: 'Recording stopped and discarded. No transcription provider is configured, so no transcript was produced. Type what you said below.' })); setSource('recorded'); };
  const fields = draft ? Object.entries(draft.fields) as [keyof VoiceDraft['fields'], VoiceDraft['fields'][keyof VoiceDraft['fields']]][] : [];
  const LABEL: Record<string, string> = { symptom: 'Reported symptom', finding: 'Observed finding', workPerformed: 'Work performed (as stated)', partsRequest: 'Parts request', blocker: 'Blocker / review need', labor: 'Labor observation', followUp: 'Follow-up', customerSummary: 'Customer-safe summary' };
  const confirmed = fields.map(([k, f]) => [k, edits[k] ?? f.value ?? ''] as const).filter(([, v]) => v.trim());
  const editable = ownsJob(user, w) && ['In Progress', 'On Hold', 'Correction Required'].includes(w.status);
  return <>
    <section className="card" style={{ display: 'grid', gap: 8 }} aria-label="Record or type a note">
      <b>Record or type a note</b>
      <div className="mob-actions">
        {rec.state !== 'recording' ? <button className="btn" onClick={start}><Mic size={16} /> Push to record</button> : <button className="btn primary" onClick={stop} aria-live="polite"><Square size={14} /> Stop ({rec.secs}s)</button>}
        <button className="btn" onClick={() => { setText(''); setDraft(null); setEdits({}); setRec({ state: 'idle', secs: 0 }); setTr(null); }}>Cancel / clear</button>
      </div>
      {rec.state === 'recording' && <div className="callout warn" role="status">● Recording… only while this button is active. Nothing records in the background.</div>}
      {rec.msg && <div className="callout" role="status">{rec.msg}</div>}
      <div className="mob-chips">{SAMPLE_TRANSCRIPTS.map((s) => <button key={s.id} onClick={() => { setText(s.text); setSource('sample'); setDraft(null); setEdits({}); }}>{s.label}</button>)}</div>
      {source === 'sample' && text && <span className="badge sim">Sample transcript (demo fixture), not captured audio</span>}
      <textarea className="input" rows={4} value={text} onChange={(e) => { setText(e.target.value); if (source !== 'sample') setSource('typed'); }} placeholder="Type your observation in your own words" aria-label="Note text" />
      <button className="btn primary" disabled={text.trim().length < 10} onClick={() => { setDraft(structureNote(text)); setEdits({}); }}>Structure with AI (demo)</button>
    </section>
    {draft && <section className="card" style={{ display: 'grid', gap: 8 }} aria-label="AI draft fields">
      <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}><b>Review the draft</b><span className="badge sim">{draft.mode}</span></div>
      <p className="faint" style={{ fontSize: 12, margin: 0 }}>Only what you said is filled. Anything not stated stays blank. Edit or clear any field before saving.</p>
      {fields.map(([k, f]) => <label key={k} style={{ display: 'grid', gap: 2, fontSize: 12.5 }}>
        <span>{LABEL[k]} · <span className={f.status === 'Stated' ? '' : 'faint'}>{f.status}</span></span>
        <input className="input" value={edits[k] ?? f.value ?? ''} placeholder="Not stated" onChange={(e) => setEdits({ ...edits, [k]: e.target.value })} />
        {f.source && <span className="faint" style={{ fontSize: 11 }}>Source: “{f.source}”</span>}
      </label>)}
      {draft.uncertainties.map((u, i) => <div key={i} className="callout warn">{u}</div>)}
      <button className="btn sm" onClick={() => setTr(translateDraft(confirmed.map(([, v]) => v).join(' ')))}>Draft Arabic translation</button>
      {tr && <div className="callout sim"><b>{tr.mode}</b> · coverage {tr.coverage}<div dir="rtl" lang="ar" style={{ margin: '6px 0' }}>{tr.target}</div><div className="faint">Original kept: {tr.source}</div>{tr.flagged.map((x, i) => <div key={i}>⚠ {x}</div>)}</div>}
      <div className="mob-actions">
        <button className="btn primary" disabled={!editable || !confirmed.length} onClick={() => save('note', 'Voice/text note (technician confirmed)', { voice: source !== 'typed', label: 'Technician-confirmed note', text: `${confirmed.map(([k, v]) => `${LABEL[k]}: ${v}`).join(' | ')} [source: ${source === 'sample' ? 'sample transcript fixture' : source === 'recorded' ? 'typed after recording (no transcription)' : 'typed'}]` }, () => { setDraft(null); setText(''); setTr(null); })}>Confirm and save note</button>
        <button className="btn" onClick={() => { setDraft(null); setEdits({}); setTr(null); }}>Discard AI draft</button>
      </div>
      {!editable && <div className="callout">Notes can be saved while the job is in progress, on hold or in correction.</div>}
    </section>}
  </>;
}

function JobTimeParts({ w }: { w: WorkOrder }) {
  const db = useDb();
  const { user, requestAction } = useApp();
  const l = useLocal(user.id);
  const save = useCapture(w);
  const asset = db.assets.find((a) => a.id === w.assetId)!;
  const meters = (modelOf(db, asset)?.meters ?? []).filter((m) => m.unit);
  const slot = db.planSlots.find((s) => s.workOrderId === w.id && s.status === 'Published');
  const [start, setStart] = useState(toLocal(nowMs() - HOUR));
  const [end, setEnd] = useState(toLocal(nowMs()));
  const [cat, setCat] = useState<WOLaborCategory>('Repair');
  const [meterId, setMeterId] = useState(meters[0]?.id ?? '');
  const [value, setValue] = useState('');
  const [at, setAt] = useState(toLocal(nowMs()));
  const meter = meters.find((m) => m.id === meterId);
  const last = meter ? lastAccepted(db, asset.id, meter.id) : undefined;
  const editable = ownsJob(user, w) && ['In Progress', 'On Hold', 'Correction Required'].includes(w.status);
  const mins = (ms(fromLocal(end)) - ms(fromLocal(start))) / MIN;
  return <>
    <section className="card" aria-label="Planned and actual time">
      <div className="faint" style={{ fontSize: 12 }}>Planned slot (read-only, M06)</div><div>{slot ? `${fmtDateTime(slot.start)}–${fmtTime(slot.end)}` : 'None'}</div>
      <div className="faint" style={{ fontSize: 12, marginTop: 8 }}>Actual labor recorded</div>
      {laborOf(db, w.id).map((x) => <div key={x.id} style={{ fontSize: 13 }}>{fmtTime(x.start)}–{fmtTime(x.end)} · {x.minutes} min · {x.category} · {db.technicians.find((t) => t.id === x.technicianId)?.name}</div>)}
      {!laborOf(db, w.id).length && <div className="faint">None yet.</div>}
    </section>
    {editable && <form className="card" style={{ display: 'grid', gap: 8 }} onSubmit={(e) => { e.preventDefault(); save('labor', `Labor ${Math.round(mins)} min`, { start: fromLocal(start), end: fromLocal(end), category: cat, observedAt: fromLocal(end) }); }}>
      <b>Record actual time</b>
      <label className="faint" style={{ fontSize: 12 }}>Start<input className="input" type="datetime-local" value={start} onChange={(e) => setStart(e.target.value)} /></label>
      <label className="faint" style={{ fontSize: 12 }}>End<input className="input" type="datetime-local" value={end} onChange={(e) => setEnd(e.target.value)} /></label>
      <Chips label="Category" value={cat} onChange={setCat} options={[['Repair', 'Repair'], ['Diagnosis', 'Diagnosis'], ['Travel', 'Travel'], ['Waiting', 'Waiting']]} />
      {mins <= 0 && <div className="callout err">End must be after start.</div>}
      <button className="btn primary" disabled={mins <= 0}>Save {mins > 0 ? `${Math.round(mins)} min` : ''}</button>
      <p className="faint" style={{ fontSize: 11.5, margin: 0 }}>Enter what you actually worked. Overlaps with your other jobs and future times are rejected by the shared M05 check.</p>
    </form>}
    <section className="card" style={{ display: 'grid', gap: 8 }} aria-label="Meter reading">
      <b>Meter reading for {asset.id}</b>
      {!meters.length ? <div className="faint">Not applicable: this equipment has no meter.</div> : <>
        <select className="select" value={meterId} onChange={(e) => setMeterId(e.target.value)} aria-label="Meter">{meters.map((m) => <option key={m.id} value={m.id}>{m.label} ({m.unit}) · {m.source}</option>)}</select>
        <div className="faint" style={{ fontSize: 12 }}>Last accepted: {last ? `${last.value} ${meter?.unit} · ${fmtDateTime(last.measuredAt)} · ${last.source}` : 'none'}</div>
        <input className="input" inputMode="decimal" placeholder={`Value in ${meter?.unit}`} value={value} onChange={(e) => setValue(e.target.value)} aria-label="Meter value" />
        <label className="faint" style={{ fontSize: 12 }}>Read at<input className="input" type="datetime-local" value={at} onChange={(e) => setAt(e.target.value)} /></label>
        <button className="btn" disabled={!editable || value === '' || isNaN(Number(value))} onClick={() => save('meter', `Meter ${value} ${meter?.unit}`, { assetId: asset.id, meterId, value: Number(value), unit: meter?.unit, measuredAt: fromLocal(at), source: 'Manual', observedAt: fromLocal(at) }, () => setValue(''))}>Submit reading</button>
        <p className="faint" style={{ fontSize: 11.5, margin: 0 }}>Validated by M02 (unit, rollback, future time). A manual reading never overwrites telemetry.</p>
      </>}
    </section>
    <section className="card" style={{ display: 'grid', gap: 6 }} aria-label="Parts">
      <b>Parts</b>
      {partsOf(db, w.id).map((p) => { const part = db.parts.find((x) => x.id === p.partId); return <div key={p.id} style={{ fontSize: 13 }}><span className="mono">{p.id}</span> {part?.partNumber} {part?.name} × {p.qty} · <b>{p.status}</b>{p.fixtureNote ? <span className="faint"> · {p.fixtureNote}</span> : null}</div>; })}
      {!partsOf(db, w.id).length && <div className="faint">No part requests.</div>}
      {can(user.role, 'wo.parts.request') && ownsJob(user, w) && <button className="btn" disabled={l.offline} onClick={() => requestAction({ title: `${w.id} · Request part`, input: { actionType: 'wo_part_request', target: { kind: 'workOrder', id: w.id }, params: { partId: '', qty: 1 } } })}>Request a catalog part…</button>}
      <p className="faint" style={{ fontSize: 11.5, margin: 0 }}>A request goes to stores. Stock is not reserved, issued or purchased here (M09).</p>
    </section>
  </>;
}

function JobSubmit({ w }: { w: WorkOrder }) {
  const db = useDb();
  const { user, requestAction } = useApp();
  const l = useLocal(user.id);
  const save = useCapture(w);
  const gaps = submissionGaps(db, w);
  const sub = latestSubmission(db, w.id);
  const queued = l.ops.filter((o) => o.jobId === w.id && o.status === 'Queued');
  const failed = l.ops.filter((o) => o.jobId === w.id && (o.status === 'Upload failed' || o.status === 'Conflict'));
  return <>
    <section className="card" aria-label="Submission check">
      <b>Evidence completeness check</b> <span className="badge sim">Deterministic + simulated AI</span>
      {gaps.length ? <ul style={{ fontSize: 13, paddingInlineStart: 18 }}>{gaps.map((g) => <li key={g}>{g}</li>)}</ul> : <div className="callout ok" style={{ marginTop: 6 }}><CheckCircle2 size={14} /> All required tasks, evidence, labor and parts are recorded on the server.</div>}
      {queued.length > 0 && <div className="callout warn">{queued.length} item(s) are still only on this device. They do not count until synced.</div>}
      {failed.length > 0 && <div className="callout err"><AlertTriangle size={14} /> {failed.length} item(s) failed to upload or conflicted. Resolve them in More → Sync.</div>}
    </section>
    {sub && <section className="card"><b>Last submission v{sub.version}</b><div className="faint" style={{ fontSize: 12 }}>{fmtDateTime(sub.submittedAt)} · {sub.outcome}{sub.reason ? ` · ${sub.reason}` : ''}</div></section>}
    {w.status === 'In Progress' && ownsJob(user, w) && (l.offline
      ? <button className="btn primary" onClick={() => save('submit', `Submit ${w.id}`, {})}>Queue submission (sent after the queued items)</button>
      : <button className="btn primary" onClick={() => requestAction({ title: `${w.id} · Submit for review`, input: { actionType: 'wo_submit', target: { kind: 'workOrder', id: w.id }, params: {} } })}>Preview submission…</button>)}
    {w.status === 'Awaiting Review' && <div className="callout">Submitted and awaiting review. The equipment is not released and the job is not closed by this step.</div>}
    <p className="faint" style={{ fontSize: 11.5 }}>Submitting confirms the facts you recorded. It is not a technical release signature.</p>
  </>;
}

// ---------- S03 Scan / manual lookup ----------
export function MobScan({ jobId }: { jobId?: string }) {
  const db = useDb();
  const { user } = useApp();
  const [code, setCode] = useState('');
  const [res, setRes] = useState<ReturnType<typeof lookupAsset> | null>(null);
  const [cam, setCam] = useState('');
  const job = jobId ? db.workOrders.find((w) => w.id === jobId && (user.role !== 'technician' || w.assignedTechnicianId === user.technicianId)) : undefined;
  const run = (v: string) => { setCode(v); setRes(lookupAsset(user, v)); };
  const match = res?.ok ? assetMatch(job, res.asset) : null;
  const mineOpen = myJobs(db, user, 'all').filter(({ w }) => !['Closed', 'Cancelled'].includes(w.status));
  return (
    <MobileFrame title="Scan equipment" section="scan">
      {job && <div className="callout">Confirming equipment for <b>{job.id}</b> (expects {job.assetId}).</div>}
      <button className="btn" onClick={() => setCam(navigator.mediaDevices ? 'Camera scanning is not enabled in this prototype: no QR decoder is configured, so no scan result is produced. Enter the code printed under the QR label, or use a sample.' : 'This browser has no camera access. Enter the code or use a sample.')}><Camera size={16} /> Scan with camera</button>
      {cam && <div className="callout" role="status">{cam}</div>}
      <form style={{ display: 'flex', gap: 8 }} onSubmit={(e) => { e.preventDefault(); run(code); }}>
        <input className="input" value={code} onChange={(e) => setCode(e.target.value)} placeholder="Asset code (e.g. BLT-201) or QR token" aria-label="Asset code or QR token" />
        <button className="btn primary" disabled={!code.trim()}>Look up</button>
      </form>
      <div className="mob-chips" aria-label="Sample codes">
        {[...new Set(mineOpen.map(({ w }) => w.assetId))].slice(0, 3).map((a) => <button key={a} onClick={() => run(db.assets.find((x) => x.id === a)?.qrToken ?? a)}>Sample QR: {a}</button>)}
        <button onClick={() => run('GPU-024')}>Other asset GPU-024</button><button onClick={() => run('ZZ-UNKNOWN')}>Unknown code</button><button onClick={() => run('PBT-402')}>Other site PBT-402</button>
      </div>
      {res && !res.ok && <div className="callout err" role="alert">{res.message}</div>}
      {res?.ok && <>
        {match && !match.ok && <div className="callout err" role="alert"><b>Wrong equipment.</b> {match.reason}</div>}
        {match?.ok && job && <div className="callout ok" role="status">Confirmed: {res.asset.id} matches {job.id}. <a href={go(`jobs/${job.id}`)}>Back to job</a></div>}
        <AssetCard id={res.asset.id} />
      </>}
    </MobileFrame>
  );
}

export function AssetCard({ id }: { id: string }) {
  const db = useDb();
  const { user } = useApp();
  const a = db.assets.find((x) => x.id === id);
  const r = a ? lookupAsset(user, a.id) : null;
  if (!a || !r?.ok) return <div className="callout err">Access denied or equipment not found.</div>;
  const model = modelOf(db, a);
  const meters = (model?.meters ?? []).filter((m) => m.unit).map((m) => ({ m, last: lastAccepted(db, a.id, m.id) }));
  const jobs = db.workOrders.filter((w) => w.assetId === a.id && !['Closed', 'Cancelled'].includes(w.status) && (user.role !== 'technician' || w.assignedTechnicianId === user.technicianId));
  const hist = db.workOrders.filter((w) => w.assetId === a.id && w.status === 'Closed').slice(-3);
  return <section className="card" style={{ display: 'grid', gap: 6 }} aria-label={`Asset ${a.id}`}>
    <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}><b className="mono">{a.id}</b><AvailabilityBadge a={a.availability} /><span className="faint" style={{ fontSize: 12 }}>{a.model} · {db.sites.find((s) => s.id === a.siteId)?.name}</span></div>
    {meters.map(({ m, last }) => <div key={m.id} style={{ fontSize: 13 }}>{m.label}: {last ? `${last.value} ${m.unit} · ${fmtDateTime(last.measuredAt)} (${last.source})` : 'no accepted reading'}</div>)}
    <div style={{ fontSize: 13 }}>{user.role === 'technician' ? 'Your open jobs' : 'Open jobs'}: {jobs.length ? jobs.map((w) => <a key={w.id} className="chip ref" href={go(`jobs/${w.id}`)}>{w.id}</a>) : 'none'}</div>
    {hist.length > 0 && <div className="faint" style={{ fontSize: 12 }}>Recent service: {hist.map((w) => `${w.id} ${w.title}`).join(' · ')}</div>}
    <p className="faint" style={{ fontSize: 11.5, margin: 0 }}>Looking up equipment does not change its status. History is context, not an approved procedure.</p>
  </section>;
}
