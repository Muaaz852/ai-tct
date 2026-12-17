import { ROLES, rolesWith } from '../../domain/rbac';
import { REPORT_TEMPLATES, unsupportedNumbers } from '../../domain/reporting';
import type { DB } from '../../domain/types';

type P = Record<string, unknown>;
/** Parameter fields for governed M13 report actions. Approve/publish need no fields: they act on the exact saved text. */
export function ReportParams({ actionType, params, setParams, db, targetId, siteIds }: { actionType: string; params: P; setParams: (p: P) => void; db: DB; targetId: string; siteIds: string[] }) {
  const set = (k: string, v: unknown) => setParams({ ...params, [k]: v });
  const val = (k: string) => String(params[k] ?? '');
  const sel = (label: string, k: string, opts: [string, string][]) => <label>{label}<select className="select" value={val(k)} onChange={(e) => set(k, e.target.value)}>{opts.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></label>;
  switch (actionType) {
    case 'rpt_revision': {
      const run = db.reportRuns.find((r) => r.id === targetId);
      const bad = run ? unsupportedNumbers(val('narrative'), run) : [];
      return <div className="form-grid">
        <label className="full">Narrative (every number must appear in the run)<textarea className="input" rows={8} value={val('narrative')} onChange={(e) => set('narrative', e.target.value)} /></label>
        {bad.length > 0 && <p className="full callout warn" style={{ fontSize: 12.5 }}>Numbers not in {targetId}: {bad.join(', ')}</p>}
        {run?.customerSafe && sel('Audience', 'audience', [['Internal', 'Internal'], ['Customer', `Customer (${run.spec.customerId})`]])}
      </div>;
    }
    case 'rpt_revoke': return <div className="form-grid"><label className="full">Reason (required)<textarea className="input" rows={2} value={val('reason')} onChange={(e) => set('reason', e.target.value)} placeholder="e.g. Source record corrected; replaced by a newer report" /></label></div>;
    case 'rpt_template': return <div className="form-grid">
      <label className="full">Template name<input className="input" value={val('name')} onChange={(e) => set('name', e.target.value)} /></label>
      {sel('Default period', 'period', [['today', 'Today'], ['7d', 'Last 7 days'], ['30d', 'Last 30 days']])}
      <p className="full faint" style={{ fontSize: 12 }}>Metrics: {val('metricIds') || 'none'} · grouped by {val('groupBy') || 'none'}</p>
    </div>;
    case 'rpt_schedule':
      if (val('op') && val('op') !== 'create') return null;
      return <div className="form-grid">
        <label className="full">Schedule name<input className="input" value={val('name')} onChange={(e) => set('name', e.target.value)} /></label>
        {sel('Template', 'templateId', [['', 'Choose…'], ...REPORT_TEMPLATES.filter((t) => t.audience === 'Internal').map((t) => [t.id, t.name] as [string, string])])}
        {sel('Cadence', 'cadence', [['Daily', 'Daily (previous day)'], ['Weekly', 'Weekly (previous 7 days)'], ['Monthly', 'Monthly (previous month)']])}
        {sel('Reviewer role', 'reviewerRole', [['', 'Choose…'], ...rolesWith('report.view').map((r) => [r, ROLES[r].label] as [string, string])])}
        <fieldset className="full" style={{ border: 0, padding: 0 }}><legend style={{ fontSize: 12.5 }}>Sites</legend>
          {siteIds.map((s) => { const on = (params.siteIds as string[] | undefined)?.includes(s) ?? false; return <label key={s} style={{ display: 'inline-flex', gap: 4, marginInlineEnd: 12 }}><input type="checkbox" checked={on} onChange={() => set('siteIds', on ? (params.siteIds as string[]).filter((x) => x !== s) : [...((params.siteIds as string[]) ?? []), s])} />{db.sites.find((x) => x.id === s)?.name ?? s}</label>; })}
        </fieldset>
      </div>;
    default: return null;
  }
}
