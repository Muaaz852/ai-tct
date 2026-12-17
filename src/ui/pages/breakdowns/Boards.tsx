import { Activity, AlarmClock, BellRing, Clock, LifeBuoy, ListChecks, MailCheck, Package, PlayCircle, Repeat2, Sparkles, UserPlus, Wrench } from 'lucide-react';
import { useState } from 'react';
import { fmtDate, fmtDateTime } from '../../../domain/clock';
import { closureBlockers, incidentState, linkedJobs, openDowntimeFor, queryIncidents, repeatGroups } from '../../../domain/incidents';
import { can, inScope, ROLES } from '../../../domain/rbac';
import { triageProposal, recoveryPlan } from '../../../ai/incident-agents';
import { ActionError } from '../../../services/errors';
import { draftCustomerUpdate, dueEscalations, runEscalations, simulateLinkedJobEvent } from '../../../services/incidents';
import { advanceClock } from '../../../services/operations';
import { useApp, useDb } from '../../app-state';
import { CiteChip, Empty, RefChip, SimTag, WOBadge } from '../../components/primitives';
import { custName, ModeStrip, PageTitle, siteName } from '../equipment/common';
import { BdTabs, IncidentBadges, PriorityBadge, StateBadge, userName } from './common';

const M03_ENTITIES = ['fault', 'report', 'fleetEvent', 'correlation', 'escalation', 'customerUpdate', 'partsInquiry'];

