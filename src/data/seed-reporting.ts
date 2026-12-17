/**
 * M13 synthetic reporting fixtures: historical immutable runs (one on the retired PM compliance v1),
 * a published and a revoked customer report for C-01, an internal AI-drafted narrative awaiting
 * approval, two schedules, reporting rules and approved-for-demo metric policy. Runs are computed
 * from the seeded records by the same engine the app uses. Idempotent.
 */
import { DAY, HOUR } from '../domain/clock';
import { executeQuery, factualSummary, periodDates, REPORT_TEMPLATES } from '../domain/reporting';
import type { AutomationRule, DB, KnowledgeDoc, ReportQuerySpec, ReportRevision, ReportRun } from '../domain/types';

export const M13_RULES: AutomationRule[] = [
  { id: 'AR-96', name: 'Scheduled report generated', module: 'M13', trigger: 'ReportScheduleDue', conditions: 'Schedule active; period not yet generated', action: 'Generate one immutable run; notify reviewer role in-app', approver: 'None (internal draft only)', enabled: true, idempotency: 'rpt:{scheduleId}:{periodKey}', retry: 'Same period returns the original run' },
  { id: 'AR-97', name: 'Customer report published', module: 'M13', trigger: 'ReportRevisionPublished', conditions: 'Approved customer-safe revision; active customer-site relationship', action: 'Show in customer portal; in-app notice', approver: 'Report publisher (human)', enabled: true, idempotency: 'rpt-pub:{revisionId}', retry: 'Deduplicated' },
];
const INTERNAL: KnowledgeDoc['audience'] = ['ops_manager', 'maint_manager', 'supervisor', 'planner', 'storekeeper', 'quality', 'admin'];
const doc = (id: string, revision: string, status: KnowledgeDoc['status'], title: string, chunks: [string, string][], at: number, extra: Partial<KnowledgeDoc> = {}): KnowledgeDoc => ({
  id, title, category: 'Operational policy', docType: 'Policy', revision, status, effectiveFrom: new Date(at - (revision === '1' ? 300 : 2) * DAY).toISOString(), appliesTo: ['ALL'], audience: INTERNAL,
  indexStatus: 'Indexed', owner: 'Performance reporting (demo)', source: 'Approved-for-demo metric policy (fictional; not TCT KPIs)', synthetic: true,
  chunks: chunks.map(([heading, text], i) => ({ id: `${id}@${revision}#${i + 1}`, heading, text })), ...extra,
});

