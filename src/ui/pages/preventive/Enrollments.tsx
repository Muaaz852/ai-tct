import { Link2, Plus } from 'lucide-react';
import { useState } from 'react';
import { fmtDate, fmtDateTime, isoDay, nowMs } from '../../../domain/clock';
import { isPassive, primaryMeter } from '../../../domain/equipment';
import { applicability, dueState, estimateThreshold, intervalText, policyLabel, policyOf } from '../../../domain/pm';
import { can, siteScope } from '../../../domain/rbac';
import { useApp, useDb } from '../../app-state';
import { Empty } from '../../components/primitives';
import { PageTitle, siteName } from '../equipment/common';
import { AssetLink, DueBadge, OccLink, PmStrip, PmTabs, PolicyLink, targetText } from './common';

export default function PmEnrollments({ asset }: { asset?: string }) {
  const db = useDb();
  const { user, requestAction } = useApp();
  const sites = siteScope(user, db);
  const [q, setQ] = useState('');
  const [pickAsset, setPickAsset] = useState(asset ?? '');
  const [pickPolicy, setPickPolicy] = useState('');
  const visible = (id: string) => { const a = db.assets.find((x) => x.id === id); return !!a && sites.includes(a.siteId); };
  const rows = db.pmEnrollments.filter((e) => visible(e.assetId) && `${e.id} ${e.assetId} ${policyOf(db, e.policyId)?.code}`.toLowerCase().includes(q.toLowerCase()));
  const a = db.assets.find((x) => x.id === (asset || pickAsset));
  const canEnroll = can(user.role, 'pm.enroll') || can(user.role, 'pm.enroll.propose');
  const policy = policyOf(db, pickPolicy);
  const approved = db.pmDefs.filter((p) => p.state === 'Approved');
  const start = () => {
    if (!a || !policy) return;
    const m = primaryMeter(db, a);
    requestAction({ input: { actionType: 'pm_confirm_enrollment', target: { kind: 'asset', id: a.id }, params: { policyId: policy.id, baselineDate: policy.date ? isoDay(nowMs()) : undefined, baselineMeter: policy.meter ? a.meterHours ?? '' : undefined } }, title: `${a.id} in ${policyLabel(policy)}`, context: m?.unit ? `Latest accepted ${m.label.toLowerCase()}: ${a.meterHours ?? 'none'} ${m.unit}.` : 'Calendar-only asset: no meter is required or invented.' });
  };

  return (
    <div className="page eq bd">
      <PageTitle icon={<Link2 size={20} strokeWidth={1.5} />} title={<>Asset enrollments <span className="muted-serif">{db.pmEnrollments.filter((e) => e.state === 'Active' && visible(e.assetId)).length} active.</span></>}
        sub="Each enrollment links one asset to one approved policy revision with an accepted baseline. Duplicates are blocked. Enrollment never changes availability." />
      <PmTabs current="preventive/enrollments" />
      <PmStrip />
      {canEnroll && (
        <section className="card" aria-label="New enrollment" style={{ marginBottom: 12 }}>
          <div className="card-h"><h2>Enroll an asset</h2></div>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'end' }}>
            <label>Asset<select className="select" value={a?.id ?? ''} onChange={(e) => { setPickAsset(e.target.value); location.hash = e.target.value ? `preventive/enrollments/${e.target.value}` : 'preventive/enrollments'; }}>
              <option value="">Choose…</option>{db.assets.filter((x) => visible(x.id)).map((x) => <option key={x.id} value={x.id}>{x.id} · {x.model}{x.lifecycle !== 'Active' ? ` · ${x.lifecycle}` : ''}</option>)}</select></label>
            <label>Policy revision<select className="select" value={pickPolicy} onChange={(e) => setPickPolicy(e.target.value)}>
              <option value="">Choose…</option>{db.pmDefs.map((p) => { const ap = a ? applicability(db, a, p) : { ok: true }; return <option key={p.id} value={p.id}>{p.id} · {p.state}{a && p.state === 'Approved' && !ap.ok ? ' · not applicable' : ''}</option>; })}</select></label>
            <button className="btn primary" disabled={!a || !policy} onClick={start}><Plus size={15} />Preview enrollment</button>
            <span className="faint" style={{ fontSize: 12 }}>{approved.length} approved revision(s). Draft, pending, rejected and superseded revisions are refused in the preview.</span>
          </div>
        </section>
      )}
      {a && <AssetPlan id={a.id} />}
      <section className="card">
        <div className="card-h"><h2>All enrollments</h2><input className="input" style={{ maxWidth: 220 }} placeholder="Search asset or policy" aria-label="Search enrollments" value={q} onChange={(e) => setQ(e.target.value)} /></div>
        {rows.length ? <div className="tbl-wrap"><table className="tbl"><thead><tr><th>Enrollment</th><th>Asset</th><th>Site</th><th>Policy</th><th>State</th><th>Baseline</th><th>Last service</th><th>Open occurrence</th><th>Due</th><th /></tr></thead><tbody>
          {rows.map((e) => {
            const o = db.pmInstances.find((i) => i.enrollmentId === e.id && i.status === 'Scheduled');
            const x = db.assets.find((y) => y.id === e.assetId)!;
            return (
              <tr key={e.id}>
                <td className="mono">{e.id}</td><td><AssetLink id={e.assetId} /></td><td>{siteName(db, x.siteId).replace('Demo ', '')}</td><td><PolicyLink p={policyOf(db, e.policyId)} /></td>
                <td><span className={`badge ${e.state === 'Active' ? 'st-Available' : 'sev-Medium'}`}>{e.state}</span></td>
                <td>{e.baselineDate ? fmtDate(e.baselineDate) : '—'}{e.baselineMeter != null ? ` · ${e.baselineMeter} h` : ''}<div className="faint" style={{ fontSize: 11 }}>{e.baselineSource}</div></td>
                <td>{e.lastServiceAt ? fmtDate(e.lastServiceAt) : '—'}</td><td>{o ? <OccLink id={o.id} /> : '—'}</td><td>{o ? <><DueBadge s={dueState(o)} /> {targetText(o)}</> : '—'}</td>
                <td><div style={{ display: 'flex', gap: 4 }}><a className="btn sm" href={`#preventive/enrollments/${e.assetId}`}>Plan</a>
                  {e.state === 'Pending approval' && can(user.role, 'pm.enroll') && <button className="btn sm primary" onClick={() => requestAction({ input: { actionType: 'pm_approve_enrollment', target: { kind: 'pmEnrollment', id: e.id } }, title: e.id })}>Approve</button>}</div></td>
              </tr>);
          })}
        </tbody></table></div> : <Empty>No enrollments in your scope.</Empty>}
      </section>
    </div>
  );
}

