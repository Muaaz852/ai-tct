import { CalendarClock, FlaskConical, Sparkles } from 'lucide-react';
import { useState } from 'react';
import { fmtDateTime, fmtDay, ms } from '../../../domain/clock';
import { primaryMeter } from '../../../domain/equipment';
import { dueState, estimateThreshold, intervalText, jobFor, policyLabel, policyOf, remaining, triggerLabel, workState } from '../../../domain/pm';
import { can } from '../../../domain/rbac';
import { ActionError } from '../../../services/errors';
import { correctiveContext, processMeterEvent, recordVerifiedCompletion } from '../../../services/pm';
import { useApp, useDb } from '../../app-state';
import { CiteChip, Empty } from '../../components/primitives';
import { PageTitle, siteName } from '../equipment/common';
import { AssetLink, DueBadge, PmStrip, PmTabs, PolicyLink, targetText, userName, WoLink, WorkBadge } from './common';

export default function PmOccurrence({ id }: { id: string }) {
  const db = useDb();
  const { user, requestAction, openDrawer, toast } = useApp();
  const [reading, setReading] = useState('');
  const [actualMeter, setActualMeter] = useState('');
  const i = db.pmInstances.find((x) => x.id === id);
  const asset = db.assets.find((a) => a.id === i?.assetId);
  if (!i || !asset || user.role === 'customer') return <div className="page eq"><div className="card" role="alert"><h2>Not available</h2><p className="muted">This occurrence does not exist or is not available to your account.</p><a className="btn" href="#preventive">Back</a></div></div>;
  if (!db.sites.some((s) => s.id === asset.siteId) || (user.siteScope !== 'all' && !user.siteScope.includes(asset.siteId))) return <div className="page eq"><div className="card" role="alert"><h2>Outside your scope</h2><p className="muted">{id} belongs to a site outside your authorized scope. No details are shown.</p><a className="btn" href="#preventive">Back</a></div></div>;
  const p = policyOf(db, i.boundPolicyId);
  const st = dueState(i);
  const job = jobFor(db, i);
  const rem = remaining(db, i);
  const m = primaryMeter(db, asset);
  const enr = db.pmEnrollments.find((e) => e.id === i.enrollmentId);
  const comp = db.pmCompletions.find((c) => c.occurrenceId === i.id);
  const cc = correctiveContext(db, asset.id);
  const est = i.dueBasis === 'estimate' && i.targetMeter != null ? estimateThreshold(db, asset.id, i.targetMeter) : undefined;
  const src = p ? db.knowledge.find((k) => k.id === p.sourceDoc && k.revision === p.sourceRevision) : undefined;
  const open = i.status === 'Scheduled';
  const act = (actionType: any, title: string, params?: Record<string, unknown>) => requestAction({ input: { actionType, target: { kind: 'pmInstance', id }, params }, title: `${id} · ${title}` });
  const parts = db.parts.filter((x) => x.compatibleTypes.includes(asset.typeId)).slice(0, 3);
  const reqs = job ? db.partRequests.filter((r) => r.workOrderId === job.id) : [];
  const timeline = [
    ...db.audit.filter((a) => a.entityId === id || (job && a.entityId === job.id) || a.detail.includes(id)).map((a) => ({ at: a.at, text: `${a.action}: ${a.detail}`, by: a.actorUserId })),
    ...db.pmRuns.filter((r) => r.occurrenceId === id).map((r) => ({ at: r.at, text: `Rule ${r.ruleId}: ${r.outcome}. ${r.detail}`, by: 'Automation' })),
  ].sort((a, b) => ms(a.at) - ms(b.at));
  const submitReading = () => {
    try {
      const r = processMeterEvent(user, { assetId: asset.id, value: Number(reading), sourceRef: `ui-${asset.id}-${Date.now()}`, source: 'Manual' });
      toast(r.outcome.startsWith('Accepted') ? 'ok' : 'warn', r.qualified.length ? `Reading accepted. ${r.qualified.join(', ')} reached its target${r.jobs.length ? `; ${r.jobs.join(', ')} drafted once` : ''}.` : `Reading ${r.outcome.toLowerCase()}${r.held?.length ? `: ${r.held.join(' ')}` : '. No threshold reached.'}`);
      setReading('');
    } catch (e) { toast('err', e instanceof ActionError ? e.message : String(e)); }
  };
  const complete = () => {
    try {
      const r = recordVerifiedCompletion(user, { occurrenceId: id, verification: `QV-DEMO-${id}`, eventId: `ui-${id}`, actualMeter: actualMeter === '' ? undefined : Number(actualMeter) });
      toast(r.replayed ? 'info' : 'ok', r.replayed ? `Replay: already completed (${r.completionId}); nothing new was created.` : `Completed ${r.onTime ? 'on time' : `${r.lateDays} d late`}. ${r.note}`);
    } catch (e) { toast('err', e instanceof ActionError ? e.message : String(e)); }
  };

  return (
    <div className="page eq bd">
      <PageTitle icon={<CalendarClock size={20} strokeWidth={1.5} />} crumbs={<a href="#preventive/due">← Due board</a>} title={<>{id} <DueBadge s={st} /> <WorkBadge s={workState(db, i)} /></>}
        sub={<><AssetLink id={asset.id} /> {asset.model} · {siteName(db, asset.siteId)} · <PolicyLink p={p} /> · {triggerLabel(db, i)}</>}
        actions={<button className="btn" onClick={() => openDrawer({ type: 'copilot', question: `Show the next service requirement for ${asset.id} and explain why it is ${st === 'Overdue' ? 'overdue' : st.toLowerCase()}` })}><Sparkles size={15} />Explain with Copilot</button>} />
      <PmTabs current="preventive/due" />
      <PmStrip />

      <section className="card" aria-label="Summary">
        <div className="facts">
          <div className="fact"><div className="f-l">Required target</div><div className="f-v">{targetText(i)}{i.dueBasis === 'estimate' && <> <span className="chip sim">Estimate, not a due date</span></>}</div></div>
          <div className="fact"><div className="f-l">Remaining</div><div className="f-v">{rem.text}</div></div>
          <div className="fact"><div className="f-l">Planned slot</div><div className="f-v">{i.plannedSlot ? `${fmtDay(ms(i.plannedSlot.start))} · ${i.plannedSlot.hours} h · ${i.plannedSlot.technicianId ? userName(db, i.plannedSlot.technicianId) : 'no technician'} · ${i.plannedSlot.status}` : 'None. A slot is a booking proposal, not the due date.'}</div></div>
          <div className="fact"><div className="f-l">Job</div><div className="f-v"><WoLink id={job?.id} /> {job ? `${job.status}${job.assignedTechnicianId ? ` · ${userName(db, job.assignedTechnicianId)}` : ' · unassigned'}` : ''}</div></div>
          <div className="fact"><div className="f-l">Latest accepted meter</div><div className="f-v">{m?.unit ? `${asset.meterHours} ${m.unit} · read ${fmtDateTime(asset.meterReadAt ?? undefined)}` : 'Calendar-only asset (no meter)'}</div></div>
          <div className="fact"><div className="f-l">Acknowledgement</div><div className="f-v">{i.ackAt ? `${userName(db, i.ackBy)} · ${fmtDateTime(i.ackAt)}` : 'Not acknowledged'}</div></div>
        </div>
        {i.needsData && <div className="callout warn" style={{ marginTop: 8 }}><b>Data exception.</b> {i.needsData}</div>}
        {(cc.jobs.length > 0 || cc.incidents.length > 0) && <div className="callout warn" style={{ marginTop: 8 }}><b>Active corrective work on this asset:</b> {[...cc.jobs.map((w) => `${w.id} (${w.status})`), ...cc.incidents.map((f) => `${f.id}`)].join(', ')}. The PM obligation is separate and is not waived; combined work needs explicit linked approval.</div>}
        {open && (
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 10 }}>
            {can(user.role, 'pm.acknowledge') && !i.ackAt && <button className="btn" onClick={() => act('pm_acknowledge', 'Acknowledge')}>Acknowledge</button>}
            {can(user.role, 'wo.createPmDraft') && !job && <button className="btn primary" onClick={() => act('pm_create_job_draft', 'Draft job')}>Preview job draft</button>}
            {can(user.role, 'assignment.propose') && <button className="btn" onClick={() => act('pm_plan_slot', 'Propose slot', { slotDay: new Date().toISOString().slice(0, 10), hours: p?.estimatedHours ?? 4 })}>{i.plannedSlot ? 'Reschedule slot' : 'Propose slot'}</button>}
            {can(user.role, 'followup.request') && <button className="btn" onClick={() => act('pm_parts_inquiry', 'Parts inquiry', { note: `Upcoming PM ${id}: confirm stock` })}>Parts inquiry</button>}
            {can(user.role, 'followup.request') && <button className="btn" onClick={() => act('pm_request_followup', 'Follow-up', { ownerUserId: db.users.find((u) => u.role === 'supervisor' && (u.siteScope as string[]).includes(asset.siteId))?.id, note: '' })}>Request follow-up</button>}
            {can(user.role, 'pm.deferral.request') && <button className="btn" onClick={() => act('pm_request_deferral', 'Request deferral', { reason: '' })}>Request deferral</button>}
          </div>)}
      </section>

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(320px, 1fr))', gap: 12, marginTop: 12 }}>
        <section className="card" aria-label="Approved source and calculation">
          <div className="card-h"><h2>Approved source and baseline</h2></div>
          {p ? <>
            <p style={{ margin: 0 }}><PolicyLink p={p} /> · {intervalText(p)} · {p.cadence === 'fixed' ? 'fixed anchor' : 'completion-based'} · <span className="chip sim">Demo fixture</span></p>
            <p className="faint" style={{ fontSize: 12 }}>Source: {src ? `${src.id} rev ${src.revision} (${src.status}${src.audience.includes(user.role) ? '' : ', restricted'})` : 'not found'} · {p.sourceSection} {src?.audience.includes(user.role) && <CiteChip chunkId={`${p.sourceDoc}@${p.sourceRevision}#1`} />}</p>
            <div className="callout"><b>How the target is formed.</b> {i.dueBasis === 'estimate' ? `Meter-driven: the target is ${i.targetMeter ?? 'unknown'} ${i.meterUnit ?? ''}. No due date exists until an accepted reading reaches it.` : i.dueBasis === 'meter' ? `Accepted reading reached the target ${i.targetMeter}${i.qualifyingObsId ? ` (first qualifying observation ${i.qualifyingObsId}, ${fmtDateTime(i.qualifiedAt)})` : ''}. The crossing time between readings is not known exactly.` : `Calendar target ${fmtDay(ms(i.dateTargetAt ?? i.dueAt))} from the ${p.cadence === 'fixed' ? 'previous approved target' : 'last verified completion'} plus ${p.date ? `${p.date.every} ${p.date.unit}` : 'interval'}${i.targetMeter != null ? `; the meter target ${i.targetMeter} ${i.meterUnit} also applies, and whichever comes first makes it due, once` : ''}.`}</div>
            <p className="faint" style={{ fontSize: 12 }}>Enrollment {enr?.id ?? '—'} · baseline {enr?.baselineDate ? fmtDay(ms(enr.baselineDate)) : 'none'}{enr?.baselineMeter != null ? ` / ${enr.baselineMeter} ${m?.unit ?? ''}` : ''} ({enr?.baselineSource ?? '—'}) · bound to {policyLabel(p)}</p>
            {est && <div className="callout sim"><b>Estimate.</b> {est.day ? `Around ${fmtDay(Date.parse(est.day))}. ` : ''}{est.note}</div>}
          </> : <Empty>Legacy schedule without a bound M04 policy.</Empty>}
        </section>

        <section className="card" aria-label="Job, parts and checklist">
          <div className="card-h"><h2>Job, checklist and parts</h2></div>
          <p style={{ margin: 0 }}>{job ? <>Linked job <WoLink id={job.id} /> · {job.status} · {job.estimatedHours} h estimated.</> : 'No job yet.'}</p>
          <p className="faint" style={{ fontSize: 12 }}>Checklist template: {p?.checklistRef ?? 'n/a'} (reference only; execution and evidence capture are M07). Completion evidence: {comp ? comp.verification : job && ['Completed by Technician', 'Awaiting Review', 'Closed'].includes(job.status) ? `${job.status}, awaiting verified completion` : 'not submitted'}.</p>
          <div className="section-l">Compatible parts (read-only stock at {siteName(db, asset.siteId).replace('Demo ', '')})</div>
          <ul className="blist">{parts.map((x) => { const s = db.stock.find((y) => y.partId === x.id && y.siteId === asset.siteId); return <li key={x.id}>{x.name}: {s ? `${s.onHand - s.reserved} free of ${s.onHand}` : 'no stock row'}</li>; })}</ul>
          {reqs.length > 0 && <p className="faint" style={{ fontSize: 12 }}>Part requests on the job: {reqs.map((r) => `${r.id} ${r.status}`).join(', ')}. Stores decide transfers and purchases (M09).</p>}
        </section>
      </div>

      {open && (can(user.role, 'meter.submit') || can(user.role, 'pm.completion.record')) && (
        <section className="card" style={{ marginTop: 12 }} aria-label="Meter and completion controls">
          <div className="card-h"><h2>Meter observation and demo events</h2><span className="chip sim"><FlaskConical size={11} />Simulation</span></div>
          {m?.unit && can(user.role, 'meter.submit') && <div style={{ display: 'flex', gap: 8, alignItems: 'end', flexWrap: 'wrap' }}>
            <label>Record a reading ({m.unit})<input className="input" inputMode="decimal" value={reading} onChange={(e) => setReading(e.target.value)} placeholder={`Last ${asset.meterHours}`} /></label>
            <button className="btn" disabled={reading === '' || isNaN(Number(reading))} onClick={submitReading}>Submit reading</button>
            <span className="faint" style={{ fontSize: 12 }}>Validated like any M02 reading (unit, rollback, plausibility). A valid reading at or above the target makes the occurrence due once and drafts one job.</span></div>}
          {can(user.role, 'pm.completion.record') && <div style={{ display: 'flex', gap: 8, alignItems: 'end', flexWrap: 'wrap', marginTop: 10 }}>
            {p?.meter && <label>Actual completion meter ({m?.unit})<input className="input" inputMode="decimal" value={actualMeter} onChange={(e) => setActualMeter(e.target.value)} placeholder="Leave empty to test the missing-data path" /></label>}
            <button className="btn" onClick={complete} disabled={!job}>Replay verified completion (demo fixture)</button>
            <span className="faint" style={{ fontSize: 12 }}>{job ? 'Labeled simulation of an approved review event (QV reference). It completes this occurrence and derives one next occurrence. It does not close the job, release equipment or change availability (M05, M08).' : 'Needs a linked job first.'}</span></div>}
        </section>)}

      {comp && <section className="card" style={{ marginTop: 12 }}><div className="card-h"><h2>Completion</h2></div><p style={{ margin: 0 }}>{comp.id}: completed {fmtDateTime(comp.actualAt)} against due {fmtDay(ms(comp.dueAt))} · {comp.onTime ? 'on time' : `${comp.lateDays} d late (original deadline kept)`} · {comp.source}. {comp.nextNote} {comp.nextOccurrenceId && <a href={`#preventive/occurrences/${comp.nextOccurrenceId}`}>Next: {comp.nextOccurrenceId}</a>}</p></section>}

      <section className="card" style={{ marginTop: 12 }} aria-label="Timeline">
        <div className="card-h"><h2>Timeline and audit</h2></div>
        {timeline.length ? <ul className="blist">{timeline.map((t, k) => <li key={k}><span className="mono faint">{fmtDateTime(t.at)}</span> · {t.text} <span className="faint">({userName(db, t.by)})</span></li>)}</ul> : <Empty>No recorded events yet. Evaluation, job, slot and completion events appear here.</Empty>}
      </section>
    </div>
  );
}
