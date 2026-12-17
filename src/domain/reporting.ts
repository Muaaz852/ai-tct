/**
 * M13 semantic metric catalog and report engine. Every figure is computed from the shared records
 * through the M01 metric functions (domain/metrics.ts) and the owning module's rules (M04, M05, M08,
 * M09, M10, M12), so dashboards, reports, AI answers and exports use one definition. Ratios are
 * recomputed from counts per group (never averaged); missing sources return null (unknown), not zero.
 */
import { DAY, HOUR, dayStartFromIso, fmtDateTime, ms, nowMs } from './clock';
import { completionOf, statusOf } from './customers';
import { isTelemetryStale } from './equipment';
import { shortages } from './inventory';
import {
  availabilityCounts, awaitingRelease, awaitingReview, downtime, openIncidents, openWorkOrders, partsBlocked, pmCompliance, pmRows,
  repairTurnaround, repeatFaults, scopedAssets, scopedWorkOrders, unassigned, type Scope,
} from './metrics';
import { can, siteScope, type Permission } from './rbac';
import { fleetMetrics, utilization } from './rental';
import type { DB, EquipmentTypeId, ID, ReportGroupBy, ReportQuerySpec, ReportRow, ReportRun, User } from './types';

export type Unit = 'count' | '%' | 'hours' | 'days';
export interface MetricValue { value: number | null; num?: number; den?: number; sample?: number; refs: ID[]; note?: string }
interface Ctx { db: DB; s: Scope; start: number; end: number; at: number; user: User }
export interface MetricDef {
  id: string; label: string; version: number; owner: string; basis: 'Snapshot (as of)' | 'Period (during)'; unit: Unit; meaning: string; formula: string;
  dims: ReportGroupBy[]; perm?: Permission; additive: boolean; customerSafe?: boolean; history?: { version: number; until: string; change: string }[];
  compute: (c: Ctx) => MetricValue;
}

const A: ReportGroupBy[] = ['none', 'site', 'type', 'customer'];
const S: ReportGroupBy[] = ['none', 'site'];
const ids = <T extends { id: ID }>(xs: T[]) => xs.map((x) => x.id);
const cnt = <T extends { id: ID }>(xs: T[], note?: string): MetricValue => ({ value: xs.length, refs: ids(xs), note });
const ratio = (num: number, den: number, refs: ID[], note?: string): MetricValue => ({ value: den ? (num / den) * 100 : null, num, den, refs, note: den ? note : 'N/A: no qualifying records in the denominator' });
const median = (xs: number[]) => { if (!xs.length) return null; const v = [...xs].sort((a, b) => a - b); const m = Math.floor(v.length / 2); return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2; };
const inPeriod = (iso: string | undefined, c: Ctx) => !!iso && ms(iso) >= c.start && ms(iso) < c.end;
const scopedUser = (c: Ctx): User => ({ ...c.user, siteScope: c.s.siteIds });
const custSites = (c: Ctx) => (c.s.customerId ? (x: { customerId?: ID }) => x.customerId === c.s.customerId : () => true);