/** S05 + S07: triage queue, escalations, customer communication drafts. */
export function TriagePage() {
  const db = useDb();
  const { user, requestAction, toast, openDrawer } = useApp();
  const [cuInc, setCuInc] = useState('');
  const [cuCh, setCuCh] = useState<'Email (simulated)' | 'WhatsApp (simulated)' | 'SMS (simulated)' | 'Portal'>('Email (simulated)');
  const active = queryIncidents(db, user, {});
  const untriaged = active.filter((f) => ['Reported', 'Awaiting Information'].includes(incidentState(db, f)));
  const due = dueEscalations(db).filter((x) => inScope(user, db, x.f.siteId));
  const escs = db.escalations.filter((e) => { const f = db.faults.find((x) => x.id === e.incidentId); return f && inScope(user, db, f.siteId); }).sort((a, b) => b.triggeredAt.localeCompare(a.triggeredAt));
  const drafts = db.customerUpdates.filter((c) => { const f = db.faults.find((x) => x.id === c.incidentId); return f && inScope(user, db, f.siteId); }).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const withCustomer = active.filter((f) => f.customerId);
  const act = (actionType: 'confirm_triage' | 'request_incident_info' | 'assign_incident_owner', id: string, params: Record<string, unknown>) => requestAction({ input: { actionType, target: { kind: 'fault', id }, params }, title: id });

  return (
    <div className="page eq bd">
      <PageTitle icon={<ListChecks size={20} strokeWidth={1.5} />} title="Triage and escalations"
        sub="AI proposals are recommendations from deterministic rules and approved policy. A supervisor confirms priority, category and impact; only a validated Unavailable impact changes equipment status." />
      <BdTabs current="breakdowns/triage" counts={{ 'breakdowns/triage': untriaged.length }} />
      <ModeStrip />

      <section className="card" aria-label="Needs triage">
        <div className="card-h"><h2>Needs triage <span className="faint">({untriaged.length})</span></h2><SimTag>Simulated Triage Agent</SimTag></div>
        {untriaged.length ? untriaged.map((f) => {
          const p = triageProposal(db, user, f);
          return (
            <article key={f.id} className="tri-card">
              <div className="tri-h"><a className="mono strong" href={`#breakdowns/${f.id}`}>{f.id}</a> <span className="mono">{f.assetId}</span> <span className="faint">· {siteName(db, f.siteId)} · {fmtDateTime(f.reportedAt)}</span> <StateBadge s={incidentState(db, f)} /></div>
              <div className="tri-sym">“{f.symptom}”</div>
              <div className="tri-prop">
                <div><div className="section-l">Proposed</div><PriorityBadge p={p.priority} /> <span className="chip">{p.category}</span> <span className="chip">Impact: {p.impact}</span></div>
                <div><div className="section-l">Because</div><ul className="blist">{p.reasons.map((r) => <li key={r.text}>{r.text} {r.refs.slice(0, 3).map((x) => <RefChip key={x.kind + x.id} r={x} />)}</li>)}</ul></div>
                <div><div className="section-l">Policy</div>{p.policy.map((c) => <CiteChip key={c} chunkId={c} />)}{p.dataQuality.length > 0 && <div className="faint" style={{ fontSize: 12, marginTop: 4 }}>{p.dataQuality.join(' ')}</div>}</div>
              </div>
              <p className="faint" style={{ fontSize: 11.5, margin: '4px 0' }}>{p.limitations.join(' ')}</p>
              <div className="row-actions">
                {can(user.role, 'incident.triage') && <button className="btn sm primary" onClick={() => act('confirm_triage', f.id, { priority: p.priority, category: p.category, impact: p.impact, reason: '' })}>Review and confirm triage</button>}
                {can(user.role, 'incident.acknowledge') && <button className="btn sm" onClick={() => act('request_incident_info', f.id, { items: (f.awaitingInfo ?? []).join(', ') || 'Location, Operational impact' })}>Request information</button>}
                {can(user.role, 'incident.assign') && !f.ownerUserId && <button className="btn sm" onClick={() => act('assign_incident_owner', f.id, { ownerUserId: '' })}><UserPlus size={13} />Assign owner</button>}
                <button className="btn sm ghost" onClick={() => openDrawer({ type: 'copilot', question: `What evidence supports the triage for ${f.id}?` })}><Sparkles size={13} />Ask why</button>
              </div>
            </article>
          );
        }) : <Empty>Every active incident in your scope is triaged.</Empty>}
      </section>

      <div className="grid-2">
        <section className="card" aria-label="Escalations">
          <div className="card-h"><h2><BellRing size={16} /> Escalations</h2>
            <span style={{ display: 'flex', gap: 6 }}>
              {can(user.role, 'demo.reset') && <button className="btn sm" onClick={() => { advanceClock(user, 1); toast('info', 'Demo clock advanced 1 hour.'); }}><Clock size={13} />+1 h demo clock</button>}
              {can(user.role, 'demo.reset') && <button className="btn sm primary" onClick={() => { const r = runEscalations(user); toast(r.created.length ? 'ok' : 'info', r.created.length ? `${r.created.length} escalation(s) raised: ${r.created.join(', ')}` : 'No new thresholds crossed. Existing escalations are not repeated.'); }}><AlarmClock size={13} />Run escalation check</button>}
            </span></div>
          <p className="faint" style={{ fontSize: 12.5, marginTop: 0 }}>Rules ESC-R1 to R9 (KB-INC-004). One notification per incident and rule; acknowledging an escalation does not hide the incident.</p>
          {due.length > 0 && <div className="callout warn" role="status">{due.length} threshold{due.length > 1 ? 's' : ''} crossed and not yet escalated: {due.map((x) => `${x.f.id} (${x.ruleId})`).join(', ')}.</div>}
          {escs.length ? <ul className="esc-list">{escs.map((e) => {
            const r = db.escalationRules.find((x) => x.id === e.ruleId);
            return (
              <li key={e.id} className={e.acknowledgedAt ? 'done' : ''}>
                <div><span className="mono strong">{e.id}</span> <RefChip r={{ kind: 'fault', id: e.incidentId }} /> <span className="chip">{e.ruleId} {r?.name}</span></div>
                <div style={{ fontSize: 13 }}>{e.reason}</div>
                <div className="faint" style={{ fontSize: 12 }}>To {ROLES[e.toRole].label} · {fmtDateTime(e.triggeredAt)}{e.acknowledgedAt ? ` · acknowledged by ${userName(db, e.acknowledgedBy)}` : ''}</div>
                {!e.acknowledgedAt && can(user.role, 'incident.acknowledge') && <button className="btn sm" onClick={() => requestAction({ input: { actionType: 'acknowledge_escalation', target: { kind: 'escalation', id: e.id } }, title: `${e.id} · ${e.incidentId}` })}>Acknowledge</button>}
              </li>
            );
          })}</ul> : <Empty>No escalations.</Empty>}
        </section>

        <section className="card" aria-label="Customer updates">
          <div className="card-h"><h2><MailCheck size={16} /> Customer updates</h2><SimTag>Simulated Communication Agent</SimTag></div>
          <p className="faint" style={{ fontSize: 12.5, marginTop: 0 }}>Drafts use verified, customer-permitted facts only. A different authorized user approves. Nothing is sent: external channels are not configured.</p>
          {can(user.role, 'customer.communicate') && (
            <div className="input-row" style={{ flexWrap: 'wrap' }}>
              <select className="select" aria-label="Incident for update" value={cuInc} onChange={(e) => setCuInc(e.target.value)}><option value="">Choose incident…</option>{withCustomer.map((f) => <option key={f.id} value={f.id}>{f.id} · {f.assetId} · {custName(db, f.customerId)}</option>)}</select>
              <select className="select" aria-label="Channel" value={cuCh} onChange={(e) => setCuCh(e.target.value as typeof cuCh)}>{['Email (simulated)', 'WhatsApp (simulated)', 'SMS (simulated)', 'Portal'].map((c) => <option key={c}>{c}</option>)}</select>
              <button className="btn sm primary" disabled={!cuInc} onClick={() => { try { const id = draftCustomerUpdate(user, cuInc, cuCh); toast('ok', `${id} drafted. Needs approval by another authorized user.`); } catch (e) { toast('err', e instanceof ActionError ? e.message : String(e)); } }}>Draft update</button>
            </div>
          )}
          {drafts.length ? <ul className="cu-list">{drafts.map((c) => (
            <li key={c.id}>
              <div><span className="mono strong">{c.id}</span> <RefChip r={{ kind: 'fault', id: c.incidentId }} /> <span className="chip">{c.channel}</span> <span className={`badge ${c.status === 'Draft' ? 'sev-Medium' : 'tel-ok'}`}>{c.status}</span></div>
              <pre className="cu-body">{c.body}</pre>
              <div className="faint" style={{ fontSize: 12 }}>Excluded: {c.excluded.join('; ')} · drafted by {userName(db, c.createdBy)}{c.approvedBy ? ` · approved by ${userName(db, c.approvedBy)}` : ''}</div>
              {c.status === 'Draft' && can(user.role, 'customer.communicate') && <button className="btn sm" onClick={() => requestAction({ input: { actionType: 'approve_customer_update', target: { kind: 'customerUpdate', id: c.id } }, title: c.id })}>Review and approve</button>}
            </li>
          ))}</ul> : <Empty>No drafts yet.</Empty>}
        </section>
      </div>
    </div>
  );
}

