/**
 * Action confirmation preview (M01 §11): Recommend → Approve → Execute → Verify.
 * Opening the modal creates a persisted preview (ID, expiry, target version,
 * data version) that changes nothing. Confirm re-checks everything server-side
 * (here: in the domain service) and shows a receipt or a structured error.
 */
import { CustomerParams } from './CustomerParams';
import { PortalParams } from './PortalParams';
import { RentalParams } from './RentalParams';
import { ReportParams } from './ReportParams';
import { AlertTriangle, CheckCircle2, FlaskConical, ShieldCheck, X, XCircle } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { candidatesFor } from '../../domain/metrics';
import { ROLES, siteScope } from '../../domain/rbac';
import type { ActionPreviewRecord, McpInvocation } from '../../domain/types';
import { ActionError, ERROR_LABEL } from '../../services/errors';
import { findException } from '../../services/exceptions';
import { ACTION_LABEL, cancelPreview, commitPreview, createPreview, simulateConcurrentChange, type Receipt } from '../../services/operations';
import { store } from '../../data/store';
import { fmtDateTime } from '../../domain/clock';
import { useApp, useDb, useTick } from '../app-state';
import { RefChip } from './primitives';
import { PmParams } from './PmParams';
import { WoParams } from './WoParams';
import { PlanParams } from './PlanParams';
import { QualityParams } from './QualityParams';
import { InventoryParams } from './InventoryParams';
import { ZONES } from '../../data/seed-equipment';
import { isPassive } from '../../domain/equipment';

export function TraceList({ calls }: { calls: McpInvocation[] }) {
  if (!calls.length) return null;
  return (
    <div className="trace" aria-label="MCP tool calls">
      {calls.map((c) => (
        <div key={c.id} className="t-row">
          <span className={`t-mode ${c.mode}`}>{c.mode === 'draft' ? 'preview' : c.mode}</span>
          <span className="mono">{c.tool}</span>
          <span className={c.outcome === 'ok' ? 'faint' : 'err-t'}>{c.outcome === 'ok' ? c.resultSummary : `${c.outcome}: ${c.resultSummary}`}</span>
        </div>
      ))}
    </div>
  );
}

/** Receipt deep link into M02 for equipment results (asset profile, its transfers, imports, documents). */
function eqLink(ref: string, input: { actionType: string; target: { kind: string; id: string } }): string | null {
  const db = store.get();
  const asset = db.assets.find((a) => a.id === ref) ?? (input.target.kind === 'asset' ? db.assets.find((a) => a.id === input.target.id) : undefined)
    ?? db.assets.find((a) => a.id === db.transfers.find((t) => t.id === ref || t.id === input.target.id)?.assetId)
    ?? db.assets.find((a) => a.id === db.meterObs.find((o) => o.id === ref || o.id === input.target.id)?.assetId)
    ?? db.assets.find((a) => a.id === db.mappings.find((m) => m.id === ref || m.id === input.target.id)?.assetId);
  if (/^WO-|^FU-|^AP-/.test(ref) && input.target.kind !== 'asset') return null;
  if (asset) return `#equipment/${asset.id}`;
  return null;
}

/** Receipt deep link into the M04 preventive maintenance workspace. */
function pmLink(ref: string, input: { actionType: string; target: { kind: string; id: string } }): string | null {
  if (!input.actionType.startsWith('pm_')) return null;
  const db = store.get();
  const occ = [ref, input.target.id].find((x) => db.pmInstances.some((i) => i.id === x))
    ?? db.pmProposals.find((x) => x.id === input.target.id || x.id === ref)?.occurrenceId
    ?? db.pmExceptions.find((x) => x.id === input.target.id)?.occurrenceId;
  if (occ) return `#preventive/occurrences/${occ}`;
  const pol = db.pmDefs.find((x) => x.id === ref || x.id === input.target.id);
  if (pol) return `#preventive/policies/${encodeURIComponent(pol.id)}`;
  const en = db.pmEnrollments.find((x) => x.id === ref || x.id === input.target.id);
  if (en) return `#preventive/enrollments/${en.assetId}`;
  const a = db.assets.find((x) => x.id === input.target.id);
  if (a) return `#preventive/enrollments/${a.id}`;
  return '#preventive/exceptions';
}

