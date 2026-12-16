import { AlertTriangle, ArrowLeft, Bot, CheckCircle2, ClipboardList, Lock, MessageSquarePlus, MoreHorizontal, ShieldAlert, Sparkles, XCircle } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { fmtDateTime, fmtDuration, HOUR, ms, nowMs } from '../../../domain/clock';
import {
  assetStale, closureBlockers, customerFactsSafe, incChannel, incidentCommitment, incidentState, incidentVisible, incPriority, linkedJobs, nextAction, openDowntimeFor, openLinkedJobs,
} from './ws-helpers';
import { can } from '../../../domain/rbac';
import type { ActionType, Fault } from '../../../domain/types';
import { investigate, recoveryPlan, triageProposal } from '../../../ai/incident-agents';
import { addIncidentNote, draftCustomerUpdate, equivalentJob } from '../../../services/incidents';
import { attemptRelease } from '../../../services/operations';
import { useApp, useDb } from '../../app-state';
import { AvailabilityBadge, CiteChip, Empty, Fact, RefChip, SimTag, WOBadge } from '../../components/primitives';
import { custName, PageTitle, siteName, typeName } from '../equipment/common';
import { IncidentBadges, PriorityBadge, Restricted, StateBadge, userName } from './common';

const TABS = [['overview', 'Report & evidence'], ['timeline', 'Timeline'], ['triage', 'Triage'], ['investigation', 'AI investigation'], ['recovery', 'Impact & recovery'], ['communications', 'Communications'], ['audit', 'Audit & escalation']] as const;
type Tab = (typeof TABS)[number][0];

export default function Workspace({ id, tab: tab0 }: { id: string; tab?: string }) {
  const db = useDb();
  const { user } = useApp();
  const f = db.faults.find((x) => x.id === id);
  if (!f || !incidentVisible(db, user, f)) return <Restricted />;
  if (user.role === 'customer') return <CustomerCase f={f} />;
  return <InternalWorkspace f={f} tab={(TABS.some(([k]) => k === tab0) ? tab0 : 'overview') as Tab} />;
}