/** S06: corrective work coordination and recovery options. */
export function RecoveryPage() {
  const db = useDb();
  const { user, requestAction, toast } = useApp();
  const active = queryIncidents(db, user, {}).filter((f) => f.triagedAt);
  const demo = can(user.role, 'demo.reset');
  const sim = (wo: string, ev: 'parts_hold' | 'submit') => { try { simulateLinkedJobEvent(user, wo, ev); toast('info', ev === 'parts_hold' ? `${wo} put on hold for parts (simulated M05 event).` : `${wo} submitted for verification (simulated M07 event).`); } catch (e) { toast('err', (e as Error).message); } };
  return (
    <div className="page eq bd">
      <PageTitle icon={<LifeBuoy size={20} strokeWidth={1.5} />} title="Recovery and corrective work"
        sub="Options for each triaged incident: linked job, eligible technicians, parts and alternative equipment. Recommendations only: nothing here dispatches, substitutes, issues stock, purchases or releases equipment." />
      <BdTabs current="breakdowns/recovery" />
      <ModeStrip />
      {active.length ? active.map((f) => {
        const p = recoveryPlan(db, f);
        const dt = openDowntimeFor(db, f);
        const blockers = closureBlockers(db, f);
        return (
          <section key={f.id} className="card rec-card" aria-label={`Recovery for ${f.id}`}>
            <div className="card-h"><h2><a className="mono" href={`#breakdowns/${f.id}/recovery`}>{f.id}</a> <span className="mono faint">{f.assetId}</span> <span className="faint" style={{ fontWeight: 400, fontSize: 13 }}>· {siteName(db, f.siteId)}</span></h2><span className="badge-col"><IncidentBadges db={db} f={f} /></span></div>
            <div className="rec-grid">
              <div>
                <div className="section-l"><Wrench size={12} /> Linked work</div>
                {p.job ? <div><RefChip r={{ kind: 'workOrder', id: p.job.id }} /> <WOBadge s={p.job.status} />{p.job.assignedTechnicianId ? <span className="faint"> · {db.technicians.find((t) => t.id === p.job!.assignedTechnicianId)?.name}</span> : <span className="txt-warn"> · Unassigned</span>}{p.job.holdReason && <div className="faint" style={{ fontSize: 12 }}>Hold: {p.job.holdReason}. {p.job.holdNote}</div>}</div>
                  : <div className="faint">No open job. <a href={`#breakdowns/${f.id}/recovery`}>Preview a corrective job</a></div>}
                {dt && <div className="faint" style={{ fontSize: 12, marginTop: 4 }}>Downtime {dt.id} open since {fmtDateTime(dt.start)}</div>}
                {demo && p.job && (
                  <details className="demo-ctl" style={{ marginTop: 6 }}><summary><PlayCircle size={12} /> Demo: simulate linked-job events (M05/M07)</summary>
                    <button className="btn sm ghost" disabled={!['Triaged', 'Assigned', 'In Progress'].includes(p.job.status)} onClick={() => sim(p.job!.id, 'parts_hold')}>Put on hold for parts</button>
                    <button className="btn sm ghost" disabled={!['Assigned', 'In Progress'].includes(p.job.status)} onClick={() => sim(p.job!.id, 'submit')}>Technician submits work</button>
                  </details>
                )}
              </div>
              <div>
                <div className="section-l">Technicians at {siteName(db, f.siteId)}</div>
                {p.eligible.length ? <ul className="blist">{p.eligible.slice(0, 3).map((c) => <li key={c.tech.id}>{c.tech.name} <span className="faint">· {c.bookedMinutes}/{c.capacityMinutes} min{c.warnings.length ? ` · ${c.warnings[0]}` : ''}</span></li>)}</ul>
                  : <div className="callout warn" style={{ margin: 0 }}>No qualified technician is on shift with capacity. The job stays unassigned; escalation rule ESC-R8 applies.</div>}
                {p.excluded.length > 0 && <details><summary className="faint" style={{ fontSize: 12 }}>{p.excluded.length} excluded and why</summary><ul className="blist">{p.excluded.map((c) => <li key={c.tech.id} style={{ fontSize: 12.5 }}>{c.tech.name}: {c.reasons.join('; ')}</li>)}</ul></details>}
                {p.job && can(user.role, 'assignment.propose') && !p.job.assignedTechnicianId && p.eligible.length > 0 && <button className="btn sm" onClick={() => requestAction({ input: { actionType: 'submit_assignment_proposal', target: { kind: 'workOrder', id: p.job!.id }, params: { technicianId: p.eligible[0].tech.id } }, title: p.job!.id })}>Propose technician</button>}
              </div>
              <div>
                <div className="section-l"><Package size={12} /> Parts</div>
                {p.parts.length ? <ul className="blist">{p.parts.map((x) => <li key={x.req.id} style={{ fontSize: 13 }}>{x.part.name} ×{x.req.qty} · <b className={x.available < x.req.qty ? 'txt-bad' : ''}>{x.req.status}</b> · {x.available} free here{x.elsewhere.length ? `; free at ${x.elsewhere.map((e) => `${siteName(db, e.siteId)} (${e.free})`).join(', ')}` : '; none elsewhere'}
                  {can(user.role, 'followup.request') && x.req.status === 'Short' && <div><button className="btn sm" onClick={() => requestAction({ input: { actionType: 'draft_parts_inquiry', target: { kind: 'fault', id: f.id }, params: { partId: x.part.id, note: x.elsewhere.length ? `Can ${siteName(db, x.elsewhere[0].siteId)} transfer one?` : 'Expected availability?' } }, title: `${f.id} · ${x.part.name}` })}>Draft inquiry to stores</button></div>}</li>)}</ul>
                  : <div className="faint">No part requests on the linked job.</div>}
                <div className="faint" style={{ fontSize: 11.5 }}>Stock is read-only here. Reservation, transfer and purchase run in Parts & Inventory (M09).</div>
              </div>
              <div>
                <div className="section-l">Alternative equipment</div>
                {p.alternatives.length ? <div className="chips">{p.alternatives.slice(0, 5).map((a) => <RefChip key={a.id} r={{ kind: 'asset', id: a.id }} />)}</div> : null}
                <div className="faint" style={{ fontSize: 12 }}>{p.alternativeNote}</div>
              </div>
            </div>
            {blockers.length > 0 && <div className="faint" style={{ fontSize: 12, marginTop: 6 }}>Before closure: {blockers.join(' · ')}</div>}
          </section>
        );
      }) : <section className="card"><Empty>No triaged active incidents in your scope.</Empty></section>}
    </div>
  );
}

