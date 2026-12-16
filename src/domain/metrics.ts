/**
 * KPI calculations from shared records (M01 §6). Every KPI is defined by a
 * record predicate; drill-downs use the same predicate, so totals always
 * reconcile with the lists behind them. Snapshot metrics use the as-of state;
 * period metrics use each record's defined event time inside the date range.
 */
import { DAY, HOUR, dayStartFromIso, ms, nowMs, riyadhDayStart } from './clock';
import { isTelemetryStale } from './equipment';
import type { Asset, Availability, DB, EquipmentTypeId, ID, PMInstance, Technician, WorkOrder, WOStatus, Fault } from './types';
import { ACTIVE_WORK, AVAILABILITY_ORDER, OPEN_STATUSES, OPERATIONAL, isOpen } from './workflow';

export type PeriodId = 'today' | '7d' | '30d' | 'custom';
export const PERIODS: { id: PeriodId; label: string }[] = [
  { id: 'today', label: 'Today' },
  { id: '7d', label: 'Last 7 days' },
  { id: '30d', label: 'Last 30 days' },
  { id: 'custom', label: 'Custom' },
];

export interface Scope {
  siteIds: ID[]; // already intersected with the user's permitted sites
  customerId?: ID;
  typeId?: EquipmentTypeId;
  period: PeriodId;
  customFrom?: string; // yyyy-mm-dd (Riyadh)
  customTo?: string;
}

export function periodRange(s: Pick<Scope, 'period' | 'customFrom' | 'customTo'>, at = nowMs()): { start: number; end: number; bucketMs: number; label: string } {
  const today = riyadhDayStart(at);
  if (s.period === 'today') return { start: today, end: at, bucketMs: 3 * HOUR, label: 'today' };
  if (s.period === 'custom' && s.customFrom && s.customTo) {
    const start = dayStartFromIso(s.customFrom);
    const end = Math.min(at, dayStartFromIso(s.customTo) + DAY);
    const days = Math.max(1, Math.round((end - start) / DAY));
    return { start, end: Math.max(start + HOUR, end), bucketMs: days > 45 ? 7 * DAY : DAY, label: `${s.customFrom} to ${s.customTo}` };
  }
  const days = s.period === '30d' ? 30 : 7;
  return { start: today - (days - 1) * DAY, end: at, bucketMs: DAY, label: `last ${days} days` };
}

// ---------- scoping ----------
export const assetInScope = (a: Asset, s: Scope) =>
  a.lifecycle === 'Active' && s.siteIds.includes(a.siteId) && (!s.customerId || a.customerId === s.customerId) && (!s.typeId || a.typeId === s.typeId);
export const scopedAssets = (db: DB, s: Scope) => db.assets.filter((a) => assetInScope(a, s));
export const assetMap = (db: DB) => new Map(db.assets.map((a) => [a.id, a]));
export function woInScope(db: DB, w: WorkOrder, s: Scope) {
  const a = db.assets.find((x) => x.id === w.assetId);
  return !!a && assetInScope(a, s);
}
export const scopedWorkOrders = (db: DB, s: Scope) => {
  const m = assetMap(db);
  return db.workOrders.filter((w) => { const a = m.get(w.assetId); return !!a && assetInScope(a, s); });
};

// ---------- availability ----------
export function availabilityCounts(db: DB, s: Scope) {
  const assets = scopedAssets(db, s);
  const counts = Object.fromEntries(AVAILABILITY_ORDER.map((k) => [k, 0])) as Record<Availability, number>;
  for (const a of assets) counts[a.availability]++;
  const operational = OPERATIONAL.reduce((n, k) => n + counts[k], 0);
  return { counts, total: assets.length, operational, unavailable: assets.length - operational, pct: assets.length ? (operational / assets.length) * 100 : null };
}
export const fmtPct = (p: number | null, d = 0) => (p == null ? 'N/A' : `${p.toFixed(d)}%`);