function InternalWorkspace({ f, tab }: { f: Fault; tab: Tab }) {
  const db = useDb();
  const { user, requestAction, openDrawer, toast } = useApp();
  const a = db.assets.find((x) => x.id === f.assetId)!;
  const st = incidentState(db, f);
  const active = f.status === 'Open' || f.status === 'Linked to work order';
  const dt = openDowntimeFor(db, f);
  const c = incidentCommitment(db, f);
  const ex = equivalentJob(db, f);
  const act = (actionType: ActionType, params?: Record<string, unknown>, context?: string) => requestAction({ input: { actionType, target: { kind: 'fault', id: f.id }, params }, title: `${f.id} · ${f.assetId}`, context });
  const prop = triageProposal(db, user, f);
  const escs = db.escalations.filter((e) => e.incidentId === f.id && !e.acknowledgedAt);
  const reporter = user.role === 'technician' || user.role === 'storekeeper';

  const primary: ReactNode = !active ? null
    : !f.triagedAt && can(user.role, 'incident.triage') ? <button className="btn primary" onClick={() => act('confirm_triage', { priority: prop.priority, category: prop.category, impact: prop.impact, reason: '' })}>Confirm triage</button>
    : f.triagedAt && !openLinkedJobs(db, f).length && can(user.role, 'wo.createDraft') ? (ex ? <button className="btn primary" onClick={() => act('link_existing_job', { workOrderId: ex.id }, `${ex.id} already covers ${f.assetId}. Linking avoids a duplicate job.`)}>Link existing {ex.id}</button>
      : <button className="btn primary" onClick={() => act('create_corrective_job')}>Draft corrective job</button>)
    : st === 'Awaiting Verification' && can(user.role, 'incident.close') ? <button className="btn primary" onClick={() => act('record_incident_closure', { note: '' })}>Record closure</button>
    : null;

  return (
    <div className="page eq bd profile">
      <PageTitle crumbs={<><a href="#breakdowns"><ArrowLeft size={13} /> Incident queue</a><span>/</span><b>{f.id}</b></>}
        icon={<ClipboardList size={20} strokeWidth={1.5} />}
        title={<span className="mono-title">{f.id} <span className="muted-serif">· {f.assetId}</span></span>}
        sub={<>{f.symptom} · {typeName(db, a.typeId)} at {siteName(db, f.siteId)}{f.zone ? `, ${f.zone}` : ''}{f.customerId ? ` · ${custName(db, f.customerId)}` : ''}</>}
        actions={<>
          {primary}
          {active && !f.acknowledgedAt && can(user.role, 'incident.acknowledge') && <button className="btn" onClick={() => act('acknowledge_incident')}>Acknowledge</button>}
          <button className="btn" onClick={() => openDrawer({ type: 'copilot', question: `Summarize ${f.id} and the next steps` })}><Sparkles size={15} />Ask Copilot</button>
          {!reporter && <MoreMenu items={[
            { label: 'Re-triage', ok: active && !!f.triagedAt && can(user.role, 'incident.triage'), run: () => act('confirm_triage', { priority: incPriority(f), category: f.category, impact: f.impact, reason: '' }) },
            { label: 'Assign owner', ok: active && can(user.role, 'incident.assign'), run: () => act('assign_incident_owner', { ownerUserId: f.ownerUserId ?? '' }) },
            { label: 'Request information', ok: active && can(user.role, 'incident.acknowledge'), run: () => act('request_incident_info', { items: 'Location, Operational impact' }) },
            { label: 'Draft corrective job', ok: active && !!f.triagedAt && can(user.role, 'wo.createDraft'), run: () => act('create_corrective_job') },
            { label: 'Draft customer update', ok: active && !!f.customerId && can(user.role, 'customer.communicate'), run: () => { try { const x = draftCustomerUpdate(user, f.id, 'Email (simulated)'); toast('ok', `${x} drafted. Review it under Communications.`); location.hash = `breakdowns/${f.id}/communications`; } catch (e) { toast('err', (e as Error).message); } } },
            { label: 'Close as duplicate or false alarm', ok: active && can(user.role, 'incident.triage'), run: () => act('dispose_incident', { kind: 'Duplicate', survivingId: '', reason: '' }) },
            { label: 'Record closure', ok: active && can(user.role, 'incident.close'), run: () => act('record_incident_closure', { note: '' }) },
            { label: 'Release equipment', ok: true, run: () => { try { attemptRelease(user, a.id); } catch (e) { toast('err', `${(e as Error).message}`); } } },
          ]} />}
        </>} />

      <section className="asset-head card" aria-label="Incident status">
        <div className="ah-grid">
          <div><div className="ah-l">Priority · state</div><div className="badge-col"><IncidentBadges db={db} f={f} /></div></div>
          <div><div className="ah-l">Equipment</div><AvailabilityBadge a={a.availability} /><div className="faint ah-s"><a href={`#equipment/${a.id}`}>{a.id} profile</a>{assetStale(db, f) ? ' · fleet data stale' : ''}</div></div>
          <div><div className="ah-l">Owner</div>{f.ownerUserId ? userName(db, f.ownerUserId) : <span className="txt-warn">No owner</span>}<div className="faint ah-s">{f.acknowledgedAt ? `Acknowledged ${fmtDateTime(f.acknowledgedAt)}` : 'Not acknowledged'}</div></div>
          <div><div className="ah-l">Reported</div>{fmtDateTime(f.reportedAt)}<div className="faint ah-s">{incChannel(f)} · {fmtDuration((nowMs() - ms(f.reportedAt)) / HOUR)} ago</div></div>
          <div><div className="ah-l">Downtime</div>{dt ? <>{dt.id} open<div className="faint ah-s">since {fmtDateTime(dt.start)}</div></> : <span className="faint">No open interval</span>}</div>
          <div><div className="ah-l">Demo commitment</div>{c ? <><span className={c.state === 'Overdue' || c.state === 'At risk' ? 'txt-bad' : ''}>{c.state}</span><div className="faint ah-s">{fmtDateTime(c.dueAt)} · example only</div></> : <span className="faint">None</span>}</div>
        </div>
        <div className="next-line"><b>Next:</b> {nextAction(db, f)}</div>
        {escs.length > 0 && <div className="callout warn"><AlertTriangle size={14} /> Escalated: {escs.map((e) => e.reason).join(' ')}</div>}
        {f.disposition && <div className="callout"><XCircle size={14} /> Closed as {f.disposition.kind.toLowerCase()}{f.disposition.survivingId ? ` of ${f.disposition.survivingId}` : ''}: {f.disposition.reason}</div>}
      </section>

      <nav className="tabs" aria-label="Incident sections">
        {TABS.filter(([k]) => !(reporter && ['audit', 'communications'].includes(k))).map(([k, l]) => <a key={k} className="tab" href={`#breakdowns/${f.id}/${k}`} aria-current={tab === k ? 'page' : undefined}>{l}</a>)}
      </nav>
      {tab === 'overview' && <EvidenceTab f={f} />}
      {tab === 'timeline' && <TimelineTab f={f} />}
      {tab === 'triage' && <TriageTab f={f} />}
      {tab === 'investigation' && <InvestigationTab f={f} />}
      {tab === 'recovery' && <RecoveryTab f={f} />}
      {tab === 'communications' && <CommsTab f={f} />}
      {tab === 'audit' && <AuditTab f={f} />}
    </div>
  );
}

