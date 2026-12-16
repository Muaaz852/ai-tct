import { FileText, Plus, Sparkles } from 'lucide-react';
import { useState } from 'react';
import { fmtDate } from '../../../domain/clock';
import { checkPolicyFields, intervalText, policyLabel, triggerText } from '../../../domain/pm';
import { can } from '../../../domain/rbac';
import type { PMPolicyDef } from '../../../domain/types';
import { useApp, useDb } from '../../app-state';
import { CiteChip, Empty } from '../../components/primitives';
import { PageTitle } from '../equipment/common';
import { PmStrip, PmTabs, PolicyBadge, userName } from './common';

export default function PmPolicies({ id }: { id?: string }) {
  const db = useDb();
  const { user, requestAction, openDrawer } = useApp();
  const [q, setQ] = useState('');
  const [st, setSt] = useState('all');
  const [typeId, setTypeId] = useState('all');
  const selected = id ? db.pmDefs.find((p) => p.id === id) : undefined;
  const rows = db.pmDefs.filter((p) => (st === 'all' || p.state === st) && (typeId === 'all' || p.typeIds.includes(typeId as never)) && `${p.code} ${p.name}`.toLowerCase().includes(q.toLowerCase()))
    .sort((a, b) => a.code.localeCompare(b.code) || b.revision - a.revision);
  const canDraft = can(user.role, 'pm.policy.draft');
  const docState = (p: PMPolicyDef) => {
    const k = db.knowledge.find((x) => x.id === p.sourceDoc && x.revision === p.sourceRevision);
    if (!k) return 'Missing';
    if (!k.audience.includes(user.role)) return 'Restricted (no access)';
    return `${k.id} rev ${k.revision} · ${k.status}`;
  };

  return (
    <div className="page eq bd">
      <PageTitle icon={<FileText size={20} strokeWidth={1.5} />} title={<>PM policies <span className="muted-serif">{db.pmDefs.filter((p) => p.state === 'Approved').length} approved.</span></>}
        sub="Only an approved, effective revision can start a schedule. Intervals below are demo fixtures. Old revisions are kept; open occurrences stay bound to the revision they started with."
        actions={<>
          <button className="btn" onClick={() => openDrawer({ type: 'copilot', question: 'Extract candidate policy fields from the approved demo schedule reference for GPU-90' })}><Sparkles size={15} />AI field extraction</button>
          {canDraft && <button className="btn primary" onClick={() => requestAction({ input: { actionType: 'pm_create_policy_draft', target: { kind: 'new', id: 'pmPolicy' }, params: { code: 'PM-DEMO-DATE-J', name: '', typeIds: ['GPU'], dateEvery: 14, dateUnit: 'days', cadence: 'fixed', sourceDoc: 'KB-PMX-101', sourceRevision: '2', sourceSection: 'Section 3' } }, title: 'New policy' })}><Plus size={15} />New policy draft</button>}
        </>} />
      <PmTabs current="preventive/policies" />
      <PmStrip />
      {selected ? <Detail p={selected} docState={docState(selected)} /> : (
        <section className="card">
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 8 }}>
            <input className="input" style={{ maxWidth: 240 }} placeholder="Search code or name" aria-label="Search policies" value={q} onChange={(e) => setQ(e.target.value)} />
            <select className="select" aria-label="State" value={st} onChange={(e) => setSt(e.target.value)}><option value="all">All states</option>{['Approved', 'Pending approval', 'Draft', 'Rejected', 'Superseded'].map((s) => <option key={s}>{s}</option>)}</select>
            <select className="select" aria-label="Category" value={typeId} onChange={(e) => setTypeId(e.target.value)}><option value="all">All categories</option>{db.equipmentTypes.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}</select>
          </div>
          {rows.length ? <div className="tbl-wrap"><table className="tbl"><thead><tr><th>Policy</th><th>Applies to</th><th>Trigger</th><th>Interval (fixture)</th><th>Cadence</th><th>Rev.</th><th>State</th><th>Assets</th><th>Source</th><th>Owner</th></tr></thead><tbody>
            {rows.map((p) => (
              <tr key={p.id} className="click" onClick={() => { location.hash = `preventive/policies/${encodeURIComponent(p.id)}`; }}>
                <td><a href={`#preventive/policies/${encodeURIComponent(p.id)}`}><b>{p.code}</b></a><div className="faint" style={{ fontSize: 11 }}>{p.name}</div></td>
                <td>{p.typeIds.join(', ')}{p.modelIds?.length ? ` · ${p.modelIds.length} model(s)` : ''}</td><td>{triggerText(p)}</td><td>{intervalText(p)}</td><td>{p.cadence === 'fixed' ? 'Fixed anchor' : 'Completion-based'}</td>
                <td>r{p.revision}</td><td><PolicyBadge s={p.state} /></td><td>{db.pmEnrollments.filter((e) => e.policyId === p.id && e.state === 'Active').length}</td><td>{docState(p)}</td><td>{userName(db, p.authorId)}</td>
              </tr>))}
          </tbody></table></div> : <Empty>No policy matches.</Empty>}
        </section>
      )}
    </div>
  );
}