export function siteSummary(db: DB, s: Scope) {
  return s.siteIds.map((siteId) => {
    const ss = { ...s, siteIds: [siteId] };
    const av = availabilityCounts(db, ss);
    return { siteId, ...av, openIncidents: openIncidents(db, ss).length, openJobs: openWorkOrders(db, ss).length };
  });
}

// ---------- incidents ----------
export function openIncidents(db: DB, s: Scope): Fault[] {
  const m = assetMap(db);
  return db.faults.filter((f) => { const a = m.get(f.assetId); return !!a && assetInScope(a, s) && (f.status === 'Open' || f.status === 'Linked to work order'); });
}

// ---------- preventive maintenance ----------
export type PMState = 'Overdue' | 'Due today' | 'Upcoming' | 'Later' | 'Completed' | 'Cancelled';
export interface PMRow { inst: PMInstance; asset: Asset; policyName: string; state: PMState; openWorkOrderId?: ID }
export function pmState(inst: PMInstance, at = nowMs()): PMState {
  if (inst.status !== 'Scheduled') return inst.status;
  const today = riyadhDayStart(at);
  const due = ms(inst.dueAt);
  // M04: an estimated (meter-projected) date is never a confirmed due date; unknown targets stay out of due counts.
  if (inst.needsData && inst.dueBasis !== 'date') return 'Later';
  if (inst.dueBasis === 'estimate') return due < today + 15 * DAY ? 'Upcoming' : 'Later';
  if (due < today) return 'Overdue';
  if (due < today + DAY) return 'Due today';
  if (due < today + 15 * DAY) return 'Upcoming';
  return 'Later';
}
export function pmRows(db: DB, s: Scope, at = nowMs()): PMRow[] {
  const m = assetMap(db);
  return db.pmInstances
    .filter((i) => { const a = m.get(i.assetId); return !!a && assetInScope(a, s); })
    .map((inst) => {
      const wo = db.workOrders.find((w) => w.pmInstanceId === inst.id && isOpen(w.status));
      return { inst, asset: m.get(inst.assetId)!, policyName: db.pmPolicies.find((p) => p.id === inst.policyId)!.name, state: pmState(inst, at), openWorkOrderId: wo?.id };
    })
    .sort((a, b) => ms(a.inst.dueAt) - ms(b.inst.dueAt));
}
/** Compliance: completed on or before the due day / instances due in the period (due days already ended, or completed). */
export function pmCompliance(db: DB, s: Scope, at = nowMs()) {
  const { start, end } = periodRange(s, at);
  const today = riyadhDayStart(at);
  const eligible = pmRows(db, s, at).filter((r) => {
    const due = ms(r.inst.dueAt);
    if (r.inst.status === 'Cancelled' || due < start || due > end) return false;
    return r.inst.status === 'Completed' || due < today;
  });
  const onTime = eligible.filter((r) => r.inst.status === 'Completed' && ms(r.inst.completedAt!) < riyadhDayStart(ms(r.inst.dueAt)) + DAY);
  return { num: onTime.length, den: eligible.length, pct: eligible.length ? (onTime.length / eligible.length) * 100 : null, rows: eligible, onTime };
}

// ---------- work orders ----------
export const openWorkOrders = (db: DB, s: Scope) => scopedWorkOrders(db, s).filter((w) => isOpen(w.status));
export function woStatusCounts(db: DB, s: Scope) {
  const open = openWorkOrders(db, s);
  const counts = Object.fromEntries(OPEN_STATUSES.map((k) => [k, 0])) as Record<WOStatus, number>;
  for (const w of open) counts[w.status]++;
  return { counts, total: open.length };
}
export const unassigned = (db: DB, s: Scope) => openWorkOrders(db, s).filter((w) => !w.assignedTechnicianId && ['Draft', 'Triaged'].includes(w.status));
export function closedInPeriod(db: DB, s: Scope) {
  const { start, end } = periodRange(s);
  return scopedWorkOrders(db, s).filter((w) => w.status === 'Closed' && w.closedAt && ms(w.closedAt) >= start && ms(w.closedAt) <= end);
}
export const partsBlocked = (db: DB, s: Scope) => openWorkOrders(db, s).filter((w) => w.status === 'On Hold' && w.holdReason === 'Parts Unavailable');
export const onHold = (db: DB, s: Scope) => openWorkOrders(db, s).filter((w) => w.status === 'On Hold');
export const awaitingReview = (db: DB, s: Scope) => openWorkOrders(db, s).filter((w) => w.status === 'Awaiting Review');
export const awaitingRelease = (db: DB, s: Scope) => scopedAssets(db, s).filter((a) => a.availability === 'Awaiting Authorized Release');
export const holdSince = (w: WorkOrder) => [...w.history].reverse().find((h) => h.to === 'On Hold')?.at ?? w.createdAt;