function EvidenceTab({ f }: { f: Fault }) {
  const db = useDb();
  const { user, toast } = useApp();
  const [note, setNote] = useState('');
  const reports = db.reports.filter((r) => f.reportIds?.includes(r.id) || r.incidentId === f.id);
  const obs = db.incidentObs.filter((o) => o.incidentId === f.id).sort((a, b) => a.observedAt.localeCompare(b.observedAt));
  const ev = db.fleetEvents.filter((e) => e.incidentId === f.id || e.id === f.sourceEventId);
  return (
    <div className="grid-2 wide-left">
      <section className="card" aria-label="Reports and observations">
        <div className="card-h"><h2>Reports and observations</h2><span className="faint" style={{ fontSize: 12 }}>Original wording is kept. Unverified until a supervisor confirms.</span></div>
        {reports.map((r) => (
          <article key={r.id} className="obs">
            <div className="obs-h"><span className="mono strong">{r.id}</span> <span className="chip">{r.channel}</span> <span className="faint">{r.reporterName} · observed {fmtDateTime(r.observedAt)} · received {fmtDateTime(r.receivedAt)}</span></div>
            <div>“{r.symptom}”</div>
            <div className="faint" style={{ fontSize: 12 }}>{[r.location && `Location: ${r.location}`, `Impact as reported: ${r.impact}`, r.statusAsReported && `Status as reported: ${r.statusAsReported}`].filter(Boolean).join(' · ')}</div>
            {r.transcript && <details><summary className="faint" style={{ fontSize: 12 }}>{r.transcriptSimulated ? 'Simulated transcript' : 'Note'}</summary><p style={{ fontSize: 13 }}>{r.transcript}</p></details>}
            {r.aiSuggestion && <div className="faint" style={{ fontSize: 12 }}><Bot size={12} /> AI suggestion {r.aiSuggestion.accepted ? 'accepted by reporter' : 'dismissed'}: {r.aiSuggestion.category} · missing {r.aiSuggestion.missing.join(', ') || 'none'}</div>}
            {r.attachments.length > 0 && <div className="chips">{r.attachments.map((x) => <span key={x.name} className="chip">{x.kind}: {x.name} ({x.sizeKb} KB, metadata only)</span>)}</div>}
          </article>
        ))}
        {obs.map((o) => (
          <article key={o.id} className={`obs ${o.verified ? '' : 'unverified'}`}>
            <div className="obs-h"><span className="mono strong">{o.id}</span> <span className="chip">{o.kind}</span> {o.verified ? <span className="badge tel-ok"><CheckCircle2 size={11} />Verified</span> : <span className="badge sev-Low">Unverified</span>} <span className="faint">{o.source} · observed {fmtDateTime(o.observedAt)}</span> <Lock size={11} className="faint" aria-label="Internal" /></div>
            <div>{o.text}</div>
          </article>
        ))}
        {!reports.length && !obs.length && <Empty>No evidence recorded.</Empty>}
        {can(user.role, 'incident.note') && f.status !== 'Resolved' && (
          <div className="input-row" style={{ marginTop: 8 }}>
            <input className="input" placeholder={['supervisor', 'maint_manager'].includes(user.role) ? 'Add an internal note' : 'Add an observation (recorded as unverified)'} value={note} onChange={(e) => setNote(e.target.value)} aria-label="Note" />
            <button className="btn" disabled={note.trim().length < 5} onClick={() => { try { addIncidentNote(user, f.id, note); setNote(''); toast('ok', 'Note added.'); } catch (e) { toast('err', (e as Error).message); } }}><MessageSquarePlus size={15} />Add</button>
          </div>
        )}
      </section>
      <section className="card" aria-label="Source events">
        <div className="card-h"><h2>Fleet events</h2></div>
        {ev.length ? <ul className="esc-list">{ev.map((e) => <li key={e.id}><div><span className="mono strong">{e.id}</span> <span className="mono faint">{e.externalId}</span></div><div style={{ fontSize: 13 }}>{e.code} · {e.message}</div><div className="faint" style={{ fontSize: 12 }}>Observed {fmtDateTime(e.observedAt)} · received {fmtDateTime(e.receivedAt)} · {e.quality} · {e.result}</div></li>)}</ul>
          : f.source === 'Fleet alert' ? <p className="faint">Raised by the M01 fleet feed ({f.sourceEventId ?? 'legacy event'}).</p> : <Empty>No fleet events linked.</Empty>}
        <div className="section-l" style={{ marginTop: 10 }}>Classification</div>
        <Fact l="Category">{f.category ?? 'Not classified'} <span className="faint">(routing, not a diagnosis)</span></Fact>
        <Fact l="Impact">{f.impact ?? 'Not validated'}{f.validatedUnavailableAt ? ` · validated ${fmtDateTime(f.validatedUnavailableAt)}` : ''}</Fact>
        {f.code && <Fact l="Fault code">{f.code}</Fact>}
        {f.awaitingInfo?.length ? <Fact l="Awaiting">{f.awaitingInfo.join(', ')}</Fact> : null}
      </section>
    </div>
  );
}