export const METRICS: MetricDef[] = [
  { id: 'fleet.active', label: 'Active fleet', version: 1, owner: 'M02', basis: 'Snapshot (as of)', unit: 'count', dims: A, additive: true, customerSafe: true,
    meaning: 'Distinct active assets in scope.', formula: 'count(assets where lifecycle = Active)', compute: (c) => cnt(scopedAssets(c.db, c.s)) },
  { id: 'fleet.readiness', label: 'Equipment readiness', version: 1, owner: 'M01/M02', basis: 'Snapshot (as of)', unit: '%', dims: A, additive: false, customerSafe: true,
    meaning: 'Operational snapshot, not safety clearance and not the rental pool.', formula: '(Available + In Use) / active assets',
    compute: (c) => { const v = availabilityCounts(c.db, c.s); return ratio(v.operational, v.total, ids(scopedAssets(c.db, c.s).filter((a) => a.availability === 'Available' || a.availability === 'In Use'))); } },
  { id: 'fleet.available', label: 'Available equipment', version: 1, owner: 'M02', basis: 'Snapshot (as of)', unit: 'count', dims: A, additive: true,
    meaning: 'Available only; In Use is not free.', formula: 'count(active assets where state = Available)', compute: (c) => cnt(scopedAssets(c.db, c.s).filter((a) => a.availability === 'Available')) },
  { id: 'fleet.awaiting_release', label: 'Awaiting authorized release', version: 1, owner: 'M08', basis: 'Snapshot (as of)', unit: 'count', dims: A, additive: true,
    meaning: 'Assets in the release state, not review records.', formula: 'count(assets where state = Awaiting Authorized Release)', compute: (c) => cnt(awaitingRelease(c.db, c.s)) },
  { id: 'fleet.downtime_hours', label: 'Equipment downtime', version: 1, owner: 'M02/M03', basis: 'Period (during)', unit: 'hours', dims: A, additive: true,
    meaning: 'Union of unavailable intervals per asset, clipped to the period; open intervals end at the as-of time.', formula: 'sum over assets of |union(intervals) ∩ [start, end)|',
    compute: (c) => { const d = downtime(c.db, c.s, c.at); return { value: d.totalHours, sample: d.records.length, refs: d.perAsset.map((p) => p.assetId), note: `${d.records.length} intervals; raw sum ${d.rawHours.toFixed(1)} h before removing overlaps` }; } },
  { id: 'fleet.unplanned_downtime_hours', label: 'Unplanned downtime', version: 1, owner: 'M02/M03', basis: 'Period (during)', unit: 'hours', dims: A, additive: true,
    meaning: 'Union of unplanned intervals per asset, clipped.', formula: 'as downtime, intervals flagged unplanned', compute: (c) => { const d = downtime(c.db, c.s, c.at); return { value: d.unplannedHours, refs: d.perAsset.filter((p) => p.unplanned > 0).map((p) => p.assetId) }; } },
  { id: 'inc.open', label: 'Unresolved incidents', version: 1, owner: 'M03', basis: 'Snapshot (as of)', unit: 'count', dims: A, additive: true,
    meaning: 'Open or linked incidents; a reported event is not always a confirmed breakdown.', formula: 'count(incidents where status in Open, Linked to work order)', compute: (c) => cnt(openIncidents(c.db, c.s)) },
  { id: 'inc.reported', label: 'Incidents reported', version: 1, owner: 'M03', basis: 'Period (during)', unit: 'count', dims: A, additive: true,
    meaning: 'Distinct incidents reported in the period, excluding duplicates and cancellations.', formula: 'count(incidents where reportedAt in [start, end))',
    compute: (c) => { const inScope = new Set(ids(scopedAssets(c.db, c.s))); return cnt(c.db.faults.filter((f) => inScope.has(f.assetId) && inPeriod(f.reportedAt, c) && !['Duplicate', 'Cancelled'].includes(f.status))); } },
  { id: 'inc.repeat_assets', label: 'Assets with repeat incidents', version: 1, owner: 'M03', basis: 'Snapshot (as of)', unit: 'count', dims: A, additive: true,
    meaning: 'Heuristic recurrence (3+ incidents in 60 days, KB-MNT-010), not a confirmed cause.', formula: 'count(assets with ≥3 non-duplicate incidents in 60 days)',
    compute: (c) => { const r = repeatFaults(c.db, c.s, c.at).filter((x) => x.level === 'Repeat fault'); return { value: r.length, refs: r.map((x) => x.asset.id) }; } },
  { id: 'wo.total', label: 'Work orders (existing)', version: 1, owner: 'M05', basis: 'Snapshot (as of)', unit: 'count', dims: A, additive: true,
    meaning: 'Distinct jobs in scope at the as-of time, all states.', formula: 'count(distinct work orders)', compute: (c) => cnt(scopedWorkOrders(c.db, c.s)) },
  { id: 'wo.open', label: 'Open work', version: 1, owner: 'M05', basis: 'Snapshot (as of)', unit: 'count', dims: A, additive: true, customerSafe: true,
    meaning: 'Nonterminal jobs (not Closed or Cancelled).', formula: 'count(work orders where status not terminal)', compute: (c) => cnt(openWorkOrders(c.db, c.s)) },
  { id: 'wo.parts_blocked', label: 'Parts-blocked jobs', version: 1, owner: 'M05/M09', basis: 'Snapshot (as of)', unit: 'count', dims: A, additive: true,
    meaning: 'Open jobs On Hold with reason Parts Unavailable; a subset of held jobs.', formula: 'count(open jobs where status = On Hold and holdReason = Parts Unavailable)', compute: (c) => cnt(partsBlocked(c.db, c.s)) },
  { id: 'wo.awaiting_review', label: 'Jobs awaiting review', version: 1, owner: 'M05/M08', basis: 'Snapshot (as of)', unit: 'count', dims: A, additive: true,
    meaning: 'Job review state; not the asset release state.', formula: 'count(jobs where status = Awaiting Review)', compute: (c) => cnt(awaitingReview(c.db, c.s)) },
  { id: 'wo.unassigned', label: 'Unassigned jobs', version: 1, owner: 'M05/M06', basis: 'Snapshot (as of)', unit: 'count', dims: A, additive: true,
    meaning: 'Draft or Triaged jobs with no technician.', formula: 'count(open jobs in Draft/Triaged without assignee)', compute: (c) => cnt(unassigned(c.db, c.s)) },
  { id: 'wo.closed', label: 'Jobs closed', version: 1, owner: 'M05', basis: 'Period (during)', unit: 'count', dims: A, additive: true, customerSafe: true,
    meaning: 'Jobs whose closure time falls in the period.', formula: 'count(jobs where closedAt in [start, end))', compute: (c) => cnt(scopedWorkOrders(c.db, c.s).filter((w) => w.status === 'Closed' && inPeriod(w.closedAt, c))) },
  { id: 'wo.backlog_age_days', label: 'Median backlog age', version: 1, owner: 'M05', basis: 'Snapshot (as of)', unit: 'days', dims: A, additive: false,
    meaning: 'As-of minus creation time for current open jobs.', formula: 'median(asOf − createdAt) over open jobs',
    compute: (c) => { const o = openWorkOrders(c.db, c.s); return { value: median(o.map((w) => (c.at - ms(w.createdAt)) / DAY)), sample: o.length, refs: ids(o) }; } },
  { id: 'wo.repair_turnaround_hours', label: 'Repair turnaround (mean)', version: 1, owner: 'M01/M05', basis: 'Period (during)', unit: 'hours', dims: A, additive: false,
    meaning: 'Repair start to technician completion for closed corrective jobs; not downtime and not MTTR.', formula: 'mean(technicianCompletedAt − repairStartedAt)',
    compute: (c) => { const r = repairTurnaround(c.db, { ...c.s }); const rows = r.rows.filter((w) => inPeriod(w.technicianCompletedAt, c)); const h = rows.map((w) => (ms(w.technicianCompletedAt!) - ms(w.repairStartedAt!)) / HOUR);
      return { value: h.length ? h.reduce((a, b) => a + b, 0) / h.length : null, sample: h.length, refs: ids(rows), note: h.length ? undefined : 'No qualifying completed corrective jobs in the period' }; } },
  { id: 'wo.labor_hours', label: 'Recorded labor', version: 1, owner: 'M05', basis: 'Period (during)', unit: 'hours', dims: A, additive: true,
    meaning: 'Valid recorded labor entries; planned capacity is a separate figure.', formula: 'sum(valid labor minutes where start in [start, end)) / 60',
    compute: (c) => { const jobs = new Set(ids(scopedWorkOrders(c.db, c.s))); const l = c.db.woLabor.filter((x) => x.status === 'Valid' && jobs.has(x.workOrderId) && inPeriod(x.start, c)); return { value: l.reduce((n, x) => n + x.minutes, 0) / 60, sample: l.length, refs: ids(l) }; } },
  { id: 'pm.due_today', label: 'PM due today', version: 1, owner: 'M04', basis: 'Snapshot (as of)', unit: 'count', dims: A, additive: true,
    meaning: 'Incomplete approved occurrences due on the current local day; unknown due dates excluded.', formula: 'count(PM occurrences in state Due today)', compute: (c) => { const r = pmRows(c.db, c.s, c.at).filter((x) => x.state === 'Due today'); return { value: r.length, refs: r.map((x) => x.inst.id) }; } },
  { id: 'pm.overdue', label: 'PM overdue', version: 1, owner: 'M04', basis: 'Snapshot (as of)', unit: 'count', dims: A, additive: true,
    meaning: 'Incomplete occurrences due before the current local day; a later slot does not reset due.', formula: 'count(PM occurrences in state Overdue)', compute: (c) => { const r = pmRows(c.db, c.s, c.at).filter((x) => x.state === 'Overdue'); return { value: r.length, refs: r.map((x) => x.inst.id) }; } },
  { id: 'pm.compliance', label: 'PM period compliance', version: 2, owner: 'M04', basis: 'Period (during)', unit: '%', dims: A, additive: false,
    history: [{ version: 1, until: '2026-12-15', change: 'v1 counted completions up to one day after the due day as on time; v2 requires completion on or before the due day (KB-RPT-001 rev 2).' }],
    meaning: 'Occurrences due in the period completed on or before their due day, over eligible due occurrences.', formula: 'on-time completed / eligible due occurrences (due day ended or completed)',
    compute: (c) => { const r = pmCompliance(c.db, c.s, c.at); return ratio(r.num, r.den, r.rows.map((x) => x.inst.id), `${r.num} on time of ${r.den} eligible`); } },
  { id: 'q.first_pass', label: 'First-pass review acceptance', version: 1, owner: 'M08', basis: 'Period (during)', unit: '%', dims: A, additive: false,
    meaning: 'Decided first submissions accepted without a correction request.', formula: 'accepted v1 submissions / decided v1 submissions (decided in period)',
    compute: (c) => { const jobs = new Set(ids(scopedWorkOrders(c.db, c.s))); const d = c.db.woSubmissions.filter((x) => x.version === 1 && jobs.has(x.workOrderId) && x.outcome !== 'Pending' && inPeriod(x.decidedAt, c));
      const ok = d.filter((x) => x.outcome === 'Accepted' || x.outcome === 'Verified (demo fixture)'); return ratio(ok.length, d.length, ids(d)); } },
  { id: 'cm.attainment', label: 'Service target attainment', version: 1, owner: 'M10', basis: 'Period (during)', unit: '%', dims: ['none', 'site', 'customer'], perm: 'cust.view', additive: false, customerSafe: true,
    meaning: 'Met / (Met + Missed) among decided commitments; unconfigured and review-required excluded. Demo example targets, not TCT SLAs.', formula: 'Met / (Met + Missed), qualifying completion event in period',
    compute: (c) => { const f = custSites(c); const d = c.db.commitmentInstances.filter((i) => c.s.siteIds.includes(i.siteId) && f(i)).map((i) => ({ i, st: statusOf(c.db, i, c.at), done: completionOf(c.db, i) }))
      .filter((x) => (x.st === 'Met' || x.st === 'Missed') && inPeriod(x.done?.occurredAt, c));
      return ratio(d.filter((x) => x.st === 'Met').length, d.length, d.map((x) => x.i.id)); } },
  { id: 'cm.unconfigured', label: 'Commitments without a configured target', version: 1, owner: 'M10', basis: 'Snapshot (as of)', unit: 'count', dims: ['none', 'site', 'customer'], perm: 'cust.view', additive: true,
    meaning: 'Shown as unknown and excluded from attainment.', formula: 'count(instances with status Not configured or Review required)',
    compute: (c) => { const f = custSites(c); return cnt(c.db.commitmentInstances.filter((i) => c.s.siteIds.includes(i.siteId) && f(i) && ['Not configured', 'Review required'].includes(statusOf(c.db, i, c.at)))); } },
  { id: 'inv.short_requests', label: 'Part requests short', version: 1, owner: 'M09', basis: 'Snapshot (as of)', unit: 'count', dims: S, perm: 'inv.view', additive: true,
    meaning: 'Requests with outstanding quantity for open jobs. Quantities are never summed across SKUs or units.', formula: 'count(part requests with outstanding > 0 on open jobs)',
    compute: (c) => { const r = shortages(c.db, scopedUser(c)); return { value: r.length, refs: r.map((x) => x.r.id) }; } },
  { id: 'rnt.free_now', label: 'Rental free pool', version: 1, owner: 'M12', basis: 'Snapshot (as of)', unit: 'count', dims: S, perm: 'rental.view', additive: true,
    meaning: 'Approved rental pool units free now; distinct from readiness.', formula: 'count(pool units Available and Eligible for the next hour)', compute: (c) => cnt(fleetMetrics(c.db, scopedUser(c), c.at).freeNow) },
  { id: 'rnt.utilization', label: 'Rental assignment utilization', version: 1, owner: 'M12', basis: 'Period (during)', unit: '%', dims: S, perm: 'rental.view', additive: false,
    meaning: 'Assigned interval time over eligible pool time; not operating hours.', formula: 'assigned unit-time / eligible pool unit-time',
    compute: (c) => { const u = utilization(c.db, scopedUser(c), Math.max(1, Math.round((c.end - c.start) / DAY)), c.at); return { value: u.pct, num: Math.round(u.assignedDays * 10) / 10, den: Math.round(u.denominatorDays * 10) / 10, refs: [], note: 'Unit-days; operating hours unknown' }; } },
  { id: 'rnt.overdue_returns', label: 'Overdue rental returns', version: 1, owner: 'M12', basis: 'Snapshot (as of)', unit: 'count', dims: S, perm: 'rental.view', additive: true,
    meaning: 'On-hire rentals past their confirmed end.', formula: 'count(rentals On hire where end < asOf)', compute: (c) => cnt(fleetMetrics(c.db, scopedUser(c), c.at).overdue) },
  { id: 'dq.stale_telemetry', label: 'Assets with stale telemetry', version: 1, owner: 'M02/M17', basis: 'Snapshot (as of)', unit: 'count', dims: A, additive: true,
    meaning: 'Last telemetry older than the source threshold.', formula: 'count(active assets with stale telemetry)', compute: (c) => cnt(scopedAssets(c.db, c.s).filter((a) => isTelemetryStale(c.db, a, c.at))) },
  { id: 'dq.fleet_feed_age_hours', label: 'Fleet feed age', version: 1, owner: 'M17', basis: 'Snapshot (as of)', unit: 'hours', dims: ['none'], additive: false,
    meaning: 'Age of the last verified fleet telemetry sync (simulated connection).', formula: 'asOf − lastSyncAt (unknown when the source is down)',
    compute: (c) => { const i = c.db.integrations.find((x) => x.id === 'INT-FLEET'); if (!i || i.health === 'Down' || !i.lastSyncAt) return { value: null, refs: i ? [i.id] : [], note: 'Unknown: fleet source unavailable' }; return { value: (c.at - ms(i.lastSyncAt)) / HOUR, refs: [i.id] }; } },
];
export const metricOf = (id: string) => METRICS.find((m) => m.id === id);
export const metricAllowed = (user: User, m: MetricDef) => !m.perm || can(user.role, m.perm);

