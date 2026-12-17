import { STATUS_FLOW } from '../../services/customers';
import type { DB } from '../../domain/types';

type P = Record<string, unknown>;
/** Parameter fields for governed M10 actions. Times are entered as site-local (Asia/Riyadh, UTC+3) and stored as ISO. */
export function CustomerParams({ actionType, params, setParams, db, targetId }: { actionType: string; params: P; setParams: (p: P) => void; db: DB; targetId: string }) {
  const set = (k: string, v: unknown) => setParams({ ...params, [k]: v });
  const val = (k: string) => String(params[k] ?? '');
  const text = (label: string, k: string, ph = '') => <label className="full">{label}<input className="input" placeholder={ph} value={val(k)} onChange={(e) => set(k, e.target.value)} /></label>;
  const sel = (label: string, k: string, opts: [string, string][]) => <label>{label}<select className="select" value={val(k)} onChange={(e) => set(k, e.target.value)}>{opts.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></label>;
  const toLocal = (iso: string) => (iso ? new Date(Date.parse(iso) + 3 * 3600_000).toISOString().slice(0, 16) : '');
  const time = (label: string, k: string) => <label>{label}<input className="input" type="datetime-local" value={toLocal(val(k))} onChange={(e) => set(k, e.target.value ? new Date(`${e.target.value}:00+03:00`).toISOString() : '')} /></label>;
  switch (actionType) {
    case 'cm_customer_draft': return <div className="form-grid">
      {text('Account name (fictional)', 'name', 'e.g. Falcon Regional Airways')}
      {sel('Type', 'type', [['Airline', 'Airline'], ['Ground handler', 'Ground handler'], ['Cargo operator', 'Cargo operator'], ['Charter operator', 'Charter operator']])}
      {text('Proposed sites (comma separated)', 'siteIds', 'S-A, S-B')}
      <label className="full"><span><input type="checkbox" checked={params.duplicateReviewed === true} onChange={(e) => set('duplicateReviewed', e.target.checked)} /> I reviewed possible duplicates and this is a different organization</span></label>
    </div>;
    case 'cm_customer_status': {
      const c = db.customers.find((x) => x.id === targetId);
      const opts = STATUS_FLOW[c?.status ?? 'Active'];
      return <div className="form-grid">{sel('New status', 'status', [['', 'Choose…'], ...opts.map((o) => [o, o] as [string, string])])}{text('Reason (required)', 'reason', 'e.g. Agreement signed off; contacts verified')}</div>;
    }
    case 'cm_contact_status': return <div className="form-grid">{sel('Status', 'status', [['', 'Choose…'], ['Verified', 'Verified'], ['Revoked', 'Revoked']])}{text('Reason (required)', 'reason', 'e.g. Confirmed by account coordinator call')}</div>;
    case 'cm_asset_service': return <div className="form-grid">{sel('Serviced for', 'serviceCustomerId', [['', 'Choose…'], ...db.customers.filter((c) => c.status === 'Active').map((c) => [c.id, `${c.id} ${c.name}`] as [string, string])])}{text('Reason (required)', 'reason', 'e.g. Lease transferred; owner unchanged')}</div>;
    case 'cm_agreement_approve': return <div className="form-grid">{time('Effective from (site time; blank = now)', 'effectiveFrom')}{text('Approval note', 'note', 'e.g. Reviewed against signed schedule (demo)')}</div>;
    case 'cm_pause': {
      const i = db.commitmentInstances.find((x) => x.id === targetId);
      const rule = db.agreements.find((v) => v.id === i?.versionId)?.rules.find((r) => r.id === i?.ruleId);
      return <div className="form-grid">{sel('Reason (from the agreement rule)', 'reason', [['', 'Choose…'], ...(rule?.pauseReasons ?? []).map((r) => [r, r] as [string, string])])}{time('Pause start', 'start')}{time('Pause end', 'end')}{text('Evidence note (required)', 'note', 'e.g. Operator withheld equipment for flight ops (log ref)')}</div>;
    }
    case 'cm_milestone': return <div className="form-grid">{time('Response occurred at', 'occurredAt')}{text('Source reference (required)', 'sourceRef', 'e.g. Call log CL-0412 (demo)')}<label><span><input type="checkbox" checked={params.correction === 'true'} onChange={(e) => set('correction', e.target.checked ? 'true' : '')} /> This corrects an earlier milestone</span></label>{params.correction === 'true' && text('Correction reason', 'reason', 'e.g. Wrong time entered')}</div>;
    case 'cm_followup': return <div className="form-grid">{sel('Owner', 'ownerUserId', [['', 'Choose…'], ...db.users.filter((u) => ['ops_manager', 'maint_manager', 'supervisor', 'planner'].includes(u.role)).map((u) => [u.id, u.name] as [string, string])])}{text('Note (required)', 'note', 'e.g. Chase PR-502 ETA with stores')}</div>;
    case 'cm_update_save': {
      const c = db.customers.find((x) => x.id === targetId);
      return <div className="form-grid">
        {sel('Recipient', 'contactId', [['', 'Choose…'], ...db.contacts.filter((x) => x.customerId === c?.id).map((x) => [x.id, `${x.name} (${x.status})`] as [string, string])])}
        {sel('About job (optional)', 'workOrderId', [['', '—'], ...db.workOrders.filter((w) => w.customerId === c?.id && !['Closed', 'Cancelled'].includes(w.status)).map((w) => [w.id, `${w.id} ${w.assetId}`] as [string, string])])}
        <label className="full">Customer-safe text<textarea className="input" rows={4} value={val('text')} onChange={(e) => set('text', e.target.value)} placeholder="Facts only. No technician names, labor, cost or internal notes." /></label>
      </div>;
    }
    default: return null;
  }
}