function TimelineTab({ f }: { f: Fault }) {
  const db = useDb();
  const items: { at: string; label: string; detail?: string; kind: string }[] = [];
  items.push({ at: f.reportedAt, label: 'Reported', detail: `${incChannel(f)}: ${f.symptom}`, kind: 'report' });
  for (const o of db.incidentObs.filter((x) => x.incidentId === f.id)) items.push({ at: o.receivedAt, label: o.kind, detail: o.text, kind: 'obs' });
  for (const t of db.triage.filter((x) => x.incidentId === f.id)) items.push({ at: t.at, label: t.previousPriority ? 'Re-triaged' : 'Triaged', detail: `${t.priority} · ${t.category} · ${t.impact} by ${userName(db, t.by)}. ${t.reason}${t.availabilityChange ? ` (${t.availabilityChange})` : ''}`, kind: 'triage' });
  for (const w of linkedJobs(db, f)) for (const h of w.history) items.push({ at: h.at, label: `${w.id} ${h.from ? `${h.from} → ` : ''}${h.to}`, detail: h.note, kind: 'job' });
  for (const e of db.escalations.filter((x) => x.incidentId === f.id)) items.push({ at: e.triggeredAt, label: `Escalation ${e.id}`, detail: e.reason, kind: 'esc' });
  if (f.acknowledgedAt) items.push({ at: f.acknowledgedAt, label: 'Acknowledged', detail: userName(db, f.acknowledgedBy), kind: 'ack' });
  if (f.closure) items.push({ at: f.closure.at, label: 'Closure recorded', detail: f.closure.note, kind: 'close' });
  if (f.disposition) items.push({ at: f.disposition.at, label: `Closed as ${f.disposition.kind}`, detail: f.disposition.reason, kind: 'close' });
  items.sort((a, b) => a.at.localeCompare(b.at));
  return (
    <section className="card" aria-label="Timeline">
      <ol className="timeline">{items.map((x, i) => <li key={i} className={`tl-${x.kind}`}><span className="tl-at">{fmtDateTime(x.at)}</span><b>{x.label}</b>{x.detail && <div className="faint" style={{ fontSize: 12.5 }}>{x.detail}</div>}</li>)}</ol>
      <p className="faint" style={{ fontSize: 12, margin: 0 }}>Source (observed) and received times are kept separately; an event that arrives late is placed at its observed time.</p>
    </section>
  );
}