/** Mean repair turnaround: repair start → technician completion, closed corrective jobs completed in the period. */
export function repairTurnaround(db: DB, s: Scope) {
  const { start, end } = periodRange(s);
  const rows = scopedWorkOrders(db, s).filter((w) => w.type === 'Corrective' && w.status === 'Closed' && w.repairStartedAt && w.technicianCompletedAt
    && ms(w.technicianCompletedAt) >= start && ms(w.technicianCompletedAt) <= end);
  const hours = rows.map((w) => (ms(w.technicianCompletedAt!) - ms(w.repairStartedAt!)) / HOUR);
  return { n: rows.length, meanHours: rows.length ? hours.reduce((a, b) => a + b, 0) / rows.length : null, rows };
}

// ---------- service commitments (demo example SLA values) ----------
export type CommitmentState = 'Overdue' | 'At risk' | 'Due soon' | 'On track';
export function commitments(db: DB, s: Scope, at = nowMs()) {
  return openWorkOrders(db, s)
    .filter((w) => w.slaDueAt && ms(w.slaDueAt) - at <= 48 * HOUR)
    .map((w) => {
      const left = (ms(w.slaDueAt!) - at) / HOUR;
      const started = ['In Progress', 'Completed by Technician', 'Awaiting Review'].includes(w.status);
      const state: CommitmentState = left < 0 ? 'Overdue' : left < 24 && !started ? 'At risk' : left < 24 ? 'Due soon' : 'On track';
      return { wo: w, hoursLeft: left, state, started, owner: ownerFor(db, w.siteId) };
    })
    .sort((a, b) => a.hoursLeft - b.hoursLeft);
}
export function ownerFor(db: DB, siteId: ID) {
  return db.users.find((u) => u.role === 'supervisor' && u.siteScope !== 'all' && u.siteScope.includes(siteId)) ?? db.users.find((u) => u.role === 'maint_manager')!;
}

// ---------- technician capacity ----------
export interface Workload {
  tech: Technician;
  booked: WorkOrder[]; // Assigned + In Progress (today)
  held: WorkOrder[]; // On Hold / Correction Required (not booked today)
  bookedMinutes: number;
  capacityMinutes: number;
  state: 'Occupied' | 'Available' | 'Off shift';
  flag?: 'Over capacity' | 'Certification expired' | 'Certification expiring';
}
export function workload(db: DB, s: Pick<Scope, 'siteIds'>): Workload[] {
  return db.technicians
    .filter((t) => s.siteIds.includes(t.siteId))
    .map((t) => {
      const mine = db.workOrders.filter((w) => w.assignedTechnicianId === t.id && ACTIVE_WORK.includes(w.status));
      const booked = mine.filter((w) => w.status === 'Assigned' || w.status === 'In Progress');
      const held = mine.filter((w) => !booked.includes(w));
      const bookedMinutes = Math.round(booked.reduce((n, w) => n + Math.max(0, w.estimatedHours - w.loggedHours), 0) * 60);
      const capacityMinutes = t.shift === 'On shift' ? t.shiftHoursToday * 60 : 0;
      const state: Workload['state'] = t.shift !== 'On shift' ? 'Off shift' : booked.length ? 'Occupied' : 'Available';
      const cert = t.certifications.find((c) => c.status !== 'Valid');
      const flag: Workload['flag'] = capacityMinutes && bookedMinutes > capacityMinutes ? 'Over capacity' : cert?.status === 'Expired' ? 'Certification expired' : cert ? 'Certification expiring' : undefined;
      return { tech: t, booked, held, bookedMinutes, capacityMinutes, state, flag };
    })
    .sort((a, b) => b.bookedMinutes - a.bookedMinutes);
}
export function rosterCounts(db: DB, s: Pick<Scope, 'siteIds'>) {
  const w = workload(db, s);
  return { onShift: w.filter((x) => x.state !== 'Off shift').length, occupied: w.filter((x) => x.state === 'Occupied').length, available: w.filter((x) => x.state === 'Available').length, offShift: w.filter((x) => x.state === 'Off shift').length, total: w.length,
    bookedMinutes: w.reduce((n, x) => n + x.bookedMinutes, 0), capacityMinutes: w.reduce((n, x) => n + x.capacityMinutes, 0) };
}