export interface BuiltInTemplate { id: ID; name: string; description: string; audience: 'Internal' | 'Customer-safe'; metricIds: string[]; groupBy: ReportGroupBy; period: 'today' | '7d' | '30d' }
export const REPORT_TEMPLATES: BuiltInTemplate[] = [
  { id: 'TPL-EXEC', name: 'Executive Operations Summary', audience: 'Internal', groupBy: 'none', period: '7d', description: 'Readiness, open work, downtime, PM, parts, quality, commitment and rental figures with sources.',
    metricIds: ['fleet.readiness', 'fleet.active', 'wo.open', 'wo.parts_blocked', 'fleet.downtime_hours', 'pm.overdue', 'pm.compliance', 'wo.awaiting_review', 'fleet.awaiting_release', 'cm.attainment', 'rnt.free_now'] },
  { id: 'TPL-DAILY', name: 'Daily Site Operations', audience: 'Internal', groupBy: 'site', period: 'today', description: 'Current fleet snapshot, incidents, today\'s work and PM, parts blockers by site.',
    metricIds: ['fleet.readiness', 'inc.open', 'wo.open', 'pm.due_today', 'pm.overdue', 'wo.parts_blocked'] },
  { id: 'TPL-FLEET', name: 'Fleet Availability & Downtime', audience: 'Internal', groupBy: 'type', period: '7d', description: 'States by class and union downtime by period.',
    metricIds: ['fleet.active', 'fleet.readiness', 'fleet.available', 'fleet.awaiting_release', 'fleet.downtime_hours', 'fleet.unplanned_downtime_hours'] },
  { id: 'TPL-BD', name: 'Breakdown & Corrective Maintenance', audience: 'Internal', groupBy: 'site', period: '30d', description: 'Incidents, repeat observations, repair turnaround and corrective closures.',
    metricIds: ['inc.reported', 'inc.open', 'inc.repeat_assets', 'wo.repair_turnaround_hours', 'wo.closed'] },
  { id: 'TPL-PM', name: 'Preventive Maintenance Compliance', audience: 'Internal', groupBy: 'site', period: '30d', description: 'Due cohort compliance, overdue and due today.',
    metricIds: ['pm.compliance', 'pm.overdue', 'pm.due_today'] },
  { id: 'TPL-WO', name: 'Work Order Backlog', audience: 'Internal', groupBy: 'site', period: '7d', description: 'Backlog, age, unassigned, parts blockers and recorded labor (no staff ranking).',
    metricIds: ['wo.total', 'wo.open', 'wo.unassigned', 'wo.parts_blocked', 'wo.backlog_age_days', 'wo.labor_hours'] },
  { id: 'TPL-Q', name: 'Quality & Authorized Release', audience: 'Internal', groupBy: 'site', period: '30d', description: 'Review queue, first-pass acceptance and assets awaiting release.',
    metricIds: ['wo.awaiting_review', 'q.first_pass', 'fleet.awaiting_release'] },
  { id: 'TPL-INV', name: 'Inventory & Parts Impact', audience: 'Internal', groupBy: 'site', period: '7d', description: 'Short part requests and the jobs they hold.', metricIds: ['inv.short_requests', 'wo.parts_blocked'] },
  { id: 'TPL-CM', name: 'Customer & Service Commitment', audience: 'Internal', groupBy: 'customer', period: '30d', description: 'Attainment of configured demo targets and unconfigured commitments by customer.',
    metricIds: ['cm.attainment', 'cm.unconfigured', 'wo.open'] },
  { id: 'TPL-RNT', name: 'Rental & Fleet Allocation', audience: 'Internal', groupBy: 'site', period: '30d', description: 'Free pool, assignment utilization and overdue returns.', metricIds: ['rnt.free_now', 'rnt.utilization', 'rnt.overdue_returns'] },
  { id: 'TPL-DQ', name: 'Integration & Data Quality', audience: 'Internal', groupBy: 'none', period: 'today', description: 'Source freshness and stale telemetry.', metricIds: ['dq.fleet_feed_age_hours', 'dq.stale_telemetry'] },
  { id: 'TPL-CUST', name: 'Customer Service Report', audience: 'Customer-safe', groupBy: 'none', period: '30d', description: 'One customer\'s serviced equipment, open and closed work and target attainment. Explicit customer-safe projection.',
    metricIds: ['fleet.active', 'fleet.readiness', 'wo.open', 'wo.closed', 'cm.attainment'] },
];
export const templateOf = (db: DB, id: ID) => REPORT_TEMPLATES.find((t) => t.id === id) ?? db.reportTemplates.find((t) => t.id === id);