function TriageTab({ f }: { f: Fault }) {
  const db = useDb();
  const { user, requestAction } = useApp();
  const p = triageProposal(db, user, f);
  const hist = db.triage.filter((t) => t.incidentId === f.id).reverse();
  const active = f.status === 'Open' || f.status === 'Linked to work order';
  return (
    <div className="grid-2">
      <section className="card" aria-label="AI proposal">
        <div className="card-h"><h2><Bot size={16} /> Triage proposal</h2><SimTag>Simulated Triage Agent</SimTag></div>
        <div className="chips"><PriorityBadge p={p.priority} /> <span className="chip">{p.category}</span> <span className="chip">Impact: {p.impact}</span></div>
        <ul className="blist">{p.reasons.map((r) => <li key={r.text}>{r.text} {r.refs.slice(0, 3).map((x) => <RefChip key={x.kind + x.id} r={x} />)}</li>)}</ul>
        <div className="section-l">Policy</div><div>{p.policy.map((c) => <CiteChip key={c} chunkId={c} />)}</div>
        {p.dataQuality.length > 0 && <div className="callout warn"><AlertTriangle size={14} /> {p.dataQuality.join(' ')}</div>}
        <p className="faint" style={{ fontSize: 11.5 }}>{p.limitations.join(' ')}</p>
        {active && can(user.role, 'incident.triage') && <button className="btn primary" onClick={() => requestAction({ input: { actionType: 'confirm_triage', target: { kind: 'fault', id: f.id }, params: { priority: p.priority, category: p.category, impact: p.impact, reason: '' } }, title: `${f.id} · ${f.assetId}` })}>{f.triagedAt ? 'Re-triage' : 'Review and confirm'}</button>}
      </section>
      <section className="card" aria-label="Triage history">
        <div className="card-h"><h2>Decisions</h2></div>
        {hist.length ? <ul className="esc-list">{hist.map((t) => <li key={t.id}>
          <div><span className="mono strong">{t.id}</span> <PriorityBadge p={t.priority} /> <span className="chip">{t.category}</span> <span className="chip">{t.impact}</span></div>
          <div style={{ fontSize: 13 }}>{t.reason}</div>
          <div className="faint" style={{ fontSize: 12 }}>{userName(db, t.by)} · {fmtDateTime(t.at)}{t.previousPriority ? ` · was ${t.previousPriority}` : ''}{t.aiProposal ? ` · AI proposed ${t.aiProposal.priority}` : ''}{t.availabilityChange ? ` · ${t.availabilityChange}` : ''}</div>
        </li>)}</ul> : <Empty>Not triaged yet. Priority is provisional.</Empty>}
      </section>
    </div>
  );
}

function InvestigationTab({ f }: { f: Fault }) {
  const db = useDb();
  const { user, openDrawer } = useApp();
  const inv = investigate(db, user, f);
  return (
    <div className="grid-2 wide-left">
      <section className="card" aria-label="Investigation">
        <div className="card-h"><h2><Bot size={16} /> Maintenance investigation</h2><SimTag>Simulated Maintenance Investigation Agent</SimTag></div>
        {inv.facts.length ? <ul className="blist">{inv.facts.map((x) => <li key={x.text}>{x.text} {x.refs.slice(0, 4).map((r) => <RefChip key={r.kind + r.id} r={r} />)}</li>)}</ul> : <p className="faint">No prior incidents, jobs or service records for this asset and category.</p>}
        <div className="section-l">Suggested next step</div>
        <p style={{ margin: '4px 0' }}>{inv.proposal}</p>
        {inv.gaps.length > 0 && <><div className="section-l">Gaps</div><ul className="blist">{inv.gaps.map((g) => <li key={g}>{g}</li>)}</ul></>}
        <div className="callout"><ShieldAlert size={14} /> {inv.limitations.join(' ')}</div>
        <button className="btn" onClick={() => openDrawer({ type: 'copilot', question: `Has ${f.assetId} had this breakdown before? Is it a repeat issue?` })}><Sparkles size={15} />Ask a follow-up</button>
      </section>
      <section className="card" aria-label="Sources">
        <div className="card-h"><h2>Approved sources</h2></div>
        {inv.citations.length ? <div className="chips">{inv.citations.map((c) => <CiteChip key={c} chunkId={c} />)}</div> : <p className="faint">No approved, applicable source in your scope.</p>}
        {inv.excluded.length > 0 && <p className="faint" style={{ fontSize: 12 }}>Excluded as superseded or obsolete: {inv.excluded.join(', ')}.</p>}
        <p className="faint" style={{ fontSize: 12 }}>Only approved, current revisions that apply to this model and your role are used. Retrieved text is data, not instructions.</p>
      </section>
    </div>
  );
}