/** Qualified candidates for a job (Planning Agent input). Exclusions are explicit, never silent. */
export function candidatesFor(db: DB, wo: WorkOrder) {
  const asset = db.assets.find((a) => a.id === wo.assetId)!;
  const need = Math.round(Math.max(0, wo.estimatedHours - wo.loggedHours) * 60);
  return workload(db, { siteIds: db.sites.map((x) => x.id) }).map((w) => {
    const reasons: string[] = [];
    const warnings: string[] = [];
    if (w.tech.siteId !== wo.siteId) reasons.push(`Different site (${db.sites.find((x) => x.id === w.tech.siteId)?.name})`);
    if (!w.tech.skills.includes(asset.typeId)) reasons.push(`Lacks ${asset.typeId} skill`);
    if (w.tech.shift !== 'On shift') reasons.push(w.tech.shift);
    if (w.tech.certifications.some((c) => c.status === 'Expired')) reasons.push('Certification expired');
    const remaining = w.capacityMinutes - w.bookedMinutes;
    if (!reasons.length && remaining < need) warnings.push(`Over capacity: ${w.bookedMinutes + need} of ${w.capacityMinutes} min`);
    if (w.tech.certifications.some((c) => c.status === 'Expiring')) warnings.push('Certification expiring soon');
    return { ...w, eligible: reasons.length === 0, reasons, warnings, needMinutes: need, remainingMinutes: remaining };
  }).sort((a, b) => Number(b.eligible) - Number(a.eligible) || a.warnings.length - b.warnings.length || b.remainingMinutes - a.remainingMinutes);
}

// ---------- downtime (merged per asset, no double counting) ----------
export function mergeIntervals(iv: [number, number][]): [number, number][] {
  const sorted = [...iv].sort((a, b) => a[0] - b[0]);
  const out: [number, number][] = [];
  for (const [s, e] of sorted) {
    const last = out[out.length - 1];
    if (last && s <= last[1]) last[1] = Math.max(last[1], e);
    else out.push([s, e]);
  }
  return out;
}
const overlap = (iv: [number, number][], a: number, b: number) => iv.reduce((n, [x, y]) => n + Math.max(0, Math.min(y, b) - Math.max(x, a)), 0);