// ---------- dates ----------
export const dayIso = (t: number) => new Date(t + 3 * HOUR).toISOString().slice(0, 10);
export function periodDates(period: 'today' | '7d' | '30d', at = nowMs()) {
  const to = dayIso(at);
  return { from: period === 'today' ? to : dayIso(at - (period === '7d' ? 6 : 29) * DAY), to };
}
/** Half-open calculation interval for inclusive UI dates, clipped at the as-of time. */
export const rangeOf = (spec: Pick<ReportQuerySpec, 'from' | 'to'>, at = nowMs()) => ({ start: dayStartFromIso(spec.from), end: Math.min(at, dayStartFromIso(spec.to) + DAY) });

// ---------- validation ----------
export interface Validation { ok: boolean; errors: string[]; warnings: string[]; spec: ReportQuerySpec }
const DATE = /^\d{4}-\d{2}-\d{2}$/;
export function validateQuery(db: DB, user: User, raw: Partial<ReportQuerySpec>, at = nowMs()): Validation {
  const errors: string[] = [], warnings: string[] = [];
  const allowedSites = siteScope(user, db);
  const metricIds = [...new Set((Array.isArray(raw.metricIds) ? raw.metricIds : []).map(String))];
  const groupBy = (raw.groupBy ?? 'none') as ReportGroupBy;
  const siteIds = (Array.isArray(raw.siteIds) && raw.siteIds.length ? raw.siteIds.map(String) : allowedSites);
  const spec: ReportQuerySpec = { templateId: String(raw.templateId ?? 'CUSTOM'), metricIds, groupBy, siteIds, typeId: raw.typeId || undefined, customerId: raw.customerId || undefined, from: String(raw.from ?? ''), to: String(raw.to ?? '') };
  if (user.role === 'customer') errors.push('The internal report builder is not available to customer accounts; approved reports appear in the portal.');
  if (!metricIds.length) errors.push('Choose at least one metric.');
  if (metricIds.length > 12) errors.push('At most 12 metrics per report.');
  for (const id of metricIds) {
    const m = metricOf(id);
    if (!m) { errors.push(`Unknown metric "${id}" (only catalog metrics are allowed).`); continue; }
    if (!metricAllowed(user, m)) errors.push(`${m.label} needs ${m.perm} permission.`);
    if (!m.dims.includes(groupBy)) errors.push(`${m.label} cannot be grouped by ${groupBy}.`);
  }
  if (!['none', 'site', 'type', 'customer'].includes(groupBy)) errors.push(`Unsupported dimension "${groupBy}".`);
  const outside = siteIds.filter((s) => !allowedSites.includes(s));
  if (outside.length) errors.push('One or more requested sites are outside your scope.'); // no site names: avoid confirming they exist
  if (groupBy === 'customer' && !can(user.role, 'cust.view')) errors.push('Grouping by customer needs customer-view permission.');
  if (spec.customerId && !can(user.role, 'cust.view')) errors.push('Filtering by customer needs customer-view permission.');
  if (spec.typeId && !db.equipmentTypes.some((t) => t.id === spec.typeId)) errors.push('Unknown equipment class.');
  if (!DATE.test(spec.from) || !DATE.test(spec.to)) errors.push('Dates must be calendar days (YYYY-MM-DD).');
  else {
    const { start, end } = rangeOf(spec, at);
    if (dayStartFromIso(spec.from) > dayStartFromIso(spec.to)) errors.push('Start date is after end date.');
    else if (start >= at) errors.push('The period starts after the as-of time; future periods have no actuals.');
    else if (end - start > 92 * DAY) errors.push('Periods are limited to 92 days.');
  }
  const tpl = templateOf(db, spec.templateId);
  if (tpl?.audience === 'Customer-safe') {
    if (!spec.customerId) errors.push('A customer-safe report needs exactly one customer.');
    if (metricIds.some((id) => !metricOf(id)?.customerSafe)) errors.push('Customer-safe reports may only use customer-safe metrics.');
    if (groupBy !== 'none') errors.push('Customer-safe reports are not grouped.');
  }
  if (metricIds.some((id) => metricOf(id)?.basis === 'Snapshot (as of)') && metricIds.some((id) => metricOf(id)?.basis === 'Period (during)')) warnings.push('Mixes snapshot (as of now) and period (during the dates) metrics; each row states its basis.');
  return { ok: !errors.length, errors, warnings, spec };
}