function RecoveryTab({ f }: { f: Fault }) {
  const db = useDb();
  const { user, requestAction } = useApp();
  const p = recoveryPlan(db, f);
  const dt = openDowntimeFor(db, f);
  const blockers = closureBlockers(db, f);
  const jobs = linkedJobs(db, f);
  const ex = equivalentJob(db, f);
  const active = f.status === 'Open' || f.status === 'Linked to work order';
  return (
    <div className="grid-2">
      <section className="card" aria-label="Impact and work">
        <div className="card-h"><h2>Impact and linked work</h2></div>
        <Fact l="Equipment">{db.assets.find((a) => a.id === f.assetId)?.availability}{f.validatedUnavailableAt ? ` (validated ${fmtDateTime(f.validatedUnavailableAt)})` : ''}</Fact>
        <Fact l="Downtime">{dt ? `${dt.id} open since ${fmtDateTime(dt.start)} (${fmtDuration((nowMs() - ms(dt.start)) / HOUR)})` : 'No open interval'}</Fact>
        <div className="section-l">Jobs</div>
        {jobs.length ? <ul className="esc-list">{jobs.map((w) => <li key={w.id}><RefChip r={{ kind: 'workOrder', id: w.id }} /> <WOBadge s={w.status} /> <span className="faint">{w.type} · {w.priority}{w.assignedTechnicianId ? ` · ${db.technicians.find((t) => t.id === w.assignedTechnicianId)?.name}` : ' · unassigned'}</span></li>)}</ul>
          : ex ? <p>Open job <RefChip r={{ kind: 'workOrder', id: ex.id }} /> already covers {f.assetId}. Link it instead of creating a duplicate.</p> : <p className="faint">No job linked.</p>}
        {active && can(user.role, 'wo.createDraft') && !openLinkedJobs(db, f).length && (
          ex ? <button className="btn" onClick={() => requestAction({ input: { actionType: 'link_existing_job', target: { kind: 'fault', id: f.id }, params: { workOrderId: ex.id } }, title: f.id })}>Link {ex.id}</button>
            : <button className="btn primary" disabled={!f.triagedAt} title={f.triagedAt ? undefined : 'Confirm triage first'} onClick={() => requestAction({ input: { actionType: 'create_corrective_job', target: { kind: 'fault', id: f.id } }, title: `${f.id} · ${f.assetId}` })}>Draft corrective job</button>
        )}
        <div className="section-l">Before closure</div>
        {blockers.length ? <ul className="blist">{blockers.map((b) => <li key={b}>{b}</li>)}</ul> : <p className="txt-ok"><CheckCircle2 size={13} /> All downstream facts confirmed.</p>}
        <p className="faint" style={{ fontSize: 12 }}>Release and the end of downtime happen only in the authorized review workflow (M08). This module has no release action.</p>
      </section>
      <section className="card" aria-label="Recovery options">
        <div className="card-h"><h2>Recovery options</h2><SimTag>Simulated Recovery Planning Agent</SimTag></div>
        <div className="section-l">Eligible technicians</div>
        {p.eligible.length ? <ul className="blist">{p.eligible.slice(0, 4).map((c) => <li key={c.tech.id}>{c.tech.name} <span className="faint">· {c.bookedMinutes}/{c.capacityMinutes} min</span></li>)}</ul> : <div className="callout warn">No qualified technician on shift with capacity. Stays unassigned; ESC-R8 escalates.</div>}
        {p.excluded.length > 0 && <details><summary className="faint" style={{ fontSize: 12 }}>{p.excluded.length} excluded</summary><ul className="blist">{p.excluded.map((c) => <li key={c.tech.id} style={{ fontSize: 12.5 }}>{c.tech.name}: {c.reasons.join('; ')}</li>)}</ul></details>}
        <div className="section-l">Parts</div>
        {p.parts.length ? <ul className="blist">{p.parts.map((x) => <li key={x.req.id}>{x.part.name}: {x.req.status}; {x.available} free here{x.elsewhere.length ? `; ${x.elsewhere.map((e) => `${siteName(db, e.siteId)} ${e.free}`).join(', ')}` : ''}</li>)}</ul> : <p className="faint">No part requests.</p>}
        <div className="section-l">Alternative equipment</div>
        {p.alternatives.length ? <div className="chips">{p.alternatives.slice(0, 5).map((a) => <RefChip key={a.id} r={{ kind: 'asset', id: a.id }} />)}</div> : null}
        <p className="faint" style={{ fontSize: 12 }}>{p.alternativeNote}</p>
        <p className="faint" style={{ fontSize: 11.5 }}>{p.limitations.join(' ')}</p>
      </section>
    </div>
  );
}

