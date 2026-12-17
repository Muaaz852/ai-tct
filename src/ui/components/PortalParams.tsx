type P = Record<string, unknown>;
/** Parameter fields for governed M11 portal actions (submission fields are set by the request wizard). */
export function PortalParams({ actionType, params, setParams }: { actionType: string; params: P; setParams: (p: P) => void }) {
  const set = (k: string, v: unknown) => setParams({ ...params, [k]: v });
  const val = (k: string) => String(params[k] ?? '');
  const area = (label: string, k: string, ph = '') => <label className="full">{label}<textarea className="input" rows={3} placeholder={ph} value={val(k)} onChange={(e) => set(k, e.target.value)} /></label>;
  const sel = (label: string, k: string, opts: [string, string][]) => <label>{label}<select className="select" value={val(k)} onChange={(e) => set(k, e.target.value)}>{opts.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></label>;
  switch (actionType) {
    case 'portal_reply': return <div className="form-grid">{area('Message', 'text')}</div>;
    case 'portal_feedback': return <div className="form-grid">
      {sel('Rating', 'rating', [['', 'Choose…'], ['5', '5 · Very satisfied'], ['4', '4'], ['3', '3'], ['2', '2'], ['1', '1 · Very dissatisfied']])}
      {sel('Main reason', 'reason', [['', 'Optional'], ['Communication', 'Communication'], ['Speed', 'Speed'], ['Quality of work', 'Quality of work'], ['Other', 'Other']])}
      {area('Comment (optional)', 'comment')}
    </div>;
    case 'portal_clarify': return <div className="form-grid">{area('Question for the customer (they will see this)', 'text', 'e.g. Could you share the unit number on the side of the loader?')}</div>;
    case 'portal_withdraw_decide': return <div className="form-grid">{sel('Decision', 'decision', [['', 'Choose…'], ['approve', 'Approve withdrawal'], ['decline', 'Decline']])}{area('Note to the customer (required)', 'note')}</div>;
    case 'portal_publish': return <div className="form-grid">{sel('Decision', 'decision', [['', 'Choose…'], ['publish', 'Publish this revision'], ['revoke', 'Revoke']])}{params.decision === 'revoke' && area('Revocation reason (required)', 'reason')}</div>;
    default: return null;
  }
}
