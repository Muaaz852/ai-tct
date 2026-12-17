import { BarChart3, FileSignature, MessageSquare, Timer } from 'lucide-react';
import { useState } from 'react';
import { accountReport, commitmentView, draftAgreementRule, draftCustomerUpdate } from '../../../ai/customer-agent';
import { fmtDate, fmtDateTime } from '../../../domain/clock';
import { agreementAuthorityOf, customerVisible, riskSignals, scopedCommitments, visibleCustomers } from '../../../domain/customers';
import { can } from '../../../domain/rbac';
import type { CommitmentStatus } from '../../../domain/types';
import { useDb } from '../../app-state';
import { Empty } from '../../components/primitives';
import { PageTitle, siteName } from '../equipment/common';
import { who, WoLink } from '../workorders/common';
import { useAct } from './Accounts';
import { CmStrip, CmtBadge, CmTabs, CmtLink, CustLink, NoAccess, StatusBadge, useCmAccess } from './common';

const STATES: CommitmentStatus[] = ['Overdue', 'At Risk', 'On Track', 'Met', 'Missed', 'Not configured', 'Review required', 'Cancelled'];

/** S08: commitment register with engine status and remaining time. */
export function CmCommitments({ filter, customer }: { filter?: string; customer?: string }) {
  const db = useDb();
  const user = useCmAccess();
  const [f, setF] = useState(filter ?? '');
  const [c, setC] = useState(customer ?? '');
  if (!user) return <NoAccess />;
  const rows = scopedCommitments(db, user, c || undefined).map((i) => commitmentView(db, i)).filter((v) => !f || v.status === f)
    .sort((a, b) => STATES.indexOf(a.status) - STATES.indexOf(b.status) || (a.adjustedDue ?? '').localeCompare(b.adjustedDue ?? ''));
  return (
    <div className="page eq bd">
      <PageTitle icon={<Timer size={20} strokeWidth={1.5} />} title={`${rows.length} service commitments`} sub="One instance per qualifying job and rule, bound at creation. Status is calculated from the bound rule, calendar revision, approved pauses and qualifying events only." />
      <CmTabs current="customers/commitments" />
      <CmStrip />
      <div className="form-grid" style={{ marginBottom: 8 }}>
        <label>Status<select className="select" value={f} onChange={(e) => setF(e.target.value)}><option value="">All</option>{STATES.map((s) => <option key={s}>{s}</option>)}</select></label>
        <label>Customer<select className="select" value={c} onChange={(e) => setC(e.target.value)}><option value="">All in scope</option>{visibleCustomers(db, user).map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}</select></label>
      </div>
      {rows.length ? <div className="tbl-wrap"><table className="tbl"><thead><tr><th>Commitment</th><th>Status</th><th>Type</th><th>Job</th><th>Customer</th><th>Site</th><th>Basis</th><th>Due (adjusted)</th><th>Remaining / outcome</th></tr></thead>
        <tbody>{rows.map((v) => <tr key={v.id}><td><CmtLink id={v.id} /></td><td><CmtBadge s={v.status} /></td><td>{v.kind}</td><td><WoLink id={v.workOrderId} /></td><td>{db.customers.find((x) => x.id === v.customerId)?.name}</td><td>{siteName(db, v.siteId)}</td><td>{v.basis ?? '—'}</td>
          <td>{fmtDateTime(v.adjustedDue)}{v.adjustedDue !== v.originalDue && <div className="faint" style={{ fontSize: 11 }}>original {fmtDateTime(v.originalDue)}</div>}</td>
          <td>{v.remaining ?? (v.completion ? `${v.completion.at.slice(0, 16).replace('T', ' ')}Z via ${v.completion.source}` : v.status === 'Not configured' || v.status === 'Review required' ? v.trace[v.trace.length - 1] : '—')}</td></tr>)}</tbody></table></div> : <Empty>No commitments match.</Empty>}
    </div>
  );
}