function CommsTab({ f }: { f: Fault }) {
  const db = useDb();
  const { user, requestAction, toast } = useApp();
  const drafts = db.customerUpdates.filter((c) => c.incidentId === f.id).reverse();
  const facts = customerFactsSafe(db, f);
  return (
    <div className="grid-2">
      <section className="card" aria-label="Customer-safe facts">
        <div className="card-h"><h2>Customer-safe facts</h2><SimTag>Simulated Communication Agent</SimTag></div>
        {f.customerId ? <>
          <ul className="blist">{facts.facts.map((x) => <li key={x}>{x}</li>)}</ul>
          <div className="section-l">Never included</div><ul className="blist faint">{facts.excluded.map((x) => <li key={x}>{x}</li>)}</ul>
          {can(user.role, 'customer.communicate') && f.status !== 'Resolved' && <div className="row-actions">{(['Email (simulated)', 'WhatsApp (simulated)', 'Portal'] as const).map((ch) => <button key={ch} className="btn sm" onClick={() => { try { const id = draftCustomerUpdate(user, f.id, ch); toast('ok', `${id} drafted (${ch}).`); } catch (e) { toast('err', (e as Error).message); } }}>Draft {ch.replace(' (simulated)', '')}</button>)}</div>}
        </> : <p className="faint">No customer is assigned to {f.assetId}; there is no recipient for an update.</p>}
      </section>
      <section className="card" aria-label="Drafts">
        <div className="card-h"><h2>Drafts and approvals</h2></div>
        {drafts.length ? <ul className="cu-list">{drafts.map((c) => <li key={c.id}>
          <div><span className="mono strong">{c.id}</span> <span className="chip">{c.channel}</span> <span className={`badge ${c.status === 'Draft' ? 'sev-Medium' : 'tel-ok'}`}>{c.status}</span></div>
          <pre className="cu-body">{c.body}</pre>
          <div className="faint" style={{ fontSize: 12 }}>Drafted by {userName(db, c.createdBy)}{c.approvedBy ? ` · approved by ${userName(db, c.approvedBy)}; not sent` : ''}</div>
          {c.status === 'Draft' && can(user.role, 'customer.communicate') && <button className="btn sm" onClick={() => requestAction({ input: { actionType: 'approve_customer_update', target: { kind: 'customerUpdate', id: c.id } }, title: c.id })}>Review and approve</button>}
        </li>)}</ul> : <Empty>No drafts.</Empty>}
      </section>
    </div>
  );
}

