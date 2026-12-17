type P = Record<string, unknown>;
/** Parameter fields for governed M08 actions. Release needs an explicit attestation and reason. */
export function QualityParams({ actionType, params, setParams }: { actionType: string; params: P; setParams: (p: P) => void }) {
  const set = (k: string, v: unknown) => setParams({ ...params, [k]: v });
  const text = (label: string, k: string, ph = '') => <label className="full">{label}<input className="input" placeholder={ph} value={String(params[k] ?? '')} onChange={(e) => set(k, e.target.value)} /></label>;
  if (actionType === 'q_accept') return <div className="form-grid">{text('Decision note (required)', 'note', 'e.g. Checklist, evidence and correction verified against Q-01 rev 2')}</div>;
  if (actionType === 'q_release') return <div className="form-grid">
    {text('Release reason (required)', 'reason', 'e.g. All gates satisfied; accepted v2 reviewed')}
    <label className="full" style={{ display: 'flex', gap: 8, alignItems: 'start' }}><input type="checkbox" checked={params.attest === true} onChange={(e) => set('attest', e.target.checked)} />
      <span>I have reviewed the current accepted versions, evidence and every gate above. I understand this is a <b>simulated demo release</b> and is not authorization to use real equipment.</span></label></div>;
  if (actionType === 'q_hold_raise') return <div className="form-grid">
    {text('Reason (required)', 'reason', 'e.g. Operator reported a new noise after release')}
    <label>Owner who can clear<select className="select" value={String(params.ownerRole ?? 'supervisor')} onChange={(e) => set('ownerRole', e.target.value)}><option value="supervisor">Supervisor</option><option value="quality">Quality</option><option value="maint_manager">Maintenance manager</option></select></label></div>;
  if (actionType === 'q_hold_clear') return <div className="form-grid">{text('Clearance reason (required)', 'reason', 'e.g. Investigation complete; no defect found')}</div>;
  return null;
}
