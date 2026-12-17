import type { DB } from '../../domain/types';

type P = Record<string, unknown>;
/** Parameter fields for governed M09 actions. Quantities are whole units; reasons are required where the service checks them. */
export function InventoryParams({ actionType, params, setParams, db, targetId }: { actionType: string; params: P; setParams: (p: P) => void; db: DB; targetId: string }) {
  const set = (k: string, v: unknown) => setParams({ ...params, [k]: v });
  const val = (k: string) => String(params[k] ?? '');
  const text = (label: string, k: string, ph = '') => <label className="full">{label}<input className="input" placeholder={ph} value={val(k)} onChange={(e) => set(k, e.target.value)} /></label>;
  const qty = (label = 'Quantity', k = 'qty') => <label>{label}<input className="input" type="number" min={0} step={1} value={val(k)} onChange={(e) => set(k, e.target.value === '' ? undefined : Number(e.target.value))} /></label>;
  const sel = (label: string, k: string, opts: [string, string][]) => <label>{label}<select className="select" value={val(k)} onChange={(e) => set(k, e.target.value)}>{opts.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></label>;
  const siteOpts = (except?: string): [string, string][] => [['', 'Choose…'], ...db.sites.filter((s) => s.id !== except).map((s) => [s.id, s.name] as [string, string])];
  switch (actionType) {
    case 'inv_reserve': return <div className="form-grid">{qty('Quantity (blank = as much as available, up to outstanding)')}</div>;
    case 'inv_release': return <div className="form-grid">{text('Reason (required)', 'reason', 'e.g. Job scope changed; part no longer needed')}</div>;
    case 'inv_issue': {
      const r = db.reservations.find((x) => x.id === targetId);
      const b = db.buckets.find((x) => x.id === r?.bucketId);
      return <div className="form-grid">
        <label>Receiving job (scan or type)<input className="input" placeholder={'e.g. ' + (r?.workOrderId ?? 'WO-0xx')} value={val('workOrderId')} onChange={(e) => set('workOrderId', e.target.value.toUpperCase())} /></label>
        <label>Part code (scan or type)<input className="input" placeholder="Part number, ID or label" value={val('scan')} onChange={(e) => set('scan', e.target.value)} /></label>
        {b?.serial !== undefined && <label>Serial<input className="input" value={val('serial')} onChange={(e) => set('serial', e.target.value)} /></label>}
        {qty('Quantity (blank = reserved remainder)')}
        {sel('Collected by (optional)', 'receivedBy', [['', '—'], ...db.users.filter((u) => u.role === 'technician' || u.role === 'supervisor').map((u) => [u.id, u.name] as [string, string])])}
      </div>;
    }
    case 'inv_return': return <div className="form-grid">{qty()}{sel('Declared condition', 'condition', [['Inspection pending', 'Inspection pending'], ['Damaged', 'Damaged']])}{text('Reason (required)', 'reason', 'e.g. Unused spare returned after job')}</div>;
    case 'inv_disposition': return <div className="form-grid">{qty()}{sel('Decision', 'outcome', [['Eligible', 'Eligible (usable)'], ['Damaged', 'Damaged (keep unavailable)']])}{text('Inspection reason (required, 10+ characters)', 'reason', 'e.g. Visual check: packaging intact, no wear')}</div>;
    case 'inv_transfer_request': {
      const r = db.partRequests.find((x) => x.id === targetId);
      return <div className="form-grid">{sel('From site', 'fromSiteId', siteOpts(r?.siteId))}{!r && sel('To site', 'toSiteId', siteOpts())}{qty('Quantity (blank = outstanding)')}{text('Reason', 'reason', 'e.g. Job on hold for parts at the destination')}</div>;
    }
    case 'inv_transfer_receive': return <div className="form-grid">{qty('Received quantity')}{sel('Condition on arrival', 'condition', [['Eligible', 'Eligible'], ['Inspection pending', 'Inspection pending'], ['Damaged', 'Damaged']])}{text('Discrepancy note (required if short)', 'discrepancy')}</div>;
    case 'inv_receipt': return <div className="form-grid">
      {sel('Site', 'siteId', siteOpts())}{text('Synthetic source reference', 'source', 'e.g. Demo receipt DR-01 (synthetic)')}
      {qty('Expected', 'expectedQty')}{qty('Received', 'receivedQty')}
      {sel('Condition', 'condition', [['Inspection pending', 'Inspection pending'], ['Eligible', 'Eligible (bulk only)'], ['Damaged', 'Damaged']])}
      {text('Lot (lot-tracked parts)', 'lot')}{text('Serial (serialized parts)', 'serial')}{text('Discrepancy note (if expected ≠ received)', 'discrepancy')}
    </div>;
    case 'inv_adjust': return <div className="form-grid">{sel('Decision', 'decision', [['approve', 'Approve adjustment'], ['reject', 'Reject (no change)']])}{text('Review reason (required, 10+ characters)', 'reason', 'e.g. Recount confirmed one unit missing from bin')}</div>;
    case 'inv_pr_submit': return <div className="form-grid">{text('Overlap note (only if another request exists)', 'overlapNote')}</div>;
    case 'inv_pr_decide': return <div className="form-grid">{sel('Decision', 'decision', [['approve', 'Approve internal request'], ['reject', 'Reject']])}{text('Decision note (required)', 'note', 'e.g. Gap verified against WO-022 hold')}</div>;
    default: return null;
  }
}