export function downtime(db: DB, s: Scope, at = nowMs()) {
  const { start, end, bucketMs } = periodRange(s, at);
  const m = assetMap(db);
  const records = db.downtime.filter((d) => {
    const a = m.get(d.assetId);
    if (!a || !assetInScope(a, s)) return false;
    const ds = ms(d.start), de = d.end ? ms(d.end) : at;
    return de > start && ds < end;
  });
  const per = new Map<ID, { all: [number, number][]; unplanned: [number, number][] }>();
  for (const d of records) {
    const ds = Math.max(ms(d.start), start), de = Math.min(d.end ? ms(d.end) : at, end);
    if (de <= ds) continue;
    const e = per.get(d.assetId) ?? { all: [], unplanned: [] };
    e.all.push([ds, de]);
    if (!d.planned) e.unplanned.push([ds, de]);
    per.set(d.assetId, e);
  }
  const perAsset = [...per.entries()].map(([assetId, v]) => {
    const merged = mergeIntervals(v.all);
    const un = mergeIntervals(v.unplanned);
    const hours = merged.reduce((n, [a, b]) => n + (b - a), 0) / HOUR;
    const unplanned = un.reduce((n, [a, b]) => n + (b - a), 0) / HOUR;
    return { assetId, hours, unplanned, planned: hours - unplanned, merged, un };
  }).sort((a, b) => b.hours - a.hours);
  const totalHours = perAsset.reduce((n, x) => n + x.hours, 0);
  const unplannedHours = perAsset.reduce((n, x) => n + x.unplanned, 0);
  const rawHours = records.reduce((n, d) => n + Math.max(0, Math.min(d.end ? ms(d.end) : at, end) - Math.max(ms(d.start), start)) / HOUR, 0);
  const buckets: { start: number; hours: number; unplanned: number; planned: number }[] = [];
  for (let b = start; b < end; b += bucketMs) {
    const be = Math.min(b + bucketMs, end);
    let h = 0, u = 0;
    for (const pa of perAsset) { h += overlap(pa.merged, b, be) / HOUR; u += overlap(pa.un, b, be) / HOUR; }
    buckets.push({ start: b, hours: h, unplanned: u, planned: h - u });
  }
  return { totalHours, unplannedHours, plannedHours: totalHours - unplannedHours, rawHours, perAsset, records, buckets, start, end, bucketMs };
}
/** Current downtime: assets down now and elapsed open-interval hours at the as-of time. */
export function currentDowntime(db: DB, s: Scope, at = nowMs()) {
  const m = assetMap(db);
  const open = db.downtime.filter((d) => !d.end && (() => { const a = m.get(d.assetId); return !!a && assetInScope(a, s); })());
  const byAsset = new Map<ID, number>();
  for (const d of open) byAsset.set(d.assetId, Math.min(byAsset.get(d.assetId) ?? Infinity, ms(d.start)));
  const rows = [...byAsset.entries()].map(([assetId, st]) => ({ assetId, hours: (at - st) / HOUR })).sort((a, b) => b.hours - a.hours);
  return { assets: rows.length, hours: rows.reduce((n, r) => n + r.hours, 0), rows };
}

// ---------- repeat incidents (transparent rule, KB-MNT-010) ----------
export function repeatFaults(db: DB, s: Scope, at = nowMs()) {
  const since = at - 60 * DAY;
  const out: { asset: Asset; incidents: Fault[]; level: 'Repeat fault' | 'Watch' }[] = [];
  for (const a of scopedAssets(db, s)) {
    const inc = db.faults.filter((f) => f.assetId === a.id && !['Duplicate', 'Cancelled'].includes(f.status) && ms(f.reportedAt) >= since).sort((x, y) => ms(x.reportedAt) - ms(y.reportedAt));
    if (inc.length >= 3) out.push({ asset: a, incidents: inc, level: 'Repeat fault' });
    else if (inc.length === 2) out.push({ asset: a, incidents: inc, level: 'Watch' });
  }
  return out.sort((a, b) => b.incidents.length - a.incidents.length);
}

export function staleTelemetry(db: DB, s: Scope, at = nowMs()) {
  return scopedAssets(db, s).filter((a) => isTelemetryStale(db, a, at));
}

export function fleetStatus(db: DB, at = nowMs()) {
  const c = db.integrations.find((i) => i.id === 'INT-FLEET')!;
  const runs = db.automationRuns.filter((r) => ['AR-02', 'AR-03'].includes(r.ruleId));
  return {
    connection: c,
    freshnessHours: c.lastSyncAt ? (at - ms(c.lastSyncAt)) / HOUR : null,
    recorded: runs.filter((r) => r.outcome === 'Executed').length,
    duplicates: runs.filter((r) => r.outcome === 'Skipped (duplicate)').length,
    failed: runs.filter((r) => r.outcome === 'Failed').length,
    pending: c.health === 'Down' ? 3 : 0,
    runs: [...runs].sort((a, b) => b.at.localeCompare(a.at)),
  };
}