/** Receipt deep link into the M03 incident workspace. */
function incLink(ref: string, input: { actionType: string; target: { kind: string; id: string } }): string | null {
  const db = store.get();
  if (/^F-\d+/.test(ref)) return `#breakdowns/${ref}`;
  if (input.target.kind === 'fault') return `#breakdowns/${input.target.id}`;
  const viaCor = db.correlations.find((c) => c.id === input.target.id)?.candidateIncidentId;
  const viaEsc = db.escalations.find((e) => e.id === input.target.id)?.incidentId;
  const viaCu = db.customerUpdates.find((c) => c.id === input.target.id)?.incidentId;
  const id = viaCor ?? viaEsc ?? viaCu;
  return id ? `#breakdowns/${id}` : null;
}
const INC_PRIORITIES = ['Critical', 'High', 'Medium', 'Low'];
const INC_CATEGORIES = ['Electrical output', 'Drive / traction', 'Hydraulic', 'Conveyor', 'Structural / body', 'Cooling', 'Safety equipment', 'Engine', 'Other / unclassified'];
const INC_IMPACTS = ['Unavailable', 'Reduced availability', 'Uncertain', 'No operational impact'];

export function ActionPreview() {
  const { action } = useApp();
  if (!action) return null;
  return <PreviewModal key={JSON.stringify(action.input)} />;
}