/** S09: commitment detail: calculation trace, events, pauses, evidence and governed actions. */
export function CmCommitment({ id }: { id: string }) {
  const db = useDb();
  const user = useCmAccess();
  const act = useAct();
  if (!user) return <NoAccess />;
  const i = scopedCommitments(db, user).find((x) => x.id === id);
  if (!i) return <div className="page eq bd"><CmTabs current="customers/commitments" /><div className="callout warn">That commitment is not available in your authorized scope.</div></div>;
  const v = commitmentView(db, i);
  const open = ['On Track', 'At Risk', 'Overdue'].includes(v.status);
  const rule = db.agreements.find((x) => x.id === i.versionId)?.rules.find((r) => r.id === i.ruleId);
  const sig = riskSignals(db, i);
  const commit = can(user.role, 'cust.commit');
  return (
    <div className="page eq bd">
      <PageTitle icon={<Timer size={20} strokeWidth={1.5} />} title={<>{i.kind} commitment {i.id} <CmtBadge s={v.status} /></>} sub={<>Job <WoLink id={i.workOrderId} /> · <CustLink id={i.customerId} label={db.customers.find((c) => c.id === i.customerId)?.name} /> · {siteName(db, i.siteId)} · {v.remaining ?? (v.completion ? `completed ${fmtDateTime(v.completion.at)}` : '')}</>}
        crumbs={<a href="#customers/commitments">Commitments</a>}
        actions={<>{open && commit && rule?.pauseReasons.length ? <button className="btn" onClick={() => act(`Pause ${i.id}`, 'cm_pause', { kind: 'commitment', id: i.id })}>Apply pause</button> : null}
          {commit && i.kind === 'Response' && <button className="btn" onClick={() => act(`Record response for ${i.id}`, 'cm_milestone', { kind: 'commitment', id: i.id })}>Record response</button>}
          <button className="btn" onClick={() => act(`Follow-up for ${i.id}`, 'cm_followup', { kind: 'commitment', id: i.id }, { ownerUserId: db.customers.find((c) => c.id === i.customerId)?.coordinatorId })}>Internal follow-up</button></>} />
      <CmTabs current="customers/commitments" />
      <CmStrip />
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(320px, 1fr))', gap: 12 }}>
        <section className="card" aria-label="Calculation"><h2 className="card-title">Calculation</h2>
          <div className="facts" style={{ fontSize: 13 }}>
            <div>Rule: <b>{i.ruleId ?? '—'}</b> in {i.versionId ?? '—'} {rule && <span className="faint">({rule.sourceRef})</span>}</div>
            <div>Basis: {i.basis ?? '—'}{i.calendarRevision ? ` · calendar rev ${i.calendarRevision}` : ''} · risk threshold {i.riskMinutes ?? 0} min</div>
            <div>Trigger: {fmtDateTime(i.triggerAt)}</div>
            <div>Original due: {fmtDateTime(i.originalDue)}</div>
            <div>Adjusted due: <b>{fmtDateTime(i.adjustedDue)}</b></div>
            <div>Completion: {rule?.completion ?? '—'}</div>
          </div>
          <h3 style={{ fontSize: 12, marginTop: 8 }}>Trace</h3><ol className="faint" style={{ fontSize: 12, paddingInlineStart: 18 }}>{i.trace.map((t) => <li key={t}>{t}</li>)}</ol></section>
        <section className="card" aria-label="Events"><h2 className="card-title">Events and pauses</h2>
          <ul className="blist">{db.commitmentEvents.filter((e) => e.instanceId === i.id).map((e) => <li key={e.id} style={e.supersededBy ? { opacity: 0.55 } : undefined}><span>{e.type}{e.supersededBy ? ` (superseded by ${e.supersededBy})` : ''}<div className="faint" style={{ fontSize: 11 }}>{e.id} · occurred {fmtDateTime(e.occurredAt)} · recorded {fmtDateTime(e.recordedAt)} · {who(db, e.by)} · {e.sourceRef}{e.fixture ? ' · seeded fixture' : ''}{e.note ? ` · ${e.note}` : ''}</div></span></li>)}
            {db.clockPauses.filter((p) => p.instanceId === i.id).map((p) => <li key={p.id}><span>Pause {p.id}: {p.reason}<div className="faint" style={{ fontSize: 11 }}>{fmtDateTime(p.start)} → {fmtDateTime(p.end)} · approved by {who(db, p.approvedBy)} · {p.note}</div></span></li>)}</ul>
          {db.serviceEscalations.filter((e) => e.instanceId === i.id).map((e) => <div key={e.id} className="callout warn" style={{ fontSize: 12 }}>Escalation {e.id} ({e.level}) to {who(db, e.ownerId)} at {fmtDateTime(e.at)} · {e.status}</div>)}</section>
        <section className="card" aria-label="Evidence"><h2 className="card-title">Risk evidence <span className="badge sim">Advisory</span></h2>
          {sig.length ? <ul className="blist">{sig.map((s) => <li key={s.text}><span>{s.text}<div className="faint" style={{ fontSize: 11 }}>Owner: {s.owner}</div></span></li>)}</ul> : <Empty>No blocker recorded.</Empty>}
          <p className="faint" style={{ fontSize: 11 }}>Evidence comes from M05 jobs, M09 part requests and M08 release state. It never changes the deterministic status.</p></section>
      </div>
    </div>
  );
}