// ---------- execution ----------
const groupsOf = (db: DB, spec: ReportQuerySpec, base: Scope): { key: string; label: string; s: Scope }[] => {
  if (spec.groupBy === 'site') return spec.siteIds.map((id) => ({ key: id, label: db.sites.find((x) => x.id === id)?.name ?? id, s: { ...base, siteIds: [id] } }));
  if (spec.groupBy === 'type') return [...new Set(scopedAssets(db, base).map((a) => a.typeId))].sort().map((t) => ({ key: t, label: db.equipmentTypes.find((x) => x.id === t)?.name ?? t, s: { ...base, typeId: t as EquipmentTypeId } }));
  if (spec.groupBy === 'customer') return [...new Set(db.customerSites.filter((cs) => spec.siteIds.includes(cs.siteId) && cs.status === 'Active').map((cs) => cs.customerId))].sort()
    .map((id) => ({ key: id, label: db.customers.find((x) => x.id === id)?.name ?? id, s: { ...base, customerId: id } }));
  return [];
};
const checksum = (v: unknown) => { const t = JSON.stringify(v); let h = 2166136261; for (let i = 0; i < t.length; i++) { h ^= t.charCodeAt(i); h = Math.imul(h, 16777619); } return (h >>> 0).toString(16).padStart(8, '0'); };

