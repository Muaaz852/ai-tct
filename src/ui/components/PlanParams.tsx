type P = Record<string, unknown>;
/** Parameter fields for governed M06 actions whose inputs are not already chosen on the page. */
export function PlanParams({ actionType, params, setParams }: { actionType: string; params: P; setParams: (p: P) => void }) {
  const set = (k: string, v: unknown) => setParams({ ...params, [k]: v });
  const note = (label: string, k = 'note') => <label className="full">{label}<input className="input" value={String(params[k] ?? '')} onChange={(e) => set(k, e.target.value)} /></label>;
  if (actionType === 'plan_reject') return <div className="form-grid">{note('Reason (required)')}</div>;
  if (actionType === 'plan_slot_change') return <div className="form-grid">{note('Reason (required when replacing a technician)', 'reason')}</div>;
  if (actionType === 'roster_exception_decide') return <div className="form-grid">
    <label>Decision<select className="select" value={String(params.decision ?? '')} onChange={(e) => set('decision', e.target.value)}><option value="Approved">Approve</option><option value="Rejected">Reject</option></select></label>{note('Note (optional)')}</div>;
  if (actionType === 'schedule_ack') return <div className="form-grid">
    <label>Response<select className="select" value={String(params.kind ?? 'Acknowledged')} onChange={(e) => set('kind', e.target.value)}><option>Acknowledged</option><option>Conflict reported</option></select></label>{params.kind === 'Conflict reported' && note('What is the conflict? (required)')}</div>;
  return null;
}