function Detail({ p, docState }: { p: PMPolicyDef; docState: string }) {
  const db = useDb();
  const { user, requestAction } = useApp();
  const act = (actionType: any, title: string, params?: Record<string, unknown>) => requestAction({ input: { actionType, target: { kind: 'pmPolicy', id: p.id }, params }, title });
  const checks = checkPolicyFields(db, { code: p.code, name: p.name, typeIds: p.typeIds, dateEvery: p.date?.every, dateUnit: p.date?.unit, meterEvery: p.meter?.every, meterUnit: p.meter?.unit, combination: p.combination, cadence: p.cadence, sourceDoc: p.sourceDoc, sourceRevision: p.sourceRevision, sourceSection: p.sourceSection });
  const enrolled = db.pmEnrollments.filter((e) => e.policyId === p.id);
  const open = db.pmInstances.filter((i) => i.status === 'Scheduled' && i.boundPolicyId === p.id);
  const others = db.pmDefs.filter((x) => x.code === p.code && x.id !== p.id);
  return (
    <>
      <p><a href="#preventive/policies">← All policies</a></p>
      <section className="card">
        <div className="card-h"><h2>{policyLabel(p)} · {p.name}</h2><PolicyBadge s={p.state} /></div>
        <div className="facts">
          <div className="fact"><div className="f-l">Applicability</div><div className="f-v">{p.typeIds.join(', ')}{p.modelIds?.length ? `; models ${p.modelIds.join(', ')}` : '; by category and meter availability'}</div></div>
          <div className="fact"><div className="f-l">Trigger</div><div className="f-v">{triggerText(p)}: {intervalText(p)} <span className="chip sim">Demo fixture</span></div></div>
          <div className="fact"><div className="f-l">Cadence anchor</div><div className="f-v">{p.cadence === 'fixed' ? 'Fixed: previous approved target plus interval; late completion never shifts the series' : 'Completion-based: verified actual completion plus interval'}</div></div>
          <div className="fact"><div className="f-l">Calendar rules</div><div className="f-v">Asia/Riyadh local date, month-end clamped, upcoming horizon {p.marginDays} days{p.meter ? `, near-meter margin ${p.marginMeter} ${p.meter.unit}` : ''}</div></div>
          <div className="fact"><div className="f-l">Approved source</div><div className="f-v">{docState} · {p.sourceSection} {user.role !== 'planner' || docState.startsWith('KB') ? <CiteChip chunkId={`${p.sourceDoc}@${p.sourceRevision}#1`} /> : null}</div></div>
          <div className="fact"><div className="f-l">Template and effort</div><div className="f-v">{p.checklistRef} (reference) · planner estimate {p.estimatedHours} h · skills {p.skills.join(', ') || 'none specified'}</div></div>
          <div className="fact"><div className="f-l">Effective</div><div className="f-v">{fmtDate(p.effectiveFrom)}{p.effectiveTo ? ` to ${fmtDate(p.effectiveTo)}` : ''} · author {userName(db, p.authorId)}{p.approverId ? ` · reviewer ${userName(db, p.approverId)}` : ''}</div></div>
          <div className="fact"><div className="f-l">Impact preview</div><div className="f-v">{enrolled.length} enrollment(s), {open.length} open occurrence(s) bound to this revision{others.length ? `; other revisions: ${others.map((o) => `r${o.revision} ${o.state}`).join(', ')}` : ''}. Changing a revision never rewrites history.</div></div>
        </div>
        {p.reviewNote && <div className="callout" style={{ marginTop: 8 }}>Review note: {p.reviewNote}</div>}
        <div className="section-l">Source and interval checks</div>
        <ul className="checks">{checks.map((c) => <li key={c.label} className={c.ok ? 'ok' : 'bad'}><span><b>{c.label}</b>{c.detail ? <span className="faint"> · {c.detail}</span> : null}</span></li>)}</ul>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 8 }}>
          {p.state === 'Draft' && can(user.role, 'pm.policy.draft') && <button className="btn primary" onClick={() => act('pm_submit_policy', 'Submit for approval')}>Submit for approval</button>}
          {p.state === 'Pending approval' && can(user.role, 'pm.policy.approve') && <>
            <button className="btn primary" onClick={() => act('pm_review_policy', 'Approve', { decision: 'Approve', note: '' })}>Approve</button>
            <button className="btn" onClick={() => act('pm_review_policy', 'Reject', { decision: 'Reject', note: '' })}>Reject</button></>}
          {p.state === 'Pending approval' && !can(user.role, 'pm.policy.approve') && <span className="faint">Awaiting an authorized reviewer (not the author).</span>}
          {p.state === 'Approved' && can(user.role, 'pm.enroll.propose') || p.state === 'Approved' && can(user.role, 'pm.enroll') ? <a className="btn" href="#preventive/enrollments">Enroll an asset</a> : null}
        </div>
        <div className="section-l">History</div>
        <ul className="blist">{p.history.length ? p.history.map((h, i) => <li key={i}>{fmtDate(h.at)} · {userName(db, h.by)} · {h.text}</li>) : <li>Seeded as approved demo policy.</li>}</ul>
      </section>
    </>
  );
}
