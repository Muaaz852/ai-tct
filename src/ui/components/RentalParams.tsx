import { HOUR, ms, nowMs } from '../../domain/clock';
import { CHECKLIST_ITEMS, CHECKLIST_REF, candidatesFor } from '../../domain/rental';
import type { DB } from '../../domain/types';

type P = Record<string, unknown>;
const toLocal = (iso: string) => (iso ? new Date(Date.parse(iso) + 3 * HOUR).toISOString().slice(0, 16) : '');
/** Parameter fields for governed M12 rental actions. Field observations are never pre-filled. */
export function RentalParams({ actionType, params, setParams, db, targetId, siteIds }: { actionType: string; params: P; setParams: (p: P) => void; db: DB; targetId: string; siteIds: string[] }) {
  const set = (k: string, v: unknown) => setParams({ ...params, [k]: v });
  const val = (k: string) => String(params[k] ?? '');
  const text = (label: string, k: string, ph = '', full = true) => <label className={full ? 'full' : ''}>{label}<input className="input" placeholder={ph} value={val(k)} onChange={(e) => set(k, e.target.value)} /></label>;
  const area = (label: string, k: string, ph = '') => <label className="full">{label}<textarea className="input" rows={2} placeholder={ph} value={val(k)} onChange={(e) => set(k, e.target.value)} /></label>;
  const sel = (label: string, k: string, opts: [string, string][]) => <label>{label}<select className="select" value={val(k)} onChange={(e) => set(k, e.target.value)}>{opts.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></label>;
  const r = db.rentals.find((x) => x.id === targetId);
  switch (actionType) {
    case 'rnt_demand_review': return <div className="form-grid">
      {sel('Decision', 'decision', [['', 'Choose…'], ['approve', 'Approve for allocation'], ['reject', 'Reject']])}
      {params.decision === 'approve' && text('Approved quantity (blank keeps requested)', 'quantity', '', false)}
      {area(params.decision === 'reject' ? 'Rejection reason (required)' : 'Note (optional)', 'reason')}
    </div>;
    case 'rnt_cancel': return <div className="form-grid">{area('Cancellation reason (required)', 'reason', 'e.g. Customer flight schedule changed')}</div>;
    case 'rnt_extend': return <div className="form-grid">
      <label>New end (Riyadh)<input className="input" type="datetime-local" value={toLocal(val('newEnd'))} onChange={(e) => set('newEnd', e.target.value ? new Date(`${e.target.value}:00+03:00`).toISOString() : '')} /></label>
      {area('Reason (required)', 'reason', 'e.g. Customer turnaround delayed')}
    </div>;
    case 'rnt_replace': {
      const a = r && db.assets.find((x) => x.id === r.assetId);
      const opts = r && a ? candidatesFor(db, { customerId: r.customerId, siteId: r.siteId ?? a.siteId, typeId: a.typeId, start: new Date(Math.max(nowMs(), ms(r.start))).toISOString(), end: r.end, excludeRentalIds: [r.id] }, siteIds).eligible.filter((x) => x.assetId !== a.id) : [];
      return <div className="form-grid">
        {sel('Replacement unit (eligible only)', 'assetId', [['', opts.length ? 'Choose…' : 'No eligible unit'], ...opts.map((o) => [o.assetId, `${o.assetId} · score ${o.score}`] as [string, string])])}
        {text('Idempotency key', 'key', '', false)}
      </div>;
    }
    case 'rnt_return_review': return <div className="form-grid">
      {sel('Decision', 'decision', [['', 'Choose…'], ['accept', 'Accept: return to pool (needs release authority)'], ['maintenance', 'Route to maintenance (keeps the hold)']])}
      {area('Review note (required, 10+ characters)', 'note', 'What you checked and why')}
    </div>;
    case 'rnt_handover': case 'rnt_return': {
      const list = (params.checklist as { item: string; result: string }[] | undefined) ?? [];
      const res = (item: string) => list.find((c) => c.item === item)?.result ?? '';
      const setRes = (item: string, result: string) => set('checklist', [...list.filter((c) => c.item !== item), ...(result ? [{ item, result }] : [])]);
      const ev = (params.evidence as string[] | undefined) ?? [];
      return <div className="form-grid">
        {text('Scan or type the unit code on the asset label', 'scannedCode', `e.g. ${r?.assetId ?? 'GPU-020'}`, false)}
        {text('Meter hours (optional)', 'meterHours', '', false)}
        <fieldset className="full rn-check"><legend>Checklist · {CHECKLIST_REF}</legend>
          {CHECKLIST_ITEMS.map((item) => <div key={item} className="rn-check-row"><span>{item}</span>
            {['OK', 'Observation'].map((v) => <label key={v} className="faint"><input type="radio" aria-label={`${item}: ${v}`} name={`ck-${item}`} checked={res(item) === v} onChange={() => setRes(item, v)} /> {v}</label>)}</div>)}
        </fieldset>
        {area('Condition you observed (required)', 'condition', 'e.g. Panels intact, cables stowed, no leaks seen')}
        <label className="full">Photo evidence (synthetic file names for the demo)
          <span style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>{ev.map((f) => <span key={f} className="chip">{f}</span>)}
            <button type="button" className="btn sm" onClick={() => set('evidence', [...ev, `${actionType === 'rnt_handover' ? 'handover' : 'return'}-${r?.assetId ?? 'unit'}-${ev.length + 1}.jpg`])}>Attach photo</button></span></label>
        {actionType === 'rnt_handover' ? text('Received by (customer representative)', 'acknowledgedBy', 'Name and role') : text('Discrepancy against handover (optional)', 'discrepancy', 'e.g. New scuff on the rear panel')}
        <label className="faint"><input type="checkbox" checked={params.offline === true} onChange={(e) => set('offline', e.target.checked)} /> Device is offline (simulate)</label>
      </div>;
    }
    default: return null;
  }
}