export function extendWithM13(db: DB) {
  if (db.reportRuns?.length) return;
  db.reportRuns = []; db.reportTemplates = []; db.reportRevisions = []; db.reportSchedules = [];
  const at = db.clockMs;
  const iso = (h: number) => new Date(at + h * HOUR).toISOString();
  const ops = db.users.find((u) => u.id === 'U-OPS')!;
  let rr = 0, rv = 0;
  const run = (templateId: string, asOfH: number, extra: Partial<ReportQuerySpec> = {}, patch: Partial<ReportRun> = {}): ReportRun => {
    const t = REPORT_TEMPLATES.find((x) => x.id === templateId)!;
    const asOf = at + asOfH * HOUR;
    const spec: ReportQuerySpec = { templateId, metricIds: t.metricIds, groupBy: t.groupBy, siteIds: ['S-A', 'S-B', 'S-C'], ...periodDates(t.period, asOf), ...extra };
    const res = executeQuery(db, ops, spec, asOf);
    const r: ReportRun = { id: `RR-${String(++rr).padStart(4, '0')}`, title: t.name, templateId, spec, calc: res.calc, requestedBy: 'U-OPS', via: 'UI', generatedAt: iso(asOfH), asOf: iso(asOfH), periodLabel: res.periodLabel,
      rows: res.rows, warnings: res.warnings, status: res.status, checksum: res.checksum, freshness: res.freshness, customerSafe: t.audience === 'Customer-safe', ...patch };
    db.reportRuns.push(r);
    return r;
  };
  const rev = (r: ReportRun, x: Partial<ReportRevision>): ReportRevision => {
    const v: ReportRevision = { id: `RV-${String(++rv).padStart(4, '0')}`, runId: r.id, revision: db.reportRevisions.filter((y) => y.runId === r.id).length + 1, narrative: factualSummary(db, r, x.audience ?? 'Internal'), aiDrafted: true,
      audience: 'Internal', state: 'Draft', draftedBy: 'U-OPS', draftedAt: r.generatedAt, version: 1, history: [{ at: r.generatedAt, by: 'U-OPS', note: 'Draft saved (AI-drafted from run values; human-reviewed)' }], ...x };
    db.reportRevisions.push(v);
    return v;
  };

  // 1. Historical PM compliance run on retired definition v1 (kept as generated; never recalculated).
  const old = run('TPL-PM', -8 * 24, {}, { title: 'Preventive Maintenance Compliance (historical)' });
  old.calc = { ...old.calc, 'pm.compliance': 1 };
  old.rows = old.rows.map((x) => (x.metricId === 'pm.compliance' ? { ...x, version: 1 } : x));
  old.warnings = [...old.warnings, 'Generated with PM compliance v1 (retired 15 Dec 2026). Rerun to apply v2.'];

  // 2. Published customer report for C-01 (Sites A and B) and an earlier revoked one.
  const cust = run('TPL-CUST', -26, { customerId: 'C-01', siteIds: ['S-A', 'S-B'] }, { title: 'Customer Service Report · Falcon Regional Air' });
  rev(cust, { audience: 'Customer', customerId: 'C-01', state: 'Published', approvedBy: 'U-MM', approvedAt: iso(-25), publishedBy: 'U-MM', publishedAt: iso(-24.5), version: 3,
    history: [{ at: cust.generatedAt, by: 'U-OPS', note: 'Draft saved' }, { at: iso(-25), by: 'U-MM', note: 'Draft → Approved' }, { at: iso(-24.5), by: 'U-MM', note: 'Approved → Published' }] });
  const prior = run('TPL-CUST', -8 * 24, { customerId: 'C-01', siteIds: ['S-A', 'S-B'] }, { title: 'Customer Service Report · Falcon Regional Air (earlier)' });
  rev(prior, { audience: 'Customer', customerId: 'C-01', state: 'Revoked', approvedBy: 'U-MM', approvedAt: iso(-7.9 * 24), publishedBy: 'U-MM', publishedAt: iso(-7.8 * 24), revokedBy: 'U-OPS', revokedAt: iso(-2 * 24),
    revokeReason: 'Superseded: job closure times corrected in M05; replaced by a newer report', version: 4,
    history: [{ at: iso(-7.8 * 24), by: 'U-MM', note: 'Approved → Published' }, { at: iso(-2 * 24), by: 'U-OPS', note: 'Published → Revoked: superseded after a source correction' }] });

  // 3. Internal executive summary with an AI-drafted narrative waiting for a second person to approve.
  const exec = run('TPL-EXEC', -2);
  rev(exec, {});

  db.reportSchedules = [
    { id: 'RS-01', name: 'Weekly Site A operations', templateId: 'TPL-DAILY', cadence: 'Weekly', siteIds: ['S-A'], reviewerRole: 'supervisor', state: 'Active', createdBy: 'U-MM', createdAt: iso(-40 * 24), runs: [], version: 1,
      history: [{ at: iso(-40 * 24), by: 'U-MM', note: 'Created (internal drafts only)' }] },
    { id: 'RS-02', name: 'Monthly PM compliance (all sites)', templateId: 'TPL-PM', cadence: 'Monthly', siteIds: ['S-A', 'S-B', 'S-C'], reviewerRole: 'maint_manager', state: 'Paused', createdBy: 'U-OPS', createdAt: iso(-90 * 24), runs: [{ periodKey: 'M:2026-10', runId: old.id, at: iso(-8 * 24) }], version: 3,
      history: [{ at: iso(-90 * 24), by: 'U-OPS', note: 'Created' }, { at: iso(-3 * 24), by: 'U-OPS', note: 'Active → Paused: waiting for PM compliance v2 sign-off' }] },
  ];
  db.counters.RR = rr; db.counters.RV = rv; db.counters.RS = 2; db.counters.RT = 0;

  db.knowledge = [...db.knowledge,
    doc('KB-RPT-001', '2', 'Approved (demo)', 'Operational metric definitions (demo)', [
      ['Readiness', 'Equipment readiness is (Available + In Use) / active assets as of the report time. It is not safety clearance and not the rental free pool. Awaiting Authorized Release is not ready.'],
      ['PM compliance', 'PM compliance v2: occurrences due in the period that were completed on or before their due day, divided by eligible due occurrences. Unknown due dates are excluded and shown as a data issue. Effective 15 Dec 2026.'],
      ['Downtime', 'Downtime is the union of unavailable intervals per asset clipped to the period; overlapping records are never double counted. Open intervals end at the report time.'],
      ['Ratios and unknowns', 'Ratios are recalculated from numerator and denominator for every group, never averaged. A zero denominator shows N/A. A missing or stale source shows Unknown, never zero.'],
      ['Service targets', 'Attainment is Met / (Met + Missed) among decided commitments. Targets are demo examples, not TCT SLAs. Unconfigured targets are excluded and counted separately.'],
    ], at),
    doc('KB-RPT-001', '1', 'Obsolete', 'Operational metric definitions (demo)', [
      ['PM compliance', 'PM compliance v1 counted completions up to one day after the due day as on time.'],
    ], at, { supersededBy: 'KB-RPT-001@2' }),
    doc('KB-RPT-002', '1', 'Approved (demo)', 'Falcon Regional Air reporting arrangement (demo)', [
      ['Customer reports', 'Demo excerpt for Falcon Regional Air only: monthly service report covering equipment serviced at Sites A and B, approved by a maintenance manager before publication. No prices or penalties in this demo.'],
    ], at, { customerIds: ['C-01'] }),
  ];
  db.automationRules = [...db.automationRules, ...structuredClone(M13_RULES)];
}