function PreviewModal() {
  useTick(5_000);
  const db = useDb();
  const { action, requestAction, user, toast, openDrawer } = useApp();
  const input = action!.input;
  const ex = input.target.kind === 'exception' ? findException(db, input.target.id) : undefined;
  const eqAsset = input.target.kind === 'asset' ? db.assets.find((a) => a.id === input.target.id) : undefined;
  const wo = input.target.kind === 'workOrder' ? db.workOrders.find((w) => w.id === input.target.id) : undefined;
  const [params, setParams] = useState<Record<string, unknown>>(() => ({
    ...(input.actionType === 'request_follow_up' ? { ownerUserId: ex?.ownerUserId, note: ex?.nextAction, dueHours: 4 } : {}),
    ...(input.actionType === 'assign_owner' ? { ownerUserId: ex?.ownerUserId } : {}),
    ...(input.actionType === 'dismiss_exception' ? { reason: '' } : {}),
    ...(input.params ?? {}),
  }));
  const [pv, setPv] = useState<ActionPreviewRecord | null>(null);
  const [result, setResult] = useState<{ ok: true; r: Receipt } | { ok: false; e: ActionError } | null>(null);
  const [busy, setBusy] = useState(false);
  const [nonce, setNonce] = useState(0);

  // (Re)build the preview whenever parameters change; the previous one is cancelled.
  useEffect(() => {
    const t = setTimeout(() => {
      const next = createPreview(user, { ...input, params });
      setPv((old) => { if (old && old.status === 'Open') cancelPreview(user, old.id); return next; });
      setResult(null);
    }, 150);
    return () => clearTimeout(t);
  }, [JSON.stringify(params), user.id, nonce]);

  const close = (cancel = true) => {
    if (cancel && pv && !result?.ok) cancelPreview(user, pv.id);
    requestAction(null);
  };
  const confirm = () => {
    if (!pv) return;
    setBusy(true);
    try {
      const r = commitPreview(user, pv.id);
      setResult({ ok: true, r });
      toast('ok', `${ACTION_LABEL[pv.actionType]}: ${r.message}`);
    } catch (e) {
      const err = e instanceof ActionError ? e : new ActionError('connector_unavailable', String(e));
      setResult({ ok: false, e: err });
    } finally {
      setBusy(false);
    }
  };
  const fresh = pv ? store.get().previews.find((x) => x.id === pv.id) ?? pv : null;
  const expiresIn = fresh ? Math.max(0, Math.round((fresh.expiresAtReal - Date.now()) / 60_000)) : 0;
  const allOk = !!fresh && fresh.checks.every((c) => c.ok);
  const internalUsers = useMemo(() => db.users.filter((u) => u.role !== 'customer'), [db.users]);
  const cands = wo ? candidatesFor(db, wo) : [];

  return (
    <div className="modal" role="dialog" aria-modal="true" aria-labelledby="pv-title">
      <div className="modal-card">
        <div className="card-h">
          <div style={{ flex: 1 }}>
            <div className="overline">Action preview · nothing changes until you confirm</div>
            <h2 id="pv-title">{ACTION_LABEL[input.actionType]}: {action!.title}</h2>
          </div>
          <button className="btn icon ghost" aria-label="Close preview" onClick={() => close()}><X size={16} /></button>
        </div>
        {action!.context && <p className="muted" style={{ fontSize: 13, marginTop: 0 }}>{action!.context}</p>}

        {!result?.ok && (
          <>
            {input.actionType === 'request_follow_up' && (
              <div className="form-grid">
                <label>Owner<select className="select" value={String(params.ownerUserId ?? '')} onChange={(e) => setParams({ ...params, ownerUserId: e.target.value })}>
                  {internalUsers.map((u) => <option key={u.id} value={u.id}>{u.name} · {ROLES[u.role].label}</option>)}</select></label>
                <label>Due in<select className="select" value={String(params.dueHours)} onChange={(e) => setParams({ ...params, dueHours: Number(e.target.value) })}>
                  {[1, 2, 4, 8, 24].map((h) => <option key={h} value={h}>{h} h</option>)}</select></label>
                <label className="full">Note<input className="input" value={String(params.note ?? '')} onChange={(e) => setParams({ ...params, note: e.target.value })} /></label>
              </div>
            )}
            {input.actionType === 'assign_owner' && (
              <div className="form-grid"><label className="full">New owner<select className="select" value={String(params.ownerUserId ?? '')} onChange={(e) => setParams({ ...params, ownerUserId: e.target.value })}>
                {internalUsers.map((u) => <option key={u.id} value={u.id}>{u.name} · {ROLES[u.role].label} · {u.siteScope === 'all' ? 'all sites' : u.siteScope.join(', ')}</option>)}</select></label></div>
            )}
            {input.actionType === 'dismiss_exception' && (
              <div className="form-grid"><label className="full">Reason (required)<input className="input" placeholder="e.g. Unit parked in hangar, gateway out of range" value={String(params.reason ?? '')} onChange={(e) => setParams({ ...params, reason: e.target.value })} /></label></div>
            )}
            {input.actionType === 'propose_transfer' && (
              <div className="form-grid">
                <label>Destination site<select className="select" value={String(params.toSiteId ?? '')} onChange={(e) => setParams({ ...params, toSiteId: e.target.value, toZone: '' })}>
                  <option value="">Choose…</option>
                  {db.sites.filter((s) => s.id !== eqAsset?.siteId).map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}</select></label>
                <label>Zone<select className="select" value={String(params.toZone ?? '')} onChange={(e) => setParams({ ...params, toZone: e.target.value })} disabled={!params.toSiteId}>
                  <option value="">Choose…</option>
                  {(ZONES[String(params.toSiteId ?? '')] ?? []).map((z) => <option key={z} value={z}>{z}</option>)}</select></label>
                <label className="full">Reason (required)<input className="input" placeholder="e.g. Peak-season demand at the destination apron" value={String(params.reason ?? '')} onChange={(e) => setParams({ ...params, reason: e.target.value })} /></label>
              </div>
            )}
            {(input.actionType === 'reject_transfer' || input.actionType === 'archive_asset') && (
              <div className="form-grid"><label className="full">Reason (required)<input className="input" placeholder={input.actionType === 'archive_asset' ? 'e.g. Disposed after end-of-life assessment' : 'e.g. Destination already at capacity'} value={String(params.reason ?? '')} onChange={(e) => setParams({ ...params, reason: e.target.value })} /></label></div>
            )}
            {input.actionType === 'create_service_request_draft' && (
              <div className="form-grid"><label className="full">What is wrong (optional if an incident is open)<input className="input" placeholder="e.g. Hydraulic leak reported at handover" value={String(params.note ?? '')} onChange={(e) => setParams({ ...params, note: e.target.value })} /></label></div>
            )}
            {input.actionType === 'request_asset_review' && (
              <div className="form-grid">
                <label>Reviewer<select className="select" value={String(params.ownerUserId ?? '')} onChange={(e) => setParams({ ...params, ownerUserId: e.target.value || undefined })}>
                  <option value="">Site supervisor (default)</option>
                  {internalUsers.map((u) => <option key={u.id} value={u.id}>{u.name} · {ROLES[u.role].label}</option>)}</select></label>
                <label className="full">Note<input className="input" value={String(params.note ?? '')} onChange={(e) => setParams({ ...params, note: e.target.value })} /></label>
              </div>
            )}
            {input.actionType === 'review_document' && (
              <div className="form-grid">
                <label>Decision<select className="select" value={String(params.decision ?? 'Approve')} onChange={(e) => setParams({ ...params, decision: e.target.value })}>
                  <option>Approve</option><option>Reject</option></select></label>
                <label className="full">Review note{params.decision === 'Reject' ? ' (required)' : ''}<input className="input" value={String(params.note ?? '')} onChange={(e) => setParams({ ...params, note: e.target.value })} /></label>
              </div>
            )}
            {input.actionType === 'review_meter' && (
              <div className="form-grid">
                <label>Decision<select className="select" value={String(params.decision ?? 'Reject')} onChange={(e) => setParams({ ...params, decision: e.target.value })}>
                  <option>Reject</option><option>Accept as meter replacement</option></select></label>
                <label className="full">Reason (required)<input className="input" placeholder="e.g. Hour meter replaced during engine overhaul" value={String(params.reason ?? '')} onChange={(e) => setParams({ ...params, reason: e.target.value })} /></label>
              </div>
            )}
            {input.actionType === 'confirm_mapping' && (
              <div className="form-grid"><label className="full">Link to asset<select className="select" value={String(params.assetId ?? '')} onChange={(e) => setParams({ ...params, assetId: e.target.value })}>
                <option value="">Choose…</option>
                {db.assets.filter((a) => a.lifecycle === 'Active' && !isPassive(db, a)).map((a) => <option key={a.id} value={a.id}>{a.id} · {a.model} · {db.sites.find((s) => s.id === a.siteId)?.name}{db.mappings.some((m) => m.assetId === a.id && m.status === 'Confirmed') ? ' · already mapped' : ''}</option>)}
              </select></label></div>
            )}
            {input.actionType === 'confirm_triage' && (
              <div className="form-grid">
                <label>Priority<select className="select" value={String(params.priority ?? '')} onChange={(e) => setParams({ ...params, priority: e.target.value })}>{INC_PRIORITIES.map((p) => <option key={p}>{p}</option>)}</select></label>
                <label>Category<select className="select" value={String(params.category ?? '')} onChange={(e) => setParams({ ...params, category: e.target.value })}>{INC_CATEGORIES.map((p) => <option key={p}>{p}</option>)}</select></label>
                <label>Validated impact<select className="select" value={String(params.impact ?? '')} onChange={(e) => setParams({ ...params, impact: e.target.value })}>{INC_IMPACTS.map((p) => <option key={p}>{p}</option>)}</select></label>
                <label className="full">Reason (required, audited)<input className="input" placeholder="e.g. Confirmed with the operator on stand; aircraft waiting" value={String(params.reason ?? '')} onChange={(e) => setParams({ ...params, reason: e.target.value })} /></label>
              </div>
            )}
            {input.actionType === 'assign_incident_owner' && (
              <div className="form-grid"><label className="full">Owner<select className="select" value={String(params.ownerUserId ?? '')} onChange={(e) => setParams({ ...params, ownerUserId: e.target.value })}>
                <option value="">Choose…</option>{internalUsers.map((u) => <option key={u.id} value={u.id}>{u.name} · {ROLES[u.role].label} · {u.siteScope === 'all' ? 'all sites' : u.siteScope.join(', ')}</option>)}</select></label></div>
            )}
            {input.actionType === 'request_incident_info' && (
              <div className="form-grid"><label className="full">Missing facts (comma separated)<input className="input" value={String(params.items ?? '')} onChange={(e) => setParams({ ...params, items: e.target.value })} /></label></div>
            )}
            {input.actionType === 'link_existing_job' && (
              <div className="form-grid"><label className="full">Existing job<select className="select" value={String(params.workOrderId ?? '')} onChange={(e) => setParams({ ...params, workOrderId: e.target.value })}>
                <option value="">Choose…</option>{db.workOrders.filter((w) => w.assetId === db.faults.find((f) => f.id === input.target.id)?.assetId && !['Closed', 'Cancelled'].includes(w.status)).map((w) => <option key={w.id} value={w.id}>{w.id} · {w.type} · {w.status}</option>)}</select></label></div>
            )}
            {input.actionType === 'confirm_correlation' && (
              <div className="form-grid">
                <label>Decision<select className="select" value={String(params.decision ?? '')} onChange={(e) => setParams({ ...params, decision: e.target.value })}>{['Link as observation', 'New incident', 'Reject', 'Hold'].map((d) => <option key={d}>{d}</option>)}</select></label>
                <label className="full">Reason (required)<input className="input" placeholder="e.g. Same output fault on the same shift" value={String(params.reason ?? '')} onChange={(e) => setParams({ ...params, reason: e.target.value })} /></label>
              </div>
            )}
            {input.actionType === 'dispose_incident' && (
              <div className="form-grid">
                <label>Close as<select className="select" value={String(params.kind ?? '')} onChange={(e) => setParams({ ...params, kind: e.target.value })}>{['Duplicate', 'False alarm', 'Cancelled'].map((d) => <option key={d}>{d}</option>)}</select></label>
                {params.kind === 'Duplicate' && <label>Surviving incident<select className="select" value={String(params.survivingId ?? '')} onChange={(e) => setParams({ ...params, survivingId: e.target.value })}>
                  <option value="">Choose…</option>{db.faults.filter((f) => f.id !== input.target.id && f.assetId === db.faults.find((x) => x.id === input.target.id)?.assetId && (f.status === 'Open' || f.status === 'Linked to work order')).map((f) => <option key={f.id} value={f.id}>{f.id} · {f.symptom.slice(0, 40)}</option>)}</select></label>}
                <label className="full">Reason (required)<input className="input" value={String(params.reason ?? '')} onChange={(e) => setParams({ ...params, reason: e.target.value })} /></label>
              </div>
            )}
            {input.actionType.startsWith('wo_') && <WoParams actionType={input.actionType} params={params} setParams={setParams} db={db} targetId={input.target.id} />}
            {/^(plan_|roster_|schedule_)/.test(input.actionType) && <PlanParams actionType={input.actionType} params={params} setParams={setParams} />}
            {input.actionType.startsWith('q_') && <QualityParams actionType={input.actionType} params={params} setParams={setParams} />}
            {input.actionType.startsWith('cm_') && <CustomerParams actionType={input.actionType} params={params} setParams={setParams} db={db} targetId={input.target.id} />}
            {input.actionType.startsWith('rpt_') && <ReportParams actionType={input.actionType} params={params} setParams={setParams} db={db} targetId={input.target.id} siteIds={siteScope(user, db)} />}
            {input.actionType.startsWith('rnt_') && <RentalParams actionType={input.actionType} params={params} setParams={setParams} db={db} targetId={input.target.id} siteIds={siteScope(user, db)} />}
            {input.actionType.startsWith('portal_') && <PortalParams actionType={input.actionType} params={params} setParams={setParams} />}
            {input.actionType.startsWith('inv_') && <InventoryParams actionType={input.actionType} params={params} setParams={setParams} db={db} targetId={input.target.id} />}
            {input.actionType.startsWith('pm_') && <PmParams actionType={input.actionType} params={params} setParams={setParams} db={db} targetId={input.target.id} />}
            {input.actionType === 'record_incident_closure' && (
              <div className="form-grid"><label className="full">Closure note (required)<input className="input" placeholder="e.g. Released by quality in M08; customer informed" value={String(params.note ?? '')} onChange={(e) => setParams({ ...params, note: e.target.value })} /></label></div>
            )}
            {input.actionType === 'draft_parts_inquiry' && (
              <div className="form-grid"><label className="full">Question for stores<input className="input" value={String(params.note ?? '')} onChange={(e) => setParams({ ...params, note: e.target.value })} /></label></div>
            )}
            {input.actionType === 'submit_assignment_proposal' && wo && (
              <div className="form-grid"><label className="full">Technician<select className="select" value={String(params.technicianId ?? '')} onChange={(e) => setParams({ ...params, technicianId: e.target.value })}>
                <option value="">Choose…</option>
                {cands.map((c) => <option key={c.tech.id} value={c.tech.id}>{c.eligible ? '✓' : '✕'} {c.tech.name} · {db.sites.find((s) => s.id === c.tech.siteId)?.name} · {c.eligible ? `${c.bookedMinutes}/${c.capacityMinutes} min${c.warnings.length ? ' · warning' : ''}` : c.reasons.join('; ')}</option>)}
              </select></label></div>
            )}
          </>
        )}

        {fresh && (
          <>
            <div className="section-l">Proposed changes</div>
            <ul className="blist">{fresh.proposedChanges.map((c) => <li key={c}>{c}</li>)}</ul>
            <div className="section-l">Checks</div>
            <ul className="checks">{fresh.checks.map((c) => (
              <li key={c.label} className={c.ok ? 'ok' : 'bad'}>{c.ok ? <CheckCircle2 size={14} /> : <XCircle size={14} />}<span><b>{c.label}</b>{c.detail ? <span className="faint"> · {c.detail}</span> : null}</span></li>
            ))}</ul>
            {fresh.warnings.length > 0 && <div className="callout warn"><AlertTriangle size={14} /> {fresh.warnings.join(' ')}</div>}
            <div className="kv-inline faint mono">
              <span>Preview {fresh.id}</span><span>target v {fresh.targetVersion}</span><span>data v{fresh.dataVersion}</span><span>expires in {expiresIn} min</span>
              <span><ShieldCheck size={12} /> {fresh.requiredRoles.map((r) => ROLES[r].label).join(', ')}</span>
            </div>
          </>
        )}

        {result && !result.ok && (
          <div className="callout err" role="alert"><XCircle size={14} /> <b>{ERROR_LABEL[result.e.code]}</b> ({result.e.code}). {result.e.message}</div>
        )}
        {result?.ok && (
          <div className="callout ok" role="status">
            <CheckCircle2 size={14} /> <b>{result.r.replayed ? 'Already done' : 'Confirmed'}.</b> {result.r.message}
            <div style={{ marginTop: 6, display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
              {/^WO-/.test(result.r.resultRef) && <RefChip r={{ kind: 'workOrder', id: result.r.resultRef }} />}
              {input.actionType.startsWith('wo_') && /^WO-/.test(result.r.resultRef) && !location.hash.startsWith(`#work-orders/${result.r.resultRef}`) && <a className="btn sm" href={`#work-orders/${result.r.resultRef}`} onClick={() => close(false)}>Open job workspace</a>}
              {/^FU-/.test(result.r.resultRef) && <RefChip r={{ kind: 'followUp', id: result.r.resultRef }} />}
              {input.actionType === 'portal_request_submit' && /^RPT-/.test(result.r.resultRef) && <a className="btn sm" href={`#customer-portal/request/${result.r.resultRef}`} onClick={() => close(false)}>Open request</a>}
              {/^AP-/.test(result.r.resultRef) && <RefChip r={{ kind: 'proposal', id: result.r.resultRef }} />}
              {pmLink(result.r.resultRef, input) && <a className="btn sm" href={pmLink(result.r.resultRef, input)!} onClick={() => close(false)}>Open in Preventive Maintenance</a>}
              {incLink(result.r.resultRef, input) && <a className="btn sm" href={incLink(result.r.resultRef, input)!} onClick={() => close(false)}>Open incident</a>}
              {!incLink(result.r.resultRef, input) && eqLink(result.r.resultRef, input) && <a className="btn sm" href={eqLink(result.r.resultRef, input)!} onClick={() => close(false)}>Open equipment profile</a>}
              {result.r.auditIds.length > 0 && <span className="faint mono" style={{ fontSize: 12 }}>Audit receipt {result.r.auditIds.join(', ')} · {fmtDateTime(store.get().audit.at(-1)?.at)}</span>}
              <a className="btn sm ghost" href={incLink(result.r.resultRef, input) ? `${incLink(result.r.resultRef, input)}/audit` : eqLink(result.r.resultRef, input) ? `${eqLink(result.r.resultRef, input)}/audit` : '#operations-activity'} onClick={() => close(false)}>View audit log</a>
            </div>
          </div>
        )}

        <div className="card-h" style={{ marginTop: 12 }}>
          {!result?.ok && fresh && (
            <details className="demo-ctl">
              <summary><FlaskConical size={12} /> Demo: test safeguards</summary>
              <button className="btn sm ghost" onClick={() => { simulateConcurrentChange(fresh.id); toast('info', 'Another user changed the target record (demo). Confirming now will be rejected as stale.'); }}>Simulate a concurrent change</button>
            </details>
          )}
          <span className="sp" style={{ display: 'flex', gap: 8 }}>
            {result?.ok ? <button className="btn primary" onClick={() => close(false)}>Done</button> : (
              <>
                <button className="btn" onClick={() => close()}>Cancel</button>
                {result && !result.ok && (result.e.code === 'stale_snapshot' || result.e.code === 'expired')
                  ? <button className="btn primary" onClick={() => setNonce((n) => n + 1)}>Refresh preview</button>
                  : <button className="btn primary" disabled={!allOk || busy} onClick={confirm} title={allOk ? undefined : 'A check failed; see above'}>{busy ? 'Confirming…' : 'Confirm'}</button>}
              </>
            )}
          </span>
        </div>
        {ex && <p className="faint" style={{ fontSize: 11, margin: '8px 0 0' }}>Source exception: {ex.title} · {ex.priority} · <button className="linkbtn" onClick={() => openDrawer({ type: 'exception', key: ex.key })}>open</button></p>}
      </div>
    </div>
  );
}