/** S08: repeat faults (same asset and category within the window). */
export function RepeatFaultsPage() {
  const db = useDb();
  const { user, openDrawer } = useApp();
  const [days, setDays] = useState(60);
  const groups = repeatGroups(db, user, days);
  const max = Math.max(3, ...groups.map((g) => g.incidents.length));
  return (
    <div className="page eq bd">
      <PageTitle icon={<Repeat2 size={20} strokeWidth={1.5} />} title={<>{groups.filter((g) => g.level === 'Repeat fault').length} repeat-fault pattern{groups.filter((g) => g.level === 'Repeat fault').length === 1 ? '' : 's'} <span className="muted-serif">in {days} days.</span></>}
        sub="Same asset and normalized category within the window. Three or more is a repeat fault; two is on watch. This is correlation from records, not a confirmed root cause."
        actions={<select className="select" aria-label="Window" value={days} onChange={(e) => setDays(Number(e.target.value))}>{[30, 60, 90].map((d) => <option key={d} value={d}>{d} days</option>)}</select>} />
      <BdTabs current="breakdowns/repeat-faults" />
      <ModeStrip />
      <section className="card" aria-label="Repeat-fault groups">
        {groups.length ? (
          <div className="tbl-wrap"><table className="tbl rep-tbl">
            <caption className="sr-only">Incident count per asset and category in the window</caption>
            <thead><tr><th>Asset · category</th><th>Incidents in window</th><th>Level</th><th>Incident IDs</th><th>Linked jobs</th><th>Downtime</th><th>First · last</th><th><span className="sr-only">Actions</span></th></tr></thead>
            <tbody>{groups.map((g) => (
              <tr key={g.asset.id + g.category}>
                <td><a className="mono strong" href={`#equipment/${g.asset.id}/history`}>{g.asset.id}</a><div className="faint" style={{ fontSize: 12 }}>{g.category} · {siteName(db, g.asset.siteId)}</div></td>
                <td style={{ minWidth: 160 }}><div className="hbar" role="img" aria-label={`${g.incidents.length} incidents`}><span style={{ width: `${(g.incidents.length / max) * 100}%` }} /><b>{g.incidents.length}</b></div></td>
                <td><span className={`badge ${g.level === 'Repeat fault' ? 'pr-High' : 'sev-Low'}`}>{g.level}</span></td>
                <td>{g.incidents.map((f) => <RefChip key={f.id} r={{ kind: 'fault', id: f.id }} />)}</td>
                <td className="mono" style={{ fontSize: 12 }}>{g.jobs.map((w) => w.id).join(', ') || <span className="faint">None</span>}</td>
                <td className="num">{Math.round(g.downtimeHours)} h</td>
                <td className="nowrap" style={{ fontSize: 12.5 }}>{fmtDate(g.firstAt)} · {fmtDate(g.lastAt)}</td>
                <td><button className="btn sm ghost" onClick={() => openDrawer({ type: 'copilot', question: `Has ${g.asset.id} had this breakdown before? Is it a repeat issue?` })}><Sparkles size={13} />Ask</button></td>
              </tr>
            ))}</tbody>
          </table></div>
        ) : <Empty>No repeated incidents in this window.</Empty>}
        <p className="faint" style={{ fontSize: 12, margin: 0 }}>A repeat-fault pattern triggers ESC-R7 to the maintenance manager and drafts an investigation job (not a corrective repeat) when a job is created from the incident. Engineering review decides any cause.</p>
      </section>
    </div>
  );
}