function AssetPlan({ id }: { id: string }) {
  const db = useDb();
  const { requestAction, user } = useApp();
  const a = db.assets.find((x) => x.id === id)!;
  const m = primaryMeter(db, a);
  const ens = db.pmEnrollments.filter((e) => e.assetId === id);
  const hist = db.pmCompletions.filter((c) => db.pmInstances.find((i) => i.id === c.occurrenceId)?.assetId === id);
  return (
    <section className="card" aria-label={`Maintenance plan ${id}`} style={{ marginBottom: 12 }}>
      <div className="card-h"><h2>Maintenance plan: <AssetLink id={id} /></h2><span className="faint">{a.model} · {siteName(db, a.siteId)} · {a.availability}</span></div>
      <div className="facts">
        <div className="fact"><div className="f-l">Equipment</div><div className="f-v">{a.typeId} · {isPassive(db, a) ? 'Non-powered, calendar-only (no meter)' : 'Powered'} · {a.ownership}</div></div>
        <div className="fact"><div className="f-l">Meter</div><div className="f-v">{m?.unit ? `${m.label}: ${a.meterHours ?? 'none'} ${m.unit}, read ${fmtDateTime(a.meterReadAt ?? undefined)} (${m.source})` : 'None. No hours are fabricated.'}</div></div>
        <div className="fact"><div className="f-l">Applicable approved policies</div><div className="f-v">{db.pmDefs.filter((p) => p.state === 'Approved' && applicability(db, a, p).ok).map((p) => `${p.code} r${p.revision}`).join(', ') || 'None'}</div></div>
      </div>
      {ens.length ? ens.map((e) => {
        const p = policyOf(db, e.policyId)!;
        const o = db.pmInstances.find((i) => i.enrollmentId === e.id && i.status === 'Scheduled');
        const est = o && o.dueBasis === 'estimate' && o.targetMeter != null ? estimateThreshold(db, a.id, o.targetMeter) : undefined;
        return (
          <div key={e.id} className="callout" style={{ marginTop: 8 }}>
            <b>{e.id}</b> · {policyLabel(p)} ({intervalText(p)}) · {p.cadence === 'fixed' ? 'fixed anchor' : 'completion-based'} · {e.state} · baseline {e.baselineDate ? fmtDate(e.baselineDate) : 'none'}{e.baselineMeter != null ? ` / ${e.baselineMeter} h` : ''}.
            {o ? <> Next: <OccLink id={o.id} /> <DueBadge s={dueState(o)} /> {targetText(o)}; latest reading {a.meterHours ?? 'n/a'}; {o.workOrderId ? `job ${o.workOrderId}` : 'no job'}.{est && <> <i>{est.note}</i></>}{o.needsData && <> <b>Data exception:</b> {o.needsData}</>}</> : ' No open occurrence.'}
            {can(user.role, 'pm.policy.approve') && o && (() => { const next = db.pmDefs.filter((x) => x.code === p.code && x.state === 'Approved' && x.revision > p.revision).sort((x, y) => y.revision - x.revision)[0]; return next ? <> <button className="btn sm" onClick={() => requestAction({ input: { actionType: 'pm_transition_enrollment', target: { kind: 'pmEnrollment', id: e.id }, params: { policyId: next.id, reason: '', rebindOpen: false } }, title: `${e.id} → ${next.id}` })}>Transition to r{next.revision}</button></> : null; })()}
          </div>);
      }) : <Empty>This asset has no PM enrollment.</Empty>}
      <div className="section-l">Service history</div>
      {hist.length ? <ul className="blist">{hist.map((c) => <li key={c.id}><OccLink id={c.occurrenceId} /> completed {fmtDate(c.actualAt)} · {c.onTime ? 'on time' : `${c.lateDays} d late`} · {c.source}</li>)}</ul> : <p className="faint">No completed PM on record.</p>}
    </section>
  );
}
