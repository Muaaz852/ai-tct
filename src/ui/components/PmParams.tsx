import { candidatesFor } from '../../domain/metrics';
import type { DB, WorkOrder } from '../../domain/types';

type P = Record<string, unknown>;
const txt = (p: P, k: string) => String(p[k] ?? '');

/** Parameter forms for the governed M04 actions. Values feed the same preview and confirm flow as every other action. */
export function PmParams({ actionType, params, setParams, db, targetId }: { actionType: string; params: P; setParams: (p: P) => void; db: DB; targetId: string }) {
  const set = (k: string, v: unknown) => setParams({ ...params, [k]: v });
  const text = (k: string, label: string, ph = '', full = true) => (
    <label className={full ? 'full' : undefined}>{label}<input className="input" placeholder={ph} value={txt(params, k)} onChange={(e) => set(k, e.target.value)} /></label>
  );
  switch (actionType) {
    case 'pm_create_policy_draft':
      return <div className="form-grid">
        {text('name', 'Policy name (required)', 'e.g. GPU 14-day service (demo)')}
        {text('code', 'Policy code', '', false)}
        <label>Every<input className="input" type="number" min={1} value={txt(params, 'dateEvery')} onChange={(e) => set('dateEvery', e.target.value ? Number(e.target.value) : undefined)} /></label>
        <label>Unit<select className="select" value={txt(params, 'dateUnit') || 'days'} onChange={(e) => set('dateUnit', e.target.value)}>{['days', 'weeks', 'months'].map((u) => <option key={u}>{u}</option>)}</select></label>
        <label>Meter every (h, optional)<input className="input" type="number" min={1} value={txt(params, 'meterEvery')} onChange={(e) => set('meterEvery', e.target.value ? Number(e.target.value) : undefined)} /></label>
        <label>Cadence<select className="select" value={txt(params, 'cadence') || 'fixed'} onChange={(e) => set('cadence', e.target.value)}><option value="fixed">Fixed anchor</option><option value="completion">Completion-based</option></select></label>
        {text('sourceSection', 'Source section')}
      </div>;
    case 'pm_review_policy':
      return <div className="form-grid">
        <label>Decision<select className="select" value={txt(params, 'decision') || 'Approve'} onChange={(e) => set('decision', e.target.value)}>{['Approve', 'Reject'].map((d) => <option key={d}>{d}</option>)}</select></label>
        {text('note', `Review note${params.decision === 'Reject' ? ' (required)' : ''}`)}
      </div>;
    case 'pm_confirm_enrollment':
      return <div className="form-grid">
        <label>Policy<select className="select" value={txt(params, 'policyId')} onChange={(e) => set('policyId', e.target.value)}>{db.pmDefs.filter((p) => p.state === 'Approved').map((p) => <option key={p.id} value={p.id}>{p.code} r{p.revision}</option>)}</select></label>
        <label>Baseline date<input className="input" type="date" value={txt(params, 'baselineDate')} onChange={(e) => set('baselineDate', e.target.value || undefined)} /></label>
        <label>Baseline meter (h)<input className="input" type="number" value={txt(params, 'baselineMeter')} onChange={(e) => set('baselineMeter', e.target.value === '' ? '' : Number(e.target.value))} /></label>
      </div>;
    case 'pm_transition_enrollment':
      return <div className="form-grid"><label className="full"><input type="checkbox" checked={!!params.rebindOpen} onChange={(e) => set('rebindOpen', e.target.checked)} /> Also rebind the open occurrence to the new revision</label></div>;
    case 'pm_plan_slot': {
      const inst = db.pmInstances.find((i) => i.id === targetId);
      const a = inst && db.assets.find((x) => x.id === inst.assetId);
      const cands = a ? candidatesFor(db, { assetId: a.id, siteId: a.siteId, estimatedHours: Number(params.hours ?? 4), loggedHours: 0 } as WorkOrder) : [];
      return <div className="form-grid">
        <label>Day<input className="input" type="date" value={txt(params, 'slotDay')} onChange={(e) => set('slotDay', e.target.value)} /></label>
        <label>Hours<input className="input" type="number" min={0.5} step={0.5} value={txt(params, 'hours')} onChange={(e) => set('hours', Number(e.target.value))} /></label>
        <label className="full">Technician (optional)<select className="select" value={txt(params, 'technicianId')} onChange={(e) => set('technicianId', e.target.value || undefined)}>
          <option value="">Unassigned</option>
          {cands.map((c) => <option key={c.tech.id} value={c.tech.id}>{c.eligible ? '✓' : '✕'} {c.tech.name}{c.eligible ? '' : ` · ${c.reasons.join('; ')}`}</option>)}</select></label>
      </div>;
    }
    case 'pm_decide_slot':
      return <div className="form-grid"><label>Decision<select className="select" value={txt(params, 'decision') || 'Confirm'} onChange={(e) => set('decision', e.target.value)}>{['Confirm', 'Reject'].map((d) => <option key={d}>{d}</option>)}</select></label></div>;
    case 'pm_request_followup':
      return <div className="form-grid">
        <label>Owner<select className="select" value={txt(params, 'ownerUserId')} onChange={(e) => set('ownerUserId', e.target.value)}><option value="">Choose…</option>
          {db.users.filter((u) => u.role !== 'customer').map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}</select></label>
        {text('note', 'Note (required)')}
      </div>;
    case 'pm_request_deferral':
      return <div className="form-grid">{text('reason', 'Reason (10+ characters)', 'e.g. Unit committed to peak-season rotation; parts on order')}</div>;
    case 'pm_decide_deferral':
      return <div className="form-grid">
        <label>Decision<select className="select" value={txt(params, 'decision') || 'Route'} onChange={(e) => set('decision', e.target.value)}><option value="Route">Route to policy process</option><option value="Reject">Reject request</option></select></label>
        {text('note', 'Decision note (required unless rejecting)')}
      </div>;
    case 'pm_parts_inquiry':
      return <div className="form-grid">{text('note', 'Question for stores')}</div>;
    default:
      return null;
  }
}