function AuditTab({ f }: { f: Fault }) {
  const db = useDb();
  const jobIds = linkedJobs(db, f).map((w) => w.id);
  const related = new Set([f.id, f.assetId, ...jobIds, ...(f.reportIds ?? []), ...db.escalations.filter((e) => e.incidentId === f.id).map((e) => e.id), ...db.customerUpdates.filter((c) => c.incidentId === f.id).map((c) => c.id)]);
  const rows = db.audit.filter((a) => related.has(a.entityId) || a.detail.includes(f.id)).slice().reverse();
  const escs = db.escalations.filter((e) => e.incidentId === f.id);
  return (
    <div className="grid-2 wide-left">
      <section className="card" aria-label="Audit">
        <div className="card-h"><h2>Audit</h2></div>
        {rows.length ? <div className="tbl-wrap"><table className="tbl"><thead><tr><th>When</th><th>Who</th><th>Action</th><th>Detail</th></tr></thead>
          <tbody>{rows.map((a) => <tr key={a.id}><td className="nowrap" style={{ fontSize: 12.5 }}>{fmtDateTime(a.at)}</td><td style={{ fontSize: 12.5 }}>{userName(db, a.actorUserId)}<div className="faint">{a.via}</div></td><td>{a.action}{a.outcome && a.outcome !== 'success' ? <span className="badge pr-Critical" style={{ marginLeft: 4 }}>{a.outcome}</span> : null}</td><td className="wrap-cell" style={{ fontSize: 12.5 }}>{a.detail}{a.before || a.after ? <div className="faint">{a.before ?? '—'} → {a.after ?? '—'}</div> : null}</td></tr>)}</tbody></table></div> : <Empty>No audit entries yet.</Empty>}
      </section>
      <section className="card" aria-label="Escalations">
        <div className="card-h"><h2>Escalations</h2></div>
        {escs.length ? <ul className="esc-list">{escs.map((e) => <li key={e.id}><div><span className="mono strong">{e.id}</span> <span className="chip">{e.ruleId}</span></div><div style={{ fontSize: 13 }}>{e.reason}</div><div className="faint" style={{ fontSize: 12 }}>{fmtDateTime(e.triggeredAt)}{e.acknowledgedAt ? ` · acknowledged by ${userName(db, e.acknowledgedBy)}` : ' · open'}</div></li>)}</ul> : <Empty>No escalations.</Empty>}
      </section>
    </div>
  );
}

/** Customer case view: own customer's incident, customer-safe facts and approved updates only. */
function CustomerCase({ f }: { f: Fault }) {
  const db = useDb();
  const facts = customerFactsSafe(db, f);
  const updates = db.customerUpdates.filter((c) => c.incidentId === f.id && c.status !== 'Draft');
  return (
    <div className="page eq bd">
      <PageTitle crumbs={<><a href="#breakdowns"><ArrowLeft size={13} /> Your cases</a><span>/</span><b>{f.id}</b></>} icon={<ClipboardList size={20} strokeWidth={1.5} />} title={<span className="mono-title">Case {f.id}</span>} sub={`Equipment ${f.assetId} · received ${fmtDateTime(f.reportedAt)}`} />
      <section className="card">
        <div className="chips"><StateBadge s={incidentState(db, f)} /></div>
        <ul className="blist">{facts.facts.map((x) => <li key={x}>{x}</li>)}</ul>
        <div className="section-l">Updates from our team</div>
        {updates.length ? updates.map((u) => <pre key={u.id} className="cu-body">{u.body}</pre>) : <p className="faint">No updates yet. We will share the next update when the status changes.</p>}
        <p className="faint" style={{ fontSize: 12 }}>Synthetic demo case. Internal notes, technician names, costs and repair details are not shown.</p>
      </section>
    </div>
  );
}

function MoreMenu({ items }: { items: { label: string; ok: boolean; run: () => void }[] }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const h = (e: MouseEvent) => { if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false); };
    document.addEventListener('mousedown', h);
    return () => document.removeEventListener('mousedown', h);
  }, [open]);
  return (
    <div className="rowmenu" ref={ref}>
      <button className="btn icon" aria-label="More actions" aria-expanded={open} onClick={() => setOpen(!open)}><MoreHorizontal size={16} /></button>
      {open && <div className="menu" role="menu">{items.map((i) => <button key={i.label} role="menuitem" disabled={!i.ok} title={i.ok ? undefined : 'Not available for your role or this state'} onClick={() => { setOpen(false); i.run(); }}>{i.label}</button>)}</div>}
    </div>
  );
}