export interface ReportResult { rows: ReportRow[]; warnings: string[]; status: ReportRun['status']; periodLabel: string; freshness: string; calc: Record<string, number>; checksum: string }
/** Deterministic execution of a validated spec. Throws nothing; unknowns become null rows with a note. */
export function executeQuery(db: DB, user: User, spec: ReportQuerySpec, at = nowMs()): ReportResult {
  const { start, end } = rangeOf(spec, at);
  const base: Scope = { siteIds: spec.siteIds, typeId: spec.typeId, customerId: spec.customerId, period: 'custom', customFrom: spec.from, customTo: spec.to };
  const groups = groupsOf(db, spec, base);
  const rows: ReportRow[] = [], warnings: string[] = [];
  let review = false;
  for (const id of spec.metricIds) {
    const m = metricOf(id)!;
    const run = (s: Scope, key: string, label: string) => { const v = m.compute({ db, s, start, end, at, user }); rows.push({ metricId: m.id, version: m.version, group: key, groupLabel: label, value: v.value, num: v.num, den: v.den, sample: v.sample, unit: m.unit, refs: v.refs, note: v.note }); return v; };
    const total = run(base, 'all', 'All in scope');
    if (total.value === null && m.unit !== '%' && m.id !== 'wo.repair_turnaround_hours' && m.id !== 'wo.backlog_age_days') { review = true; warnings.push(`${m.label}: source unavailable; shown as unknown, not zero.`); }
    const parts = groups.map((g) => run(g.s, g.key, g.label));
    // reconciliation: additive counts over exclusive groups must add up to the total
    if (m.additive && (spec.groupBy === 'site' || spec.groupBy === 'type') && total.value !== null) {
      const sum = parts.reduce((n, p) => n + (p.value ?? 0), 0);
      if (Math.abs(sum - total.value) > 1e-6) { review = true; warnings.push(`${m.label}: groups add to ${sum.toFixed(2)} but the total is ${total.value.toFixed(2)}; needs review before publication.`); }
    }
  }
  const fleet = db.integrations.find((i) => i.id === 'INT-FLEET');
  const freshness = fleet?.health === 'Down' || !fleet?.lastSyncAt ? 'Fleet telemetry source unavailable (simulated); asset state from recorded transactions' : `Fleet telemetry synced ${fmtDateTime(fleet.lastSyncAt)} (simulated); other records live in this demo`;
  const calc = Object.fromEntries(spec.metricIds.map((id) => [id, metricOf(id)!.version]));
  const periodLabel = spec.from === spec.to ? `${spec.from} (to ${fmtDateTime(new Date(end).toISOString())})` : `${spec.from} to ${spec.to}`;
  return { rows, warnings, status: review ? 'Needs review' : 'Complete', periodLabel, freshness, calc, checksum: checksum(rows.map((r) => [r.metricId, r.group, r.value, r.num, r.den])) };
}