/** S07: agreement versions, rules and the AI extraction assistant. */
export function CmAgreements() {
  const db = useDb();
  const user = useCmAccess();
  const act = useAct();
  const [ex, setEx] = useState('');
  if (!user) return <NoAccess />;
  const custs = visibleCustomers(db, user);
  const vs = db.agreements.filter((v) => custs.some((c) => c.id === v.customerId));
  const draft = ex ? draftAgreementRule(db, user, ex) : null;
  return (
    <div className="page eq bd">
      <PageTitle icon={<FileSignature size={20} strokeWidth={1.5} />} title={`${vs.filter((v) => v.status === 'Effective').length} effective agreement versions`} sub="Only an Effective version with complete rules creates targets. New versions apply to work created on or after their effective time; nothing bound earlier is recalculated." />
      <CmTabs current="customers/agreements" />
      <CmStrip />
      <div className="tbl-wrap"><table className="tbl"><thead><tr><th>Version</th><th>Customer</th><th>Status</th><th>Effective</th><th>Rules</th><th>Drafted / approved</th><th /></tr></thead>
        <tbody>{vs.map((v) => { const auth = agreementAuthorityOf(db, user.id, v.customerId); return <tr key={v.id}><td><b>{v.id}</b><div className="faint" style={{ fontSize: 11 }}>{v.title}</div></td><td><CustLink id={v.customerId} /></td><td><StatusBadge s={v.status} /></td>
          <td>{v.effectiveFrom ? fmtDate(v.effectiveFrom) : '—'}{v.effectiveTo ? ` → ${fmtDate(v.effectiveTo)}` : ''}</td>
          <td style={{ fontSize: 12 }}>{v.rules.map((r) => <div key={r.id}>{r.id}: {r.kind}, {r.basis}{r.calendarId ? ` (${r.calendarId}${db.calendars.find((c) => c.id === r.calendarId)?.verified ? '' : ', unverified'})` : ''}, P1 {r.hours.P1} · P2 {r.hours.P2} · P3 {r.hours.P3} · P4 {r.hours.P4} h</div>)}</td>
          <td style={{ fontSize: 12 }}>{who(db, v.draftedBy)}{v.approvedBy ? ` / ${who(db, v.approvedBy)}` : ''}</td>
          <td>{(v.status === 'Draft' || v.status === 'In Review') && can(user.role, 'cust.agreement') && <button className="btn sm" title={auth.why ?? ''} onClick={() => act(`Approve ${v.id}`, 'cm_agreement_approve', { kind: 'agreement', id: v.id })}>Review & approve</button>}</td></tr>; })}</tbody></table></div>
      <section className="card" aria-label="Agreement extraction assistant"><h2 className="card-title">Agreement extraction <span className="badge sim">Simulated</span></h2>
        <div className="form-grid"><label>Customer<select className="select" value={ex} onChange={(e) => setEx(e.target.value)}><option value="">Choose…</option>{custs.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</select></label></div>
        {draft && <>{draft.proposals.map((p) => <div key={p.source} style={{ fontSize: 13, marginTop: 6 }}><b>{p.kind}</b> · {p.basis} · {Object.entries(p.hours).map(([k, h]) => `${k} ${h} h`).join(', ')} <span className="chip ref">{p.source}</span> <span className="faint">{p.confidence}</span></div>)}
          {draft.flags.map((f) => <div key={f} className="callout warn" style={{ fontSize: 12 }}>{f}</div>)}
          <p className="faint" style={{ fontSize: 11 }}>{draft.notice} Only that customer's extracts were searched.</p></>}</section>
    </div>
  );
}

/** S10: customer update drafts, approval and delivery state. */
export function CmUpdates() {
  const db = useDb();
  const user = useCmAccess();
  const act = useAct();
  const [wo, setWo] = useState('');
  if (!user) return <NoAccess />;
  const custs = visibleCustomers(db, user);
  const drafts = db.commDrafts.filter((d) => custs.some((c) => c.id === d.customerId)).slice().reverse();
  const jobs = db.workOrders.filter((w) => w.customerId && customerVisible(db, user, db.customers.find((c) => c.id === w.customerId)) && !['Closed', 'Cancelled'].includes(w.status) && scopedCommitments(db, user, w.customerId).some((i) => i.workOrderId === w.id));
  let gen: ReturnType<typeof draftCustomerUpdate> | null = null;
  try { gen = wo ? draftCustomerUpdate(db, user, wo) : null; } catch { gen = null; }
  const comm = can(user.role, 'cust.comm');
  return (
    <div className="page eq bd">
      <PageTitle icon={<MessageSquare size={20} strokeWidth={1.5} />} title={`${drafts.filter((d) => d.status === 'Draft').length} update drafts awaiting approval`} sub="Drafts use customer-safe facts only. Approval re-checks the recipient. No external channel is configured, so approved updates stay pending delivery. An update is never a qualified response." />
      <CmTabs current="customers/updates" />
      <CmStrip />
      {comm && <section className="card" aria-label="Draft assistant"><h2 className="card-title">Draft from job facts <span className="badge sim">Simulated</span></h2>
        <div className="form-grid"><label>Job<select className="select" value={wo} onChange={(e) => setWo(e.target.value)}><option value="">Choose…</option>{jobs.map((w) => <option key={w.id} value={w.id}>{w.id} · {w.assetId} · {db.customers.find((c) => c.id === w.customerId)?.name}</option>)}</select></label></div>
        {gen && <><p style={{ fontSize: 13 }}>"{gen.text}"</p><div className="faint" style={{ fontSize: 12 }}>Facts: {gen.facts.join('; ')} · Redacted: {gen.redactions.join(', ')} · Unknown: {gen.unknowns.join('; ')}</div>
          {gen.contactId ? <button className="btn" style={{ marginTop: 6 }} onClick={() => act(`Save update draft for ${gen!.workOrderId}`, 'cm_update_save', { kind: 'customer', id: gen!.customerId }, { workOrderId: gen!.workOrderId, contactId: gen!.contactId, text: gen!.text, facts: gen!.facts.join('|'), aiDrafted: true })}>Save as draft</button> : <div className="callout warn">No verified recipient covers this site.</div>}</>}</section>}
      {drafts.length ? drafts.map((d) => { const ct = db.contacts.find((x) => x.id === d.contactId); return <section key={d.id} className="card" aria-label={d.id}>
        <h2 className="card-title">{d.id} <StatusBadge s={d.status} /> <CustLink id={d.customerId} label={db.customers.find((c) => c.id === d.customerId)?.name} /> {d.workOrderId && <WoLink id={d.workOrderId} />} {d.aiDrafted && <span className="badge sim">AI-drafted</span>}</h2>
        <p style={{ fontSize: 13 }}>{d.text}</p>
        <div className="faint" style={{ fontSize: 12 }}>To {ct?.name ?? d.contactId} ({ct?.status}) via {d.channel} · {d.delivery} · created {fmtDateTime(d.createdAt)} by {who(db, d.createdBy)}{d.approvedBy ? ` · approved by ${who(db, d.approvedBy)}` : ''}</div>
        {d.status === 'Draft' && comm && <button className="btn sm" style={{ marginTop: 6 }} onClick={() => act(`Approve ${d.id}`, 'cm_update_approve', { kind: 'commDraft', id: d.id })}>Review & approve</button>}
      </section>; }) : <Empty>No updates yet.</Empty>}
    </div>
  );
}

/** S11: attainment report draft per customer. */
export function CmReports() {
  const db = useDb();
  const user = useCmAccess();
  if (!user) return <NoAccess />;
  const custs = visibleCustomers(db, user).filter((c) => c.status !== 'Draft');
  return (
    <div className="page eq bd">
      <PageTitle icon={<BarChart3 size={20} strokeWidth={1.5} />} title="Service attainment (internal draft)" sub="Attainment = Met ÷ (Met + Missed) for instances triggered in the last 30 days. Open and not-configured instances are excluded and shown. No penalty or credit is calculated." />
      <CmTabs current="customers/reports" />
      <CmStrip />
      <div className="tbl-wrap"><table className="tbl"><thead><tr><th>Customer</th><th>Met</th><th>Missed</th><th>Attainment</th><th>Open</th><th>Not configured</th></tr></thead>
        <tbody>{custs.map((c) => { const r = accountReport(db, user, c.id); return <tr key={c.id}><td><CustLink id={c.id} label={c.name} /></td><td className="mono">{r.met}</td><td className="mono">{r.missed}</td><td>{r.attainment}</td><td className="mono">{r.open}</td><td className="mono">{r.notConfigured}</td></tr>; })}</tbody></table></div>
      <p className="faint" style={{ fontSize: 12 }}>Small samples: a single missed commitment moves attainment a lot. Sharing with a customer needs approval and is not available in this demo.</p>
      {custs.length === 0 && <Empty>No customers in scope.</Empty>}
    </div>
  );
}