/** M03 activity: audit and automation runs for incident records. */
export function IncidentActivityPage() {
  const db = useDb();
  const { user } = useApp();
  const audit = db.audit.filter((a) => M03_ENTITIES.includes(a.entity as string) || /incident|fault report|corrective job|escalat|customer update/i.test(a.action)).filter((a) => {
    if (a.entity === 'fault') { const f = db.faults.find((x) => x.id === a.entityId); return !f || inScope(user, db, f.siteId); }
    return true;
  }).slice(-120).reverse();
  const runs = db.automationRuns.filter((r) => ['AR-16', 'AR-17', 'AR-18', 'AR-19', 'AR-20', 'AR-21', 'AR-22', 'AR-23', 'AR-03'].includes(r.ruleId)).slice(-40).reverse();
  return (
    <div className="page eq bd">
      <PageTitle icon={<Activity size={20} strokeWidth={1.5} />} title="Incident activity" sub="Every governed action, rejection and automation run for breakdown records. Entries are append-only." />
      <BdTabs current="breakdowns/activity" />
      <div className="grid-2 wide-left">
        <section className="card" aria-label="Audit">
          <div className="card-h"><h2>Audit log</h2></div>
          {audit.length ? <div className="tbl-wrap"><table className="tbl">
            <thead><tr><th>When</th><th>Who</th><th>Action</th><th>Record</th><th>Detail</th></tr></thead>
            <tbody>{audit.map((a) => <tr key={a.id}><td className="nowrap" style={{ fontSize: 12.5 }}>{fmtDateTime(a.at)}</td><td style={{ fontSize: 12.5 }}>{userName(db, a.actorUserId)}<div className="faint">{a.via}</div></td>
              <td>{a.action}{a.outcome && a.outcome !== 'success' ? <span className="badge pr-Critical" style={{ marginLeft: 4 }}>{a.outcome}</span> : null}</td><td className="mono" style={{ fontSize: 12 }}>{a.entityId}</td><td className="wrap-cell" style={{ fontSize: 12.5 }}>{a.detail}{a.before || a.after ? <div className="faint">{a.before ?? '—'} → {a.after ?? '—'}</div> : null}</td></tr>)}</tbody>
          </table></div> : <Empty>No incident activity yet.</Empty>}
        </section>
        <section className="card" aria-label="Automation runs">
          <div className="card-h"><h2>Automation runs</h2></div>
          {runs.length ? <ul className="esc-list">{runs.map((r) => <li key={r.id}><div><span className="chip">{r.ruleId}</span> <b>{r.outcome}</b></div><div style={{ fontSize: 12.5 }}>{r.detail}</div><div className="faint" style={{ fontSize: 11.5 }}>{fmtDateTime(r.at)} · key {r.idempotencyKey}</div></li>)}</ul> : <Empty>No runs yet.</Empty>}
        </section>
      </div>
    </div>
  );
}
export { linkedJobs };