/** Previous equivalent period for comparison. Snapshot metrics have no stored state history, so they are not compared. */
export function comparePeriods(db: DB, user: User, spec: ReportQuerySpec, at = nowMs()) {
  const days = Math.round((dayStartFromIso(spec.to) - dayStartFromIso(spec.from)) / DAY) + 1;
  const prev = { ...spec, from: dayIso(dayStartFromIso(spec.from) - days * DAY), to: dayIso(dayStartFromIso(spec.from) - DAY) };
  const cur = executeQuery(db, user, spec, at), old = executeQuery(db, user, { ...prev }, at);
  const fullCurrent = rangeOf(spec, at).end - rangeOf(spec, at).start >= days * DAY - HOUR;
  return {
    current: { from: spec.from, to: spec.to }, previous: { from: prev.from, to: prev.to },
    note: fullCurrent ? undefined : 'The current period is still running; it is shorter than the previous one, so totals are not like-for-like.',
    items: spec.metricIds.map((id) => {
      const m = metricOf(id)!;
      const a = cur.rows.find((r) => r.metricId === id && r.group === 'all')!, b = old.rows.find((r) => r.metricId === id && r.group === 'all')!;
      if (m.basis === 'Snapshot (as of)') return { metricId: id, label: m.label, comparable: false, reason: 'Snapshot metric: no stored state history for the earlier date.' };
      if (a.value === null || b.value === null) return { metricId: id, label: m.label, comparable: false, reason: 'No qualifying data in one of the periods (N/A).' };
      return { metricId: id, label: m.label, comparable: fullCurrent, current: a.value, previous: b.value, change: a.value - b.value, unit: m.unit, reason: fullCurrent ? undefined : 'Current period incomplete.' };
    }),
  };
}

// ---------- visibility ----------
export const runVisible = (db: DB, user: User, r: ReportRun) => user.role !== 'customer' && r.spec.siteIds.every((s) => siteScope(user, db).includes(s))
  && (!r.spec.customerId || can(user.role, 'cust.view')) && r.spec.metricIds.every((id) => { const m = metricOf(id); return !!m && metricAllowed(user, m); });
/** Customers see only Published customer revisions for their own account and granted sites. */
export function customerReports(db: DB, customerId: ID, siteIds: ID[]) {
  return db.reportRevisions.filter((v) => v.audience === 'Customer' && v.customerId === customerId && v.state === 'Published').map((v) => ({ v, run: db.reportRuns.find((r) => r.id === v.runId)! }))
    .filter(({ run }) => !!run && run.spec.customerId === customerId && run.spec.siteIds.every((s) => siteIds.includes(s)));
}

// ---------- formatting ----------
export const fmtMetric = (v: number | null, unit: string) => v === null ? (unit === '%' ? 'N/A' : 'Unknown') : unit === '%' ? `${v.toFixed(1)}%` : unit === 'hours' ? `${v.toFixed(1)} h` : unit === 'days' ? `${v.toFixed(1)} d` : String(Math.round(v * 100) / 100);

