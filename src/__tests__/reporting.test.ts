/**
 * M13 acceptance tests: one metric definition shared with M01, group reconciliation, overlap-safe
 * downtime, N/A denominators, unknown-not-zero sources, scope before aggregation, immutable runs,
 * narrative numeric check and separation of duties, customer publication scope and revocation,
 * schedule idempotency, export safety (CSV formula cells, valid PDF) and agent/MCP limits.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { store } from '../data/store';
import { buildSeed } from '../data/seed';
import { DAY, HOUR, nowMs, setClock } from '../domain/clock';
import { availabilityCounts, downtime, openWorkOrders, partsBlocked } from '../domain/metrics';
import { customerReports, executeQuery, METRICS, periodDates, validateQuery } from '../domain/reporting';
import type { ReportQuerySpec, User } from '../domain/types';
import { ActionError } from '../services/errors';
import { commitPreview, createPreview } from '../services/operations';
import { createReportRun, exportRun, rerun, runCsv, runPdf } from '../services/reporting';
import { invoke, toolCatalog } from '../ai/mcp';
import { REPORTING_TOOLS } from '../ai/mcp-reporting';
import { askReports, parseReportQuestion } from '../ai/reporting-agent';

const u = (id: string) => store.get().users.find((x) => x.id === id)! as User;
const db = () => store.get();
const ALL = ['S-A', 'S-B', 'S-C'];
const pv = (userId: string, actionType: string, kind: string, id: string, params: Record<string, unknown> = {}, via: 'UI' | 'MCP' = 'UI') =>
  createPreview(u(userId), { actionType: actionType as never, target: { kind: kind as never, id }, params }, via);
const go = (userId: string, actionType: string, kind: string, id: string, params: Record<string, unknown> = {}) => commitPreview(u(userId), pv(userId, actionType, kind, id, params).id);
const failed = (p: ReturnType<typeof pv>) => p.checks.filter((c) => !c.ok).map((c) => c.label);
const code = (fn: () => unknown) => { try { fn(); } catch (e) { expect(e).toBeInstanceOf(ActionError); return (e as ActionError).code; } return 'none'; };
const q = (metricIds: string[], extra: Partial<ReportQuerySpec> = {}): ReportQuerySpec => ({ templateId: 'CUSTOM', metricIds, groupBy: 'none', siteIds: ALL, ...periodDates('7d'), ...extra });
const total = (rows: { metricId: string; group: string }[], id: string) => rows.find((r) => r.metricId === id && r.group === 'all') as any;

beforeEach(() => { store._replace(buildSeed(Date.now())); setClock(store.get().clockMs); });

describe('M13 metric catalog and engine', () => {
  it('uses the same definitions as the Command Center baseline', () => {
    const r = executeQuery(db(), u('U-OPS'), q(['fleet.readiness', 'wo.open', 'wo.parts_blocked']));
    const s = { siteIds: ALL, period: '7d' as const };
    const a = availabilityCounts(db(), s);
    expect(total(r.rows, 'fleet.readiness')).toMatchObject({ num: 32, den: 40, value: 80 });
    expect(a.operational).toBe(32);
    expect(total(r.rows, 'wo.open').value).toBe(openWorkOrders(db(), s).length);
    expect(total(r.rows, 'wo.open').value).toBe(25);
    expect(total(r.rows, 'wo.parts_blocked').value).toBe(partsBlocked(db(), s).length);
    const siteA = executeQuery(db(), u('U-OPS'), q(['fleet.readiness'], { siteIds: ['S-A'] }));
    const ac = availabilityCounts(db(), { siteIds: ['S-A'], period: '7d' });
    expect(total(siteA.rows, 'fleet.readiness')).toMatchObject({ num: ac.operational, den: ac.total });
  });

  it('reconciles site groups to the total and recomputes ratios from counts', () => {
    const r = executeQuery(db(), u('U-OPS'), q(['wo.open', 'fleet.readiness'], { groupBy: 'site' }));
    const parts = r.rows.filter((x) => x.metricId === 'wo.open' && x.group !== 'all');
    expect(parts.reduce((n, x) => n + (x.value ?? 0), 0)).toBe(total(r.rows, 'wo.open').value);
    const ready = r.rows.filter((x) => x.metricId === 'fleet.readiness' && x.group !== 'all');
    expect(ready.reduce((n, x) => n + (x.num ?? 0), 0)).toBe(32);
    for (const g of ready) expect(g.value).toBeCloseTo((g.num! / g.den!) * 100);
    expect(r.status).toBe('Complete');
  });

  it('counts overlapping downtime once', () => {
    const d = db();
    const start = new Date(nowMs() - 30 * HOUR).toISOString();
    d.downtime.push({ id: 'DT-T1', assetId: 'GPU-020', siteId: 'S-A', reason: 'Breakdown', planned: false, start, end: new Date(nowMs() - 20 * HOUR).toISOString() },
      { id: 'DT-T2', assetId: 'GPU-020', siteId: 'S-A', reason: 'Corrective', planned: false, start: new Date(nowMs() - 25 * HOUR).toISOString(), end: new Date(nowMs() - 18 * HOUR).toISOString() });
    const r = executeQuery(d, u('U-OPS'), q(['fleet.downtime_hours']));
    const raw = downtime(d, { siteIds: ALL, period: 'custom', customFrom: periodDates('7d').from, customTo: periodDates('7d').to });
    expect(total(r.rows, 'fleet.downtime_hours').value).toBeCloseTo(raw.totalHours);
    expect(raw.rawHours - raw.totalHours).toBeGreaterThanOrEqual(5 - 1e-6); // the 5 h overlap is removed
  });

  it('shows N/A for a zero denominator and Unknown (not zero) for a missing source', () => {
    const r = executeQuery(db(), u('U-OPS'), q(['pm.compliance', 'q.first_pass'], { from: '2026-01-01', to: '2026-01-01' }));
    expect(total(r.rows, 'pm.compliance')).toMatchObject({ value: null, den: 0 });
    expect(total(r.rows, 'pm.compliance').note).toMatch(/N\/A/);
    db().integrations.find((i) => i.id === 'INT-FLEET')!.health = 'Down';
    const s = executeQuery(db(), u('U-OPS'), q(['dq.fleet_feed_age_hours'], { ...periodDates('today') }));
    expect(total(s.rows, 'dq.fleet_feed_age_hours').value).toBeNull();
    expect(s.status).toBe('Needs review');
    expect(s.warnings.join(' ')).toMatch(/unknown, not zero/);
  });

  it('validates scope, metric permission and dimensions before aggregation', () => {
    const sup = validateQuery(db(), u('U-SUP-B'), q(['wo.open'], { siteIds: ['S-A'] }));
    expect(sup.ok).toBe(false);
    expect(sup.errors.join(' ')).toMatch(/outside your scope/);
    expect(sup.errors.join(' ')).not.toMatch(/Demo Site A/);
    expect(validateQuery(db(), u('U-OPS'), q(['wo.open', 'drop_table'])).errors.join(' ')).toMatch(/Unknown metric/);
    expect(validateQuery(db(), u('U-STK'), q(['cm.attainment'])).errors.join(' ')).toMatch(/cust\.view/);
    expect(validateQuery(db(), u('U-OPS'), q(['rnt.utilization'], { groupBy: 'type' })).ok).toBe(false);
    expect(validateQuery(db(), u('U-CUS'), q(['wo.open'])).ok).toBe(false);
    expect(validateQuery(db(), u('U-SUP-B'), q(['wo.open'], { siteIds: undefined as never })).spec.siteIds).toEqual(['S-B']);
    expect(validateQuery(db(), u('U-OPS'), q(['wo.open'], { templateId: 'TPL-CUST' })).errors.join(' ')).toMatch(/exactly one customer/);
  });
});

describe('M13 runs, narratives and publication', () => {
  it('keeps runs immutable; rerun creates a new run and old runs keep retired definitions', () => {
    const r1 = createReportRun(u('U-OPS'), q(['wo.open']), 'UI');
    const before = JSON.stringify(r1.rows);
    const w = db().workOrders.find((x) => x.status === 'Assigned')!; w.status = 'Cancelled';
    const r2 = rerun(u('U-OPS'), r1.id);
    expect(r2.id).not.toBe(r1.id);
    expect(r2.rerunOf).toBe(r1.id);
    expect(JSON.stringify(db().reportRuns.find((x) => x.id === r1.id)!.rows)).toBe(before);
    expect(total(r2.rows, 'wo.open').value).toBe(total(r1.rows, 'wo.open').value - 1);
    const old = db().reportRuns.find((x) => x.id === 'RR-0001')!;
    expect(old.calc['pm.compliance']).toBe(1);
    expect(METRICS.find((m) => m.id === 'pm.compliance')!.version).toBe(2);
  });

  it('rejects narrative numbers that are not in the run and enforces two-person approval', () => {
    const r = createReportRun(u('U-OPS'), q(['wo.open', 'fleet.readiness']), 'UI');
    expect(failed(pv('U-OPS', 'rpt_revision', 'reportRun', r.id, { narrative: 'Open work stands at 99 jobs this week, readiness is fine.' }))).toContain('Every number in the narrative appears in the run');
    const rc = go('U-OPS', 'rpt_revision', 'reportRun', r.id, { narrative: `Open work: ${total(r.rows, 'wo.open').value} jobs. Readiness 80.0% (32 of 40).` });
    expect(failed(pv('U-OPS', 'rpt_approve', 'reportRevision', rc.resultRef))).toContain('Approver is not the drafter');
    expect(code(() => commitPreview(u('U-MM'), pv('U-MM', 'rpt_approve', 'reportRevision', rc.resultRef, {}, 'MCP').id, 'MCP'))).toBe('unauthorized');
    expect(go('U-MM', 'rpt_approve', 'reportRevision', rc.resultRef).message).toMatch(/Approved/);
    expect(failed(pv('U-MM', 'rpt_publish', 'reportRevision', rc.resultRef))).toContain('Customer-safe run for the same customer');
  });

  it('publishes only to the named customer and revocation removes access', () => {
    const r = createReportRun(u('U-OPS'), { templateId: 'TPL-CUST', metricIds: ['wo.open', 'wo.closed', 'fleet.readiness'], groupBy: 'none', customerId: 'C-01', siteIds: ['S-A', 'S-B'], ...periodDates('30d') }, 'UI');
    const v = go('U-OPS', 'rpt_revision', 'reportRun', r.id, { narrative: `Open work for your equipment: ${total(r.rows, 'wo.open').value}.`, audience: 'Customer' }).resultRef;
    go('U-MM', 'rpt_approve', 'reportRevision', v);
    go('U-MM', 'rpt_publish', 'reportRevision', v);
    expect(customerReports(db(), 'C-01', ['S-A', 'S-B']).map((x) => x.v.id)).toContain(v);
    expect(customerReports(db(), 'C-03', ['S-A'])).toHaveLength(0);
    expect(exportRun(u('U-CUS'), r.id, 'csv', v).content).not.toMatch(/source_refs/);
    expect(code(() => exportRun(u('U-CUS-B'), r.id, 'pdf'))).toBe('not_found');
    expect(db().notifications.some((n) => n.toCustomerId === 'C-01' && n.link?.id === v)).toBe(true);
    expect(failed(pv('U-MM', 'rpt_revoke', 'reportRevision', v, { reason: '' }))).toContain('Reason recorded');
    go('U-MM', 'rpt_revoke', 'reportRevision', v, { reason: 'Source correction' });
    expect(customerReports(db(), 'C-01', ['S-A', 'S-B']).map((x) => x.v.id)).not.toContain(v);
    expect(code(() => exportRun(u('U-CUS'), r.id, 'pdf', v))).toBe('not_found');
    expect(db().reportRevisions.find((x) => x.id === 'RV-0002')!.state).toBe('Revoked'); // seeded revoked report stays hidden
    expect(customerReports(db(), 'C-01', ['S-A', 'S-B']).map((x) => x.v.id)).toEqual(['RV-0001']);
  });

  it('generates a scheduled period once, even on retry', () => {
    const n0 = db().notifications.length, r0 = db().reportRuns.length;
    const a = go('U-SUP-A', 'rpt_schedule_run', 'reportSchedule', 'RS-01');
    const b = go('U-SUP-A', 'rpt_schedule_run', 'reportSchedule', 'RS-01');
    expect(b.replayed).toBe(true);
    expect(b.resultRef).toBe(a.resultRef);
    expect(db().reportRuns.length).toBe(r0 + 1);
    expect(db().notifications.length).toBe(n0 + 1);
    expect(failed(pv('U-OPS', 'rpt_schedule_run', 'reportSchedule', 'RS-02'))).toContain('Schedule active');
    expect(failed(pv('U-SUP-B', 'rpt_schedule_run', 'reportSchedule', 'RS-01'))).toContain('Inside your site scope');
    expect(code(() => commitPreview(u('U-OPS'), pv('U-OPS', 'rpt_schedule', 'reportSchedule', 'RS-02', { op: 'resume' }, 'MCP').id, 'MCP'))).toBe('unauthorized');
  });
});

describe('M13 exports, agent and MCP limits', () => {
  it('neutralizes formula cells in CSV and writes a valid paged PDF', () => {
    const r = createReportRun(u('U-OPS'), q(['wo.open'], { groupBy: 'site' }), 'UI');
    const csv = runCsv(db(), { ...r, rows: r.rows.map((x) => ({ ...x, groupLabel: '=HYPERLINK("x")' })) });
    expect(csv).toContain(`"'=HYPERLINK(""x"")"`);
    expect(csv.split('\n')[0]).toMatch(/^# /);
    const pdf = runPdf(db(), r);
    expect(pdf.startsWith('%PDF-1.4')).toBe(true);
    expect(pdf).toContain('Page 1 of');
    const xref = Number(pdf.match(/startxref\n(\d+)/)![1]);
    expect(pdf.slice(xref, xref + 4)).toBe('xref');
  });

  it('parses questions into catalog queries, clarifies ambiguity and refuses SQL or staff ranking', () => {
    expect(parseReportQuestion(db(), 'Equipment readiness by site today')).toMatchObject({ status: 'ready', spec: { groupBy: 'site', metricIds: ['fleet.readiness'] } });
    expect(parseReportQuestion(db(), 'How many units were unavailable at Site A last week?').status).toBe('clarify');
    expect(parseReportQuestion(db(), 'SELECT * FROM work_orders WHERE 1=1').status).toBe('denied');
    expect(parseReportQuestion(db(), 'rank technicians by speed').status).toBe('denied');
    expect(parseReportQuestion(db(), 'What is our MTBF?').status).toBe('limited');
    const site = parseReportQuestion(db(), 'Monthly maintenance report for Site A');
    expect(site.spec?.siteIds).toEqual(['S-A']);
    const call = (who: string) => (t: string, a?: Record<string, unknown>) => invoke(u(who), t, a ?? {}, 'reporting');
    const ok = askReports('Equipment readiness by site today', call('U-OPS'));
    expect(ok.status).toBe('answered');
    expect(ok.facts.join(' ')).toMatch(/80\.0% \(32 of 40\)/);
    expect(db().reportRuns.find((x) => x.id === ok.runId)!.via).toBe('MCP');
    expect(askReports('Which customer had the worst service target attainment this month?', call('U-STK')).status).toBe('denied');
    expect(askReports('PM compliance by site at Site A', call('U-SUP-B')).status).toBe('denied');
  });

  it('exposes no SQL or commit tool and every tool is uniquely named', () => {
    expect(REPORTING_TOOLS.some((t) => t.mode === 'commit')).toBe(false);
    expect(toolCatalog().some((t) => /sql|raw_query|execute_query/.test(t.name))).toBe(false);
    expect(new Set(toolCatalog().map((t) => t.name)).size).toBe(toolCatalog().length);
    const r = invoke(u('U-SUP-B'), 'get_report_run', { runId: 'RR-0002' });
    expect(r.ok).toBe(false);
    expect(invoke(u('U-CUS'), 'list_report_catalog').ok).toBe(false);
    expect(DAY).toBeGreaterThan(0);
  });
});