// ---------- narrative check ----------
/** Numbers a narrative may quote: values (at display precisions), numerators, denominators, samples, and numbers in the title/period. */
export function allowedNumbers(run: ReportRun) {
  const out = new Set<string>();
  const add = (n: number | null | undefined) => { if (n === null || n === undefined || !Number.isFinite(n)) return; for (const d of [0, 1, 2]) out.add(String(Number(n.toFixed(d)))); };
  for (const r of run.rows) { add(r.value); add(r.num); add(r.den); add(r.sample); }
  for (const t of `${run.title} ${run.periodLabel} ${run.id} ${run.spec.from} ${run.spec.to}`.match(/\d+(?:\.\d+)?/g) ?? []) out.add(String(Number(t)));
  return out;
}
export function unsupportedNumbers(text: string, run: ReportRun) {
  const ok = allowedNumbers(run);
  return [...new Set((text.match(/\d+(?:\.\d+)?/g) ?? []).filter((t) => !ok.has(String(Number(t)))))];
}

// ---------- data quality queue (derived, never "fixed" here) ----------
export interface DQIssue { id: string; kind: string; detail: string; owner: string; refs: ID[]; blocking: boolean }
export function dataQuality(db: DB, user: User, at = nowMs()): DQIssue[] {
  const sites = siteScope(user, db);
  const s: Scope = { siteIds: sites, period: 'today' };
  const out: DQIssue[] = [];
  const fleet = db.integrations.find((i) => i.id === 'INT-FLEET');
  if (fleet && (fleet.health === 'Down' || fleet.health === 'Degraded')) out.push({ id: 'DQ-FLEET', kind: 'Stale source', detail: `Fleet telemetry connection is ${fleet.health} (simulated); dependent figures show as unknown.`, owner: 'Integration owner (M17)', refs: [fleet.id], blocking: fleet.health === 'Down' });
  const stale = scopedAssets(db, s).filter((a) => isTelemetryStale(db, a, at));
  if (stale.length) out.push({ id: 'DQ-STALE', kind: 'Stale telemetry', detail: `${stale.length} asset(s) have telemetry older than the source threshold.`, owner: 'Fleet data owner (M02)', refs: ids(stale), blocking: false });
  const unknownDue = pmRows(db, s, at).filter((r) => r.inst.status === 'Scheduled' && r.inst.needsData);
  if (unknownDue.length) out.push({ id: 'DQ-PMDUE', kind: 'Unknown PM due baseline', detail: `${unknownDue.length} PM occurrence(s) lack a confirmed due basis; excluded from due and compliance counts.`, owner: 'PM planner (M04)', refs: unknownDue.map((r) => r.inst.id), blocking: false });
  if (can(user.role, 'cust.view')) {
    const nc = db.commitmentInstances.filter((i) => sites.includes(i.siteId) && ['Not configured', 'Review required'].includes(statusOf(db, i, at)));
    if (nc.length) out.push({ id: 'DQ-CMT', kind: 'Unconfigured service target', detail: `${nc.length} commitment instance(s) have no configured or verified target; excluded from attainment.`, owner: 'Customer coordinator (M10)', refs: ids(nc), blocking: false });
  }
  const review = db.reportRuns.filter((r) => r.status === 'Needs review' && runVisible(db, user, r));
  if (review.length) out.push({ id: 'DQ-RUN', kind: 'Reconciliation warning', detail: `${review.length} report run(s) need review before publication.`, owner: 'Report owner', refs: ids(review), blocking: true });
  return out;
}

/** Deterministic factual summary built only from the run's own rows (used by the AI draft and the seed). */
export function factualSummary(db: DB, run: Pick<ReportRun, 'rows' | 'spec' | 'periodLabel' | 'status' | 'warnings'>, audience: 'Internal' | 'Customer' = 'Internal') {
  const totals = run.rows.filter((r) => r.group === 'all');
  const scope = audience === 'Customer' && run.spec.customerId ? `${db.customers.find((c) => c.id === run.spec.customerId)?.name ?? run.spec.customerId} equipment serviced by TCT` : run.spec.siteIds.map((s) => db.sites.find((x) => x.id === s)?.name ?? s).join(', ');
  const lines = [`Scope: ${scope}. Period ${run.periodLabel}.`];
  for (const r of totals) {
    const m = metricOf(r.metricId); if (!m) continue;
    const v = fmtMetric(r.value, r.unit);
    lines.push(`${m.label}: ${v}${r.num !== undefined && r.den !== undefined && r.value !== null ? ` (${r.num} of ${r.den})` : ''}${m.basis === 'Snapshot (as of)' ? ' as of report time' : ''}.`);
  }
  if (run.status !== 'Complete') lines.push('Some figures need review before this report can be approved.');
  else if (run.warnings.some((w) => /unknown/i.test(w))) lines.push('Some sources were unavailable; those figures are shown as unknown, not zero.');
  return lines.join('\n');
}
