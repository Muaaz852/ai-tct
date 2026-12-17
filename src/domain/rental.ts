/**
 * M12 rental and fleet availability engine. Everything is derived from shared records: M02 asset
 * state and holds, M03 incidents, M04 PM due dates, M05 jobs, M06 published slots, M08 releases,
 * M10 customer/site relationships and db.rentals (one asset, one half-open interval [start, end)).
 * The deterministic evaluator is the authority for allocation; AI only ranks and explains its output.
 */
import { DAY, HOUR, fmtDateTime, ms, nowMs } from './clock';
import { isTelemetryStale, openFaults } from './equipment';
import { isOpen } from './workflow';
import type { Asset, DB, EquipmentTypeId, ID, Rental, RentalDemand, RentalEligibility, User } from './types';
import { inScope, siteScope } from './rbac';

/** Approved-for-demo policy (KB-RNT-001 rev 2). Fictional values, not TCT terms. */
export const RENTAL_POLICY = { turnaroundMin: 60, handoverWindowMin: 120, leadMin: 60, pmBlockHours: 4, ref: 'KB-RNT-001 rev 2 (approved for demo)' };
export const CHECKLIST_REF = 'HRC-01 rev 1 (generic demo checklist, not an OEM procedure)';
export const CHECKLIST_ITEMS = ['Unit ID label matches the assignment', 'Visible body and panels condition', 'Cables, hoses and connectors (visual)', 'Warning labels and lights present'];

const BUF = () => RENTAL_POLICY.turnaroundMin * 60_000;
const HARD_STATES: Asset['availability'][] = ['Breakdown', 'Maintenance', 'Awaiting Authorized Release'];
export const LIVE_RENTAL: Rental['status'][] = ['Booked', 'On hire'];
const overlaps = (a0: number, a1: number, b0: number, b1: number) => a0 < b1 && b0 < a1; // half-open

export function eligibilityOf(db: DB, assetId: ID, at = nowMs()): RentalEligibility | undefined {
  return db.rentalEligibility.find((e) => e.assetId === assetId && ms(e.validFrom) <= at && at < ms(e.validTo));
}
export const rentalPool = (db: DB, siteIds?: ID[]) =>
  db.assets.filter((a) => a.lifecycle === 'Active' && !!eligibilityOf(db, a.id) && (!siteIds || siteIds.includes(a.siteId)));

// ---------- availability blocks (calendar lanes) ----------
export type BlockType = 'Confirmed rental' | 'Active assignment' | 'Overdue return' | 'Return review' | 'Maintenance' | 'Hold' | 'Planned PM' | 'Unknown';
export interface Block { assetId: ID; type: BlockType; start: number; end: number | null; hard: boolean; label: string; ref: { kind: string; id: ID }; customerId?: ID }

export function blocksFor(db: DB, assetId: ID, at = nowMs()): Block[] {
  const a = db.assets.find((x) => x.id === assetId);
  if (!a) return [];
  const out: Block[] = [];
  for (const r of db.rentals.filter((x) => x.assetId === assetId)) {
    if (r.status === 'Booked') out.push({ assetId, type: 'Confirmed rental', start: ms(r.start), end: ms(r.end), hard: true, label: `${r.id} confirmed`, ref: { kind: 'rental', id: r.id }, customerId: r.customerId });
    if (r.status === 'On hire') {
      const overdue = ms(r.end) <= at;
      out.push({ assetId, type: overdue ? 'Overdue return' : 'Active assignment', start: ms(r.handedOverAt ?? r.start), end: overdue ? null : ms(r.end), hard: true, label: overdue ? `${r.id} return overdue since ${fmtDateTime(r.end)}; custody outstanding` : `${r.id} on hire`, ref: { kind: 'rental', id: r.id }, customerId: r.customerId });
    }
    if (r.status === 'Returned') out.push({ assetId, type: 'Return review', start: ms(r.returnedAt ?? r.end), end: null, hard: true, label: `${r.id} returned, awaiting review`, ref: { kind: 'rental', id: r.id } });
  }
  const jobs = db.workOrders.filter((w) => w.assetId === assetId && isOpen(w.status));
  for (const sl of db.planSlots.filter((s) => s.status === 'Published' && jobs.some((w) => w.id === s.workOrderId) && ms(s.end) > at))
    out.push({ assetId, type: 'Maintenance', start: ms(sl.start), end: ms(sl.end), hard: true, label: `${sl.workOrderId} planned work`, ref: { kind: 'workOrder', id: sl.workOrderId } });
  if (HARD_STATES.includes(a.availability)) {
    const job = jobs[0];
    out.push({ assetId, type: a.availability === 'Awaiting Authorized Release' ? 'Hold' : 'Maintenance', start: ms(a.availabilitySince ?? new Date(at).toISOString()), end: null, hard: true, label: `${a.availability} (no confirmed end)`, ref: job ? { kind: 'workOrder', id: job.id } : { kind: 'asset', id: a.id } });
  }
  for (const h of db.holds.filter((x) => x.assetId === assetId && x.state === 'Active'))
    out.push({ assetId, type: 'Hold', start: ms(h.openedAt), end: null, hard: true, label: `${h.id} ${h.reason}`, ref: { kind: 'hold', id: h.id } });
  for (const i of db.pmInstances.filter((x) => x.assetId === assetId && x.status === 'Scheduled')) {
    const due = ms(i.dueAt);
    if (due > at + 60 * DAY) continue;
    const s0 = Math.max(due, at);
    out.push({ assetId, type: 'Planned PM', start: s0, end: s0 + RENTAL_POLICY.pmBlockHours * HOUR, hard: false, label: due < at ? `PM overdue since ${fmtDateTime(i.dueAt)}` : `PM due ${fmtDateTime(i.dueAt)}`, ref: { kind: 'pmInstance', id: i.id } });
  }
  return out.sort((x, y) => x.start - y.start);
}

// ---------- deterministic constraint evaluator ----------
export type GateState = 'Pass' | 'Blocked' | 'Conditional';
export interface Gate { label: string; state: GateState; detail: string; owner?: string; ref?: { kind: string; id: ID } }
export interface CandidateReq { customerId: ID; siteId: ID; typeId: EquipmentTypeId; modelIds?: ID[]; start: string; end: string; excludeRentalIds?: ID[] }
export interface Candidate { assetId: ID; result: 'Eligible' | 'Blocked' | 'Conditional'; gates: Gate[]; score?: number; scoreParts?: { label: string; points: number }[] }

export function evaluateCandidate(db: DB, assetId: ID, q: CandidateReq, at = nowMs()): Candidate {
  const gates: Gate[] = [];
  const g = (label: string, state: GateState, detail: string, owner?: string, ref?: Gate['ref']) => gates.push({ label, state, detail, owner, ref });
  const a = db.assets.find((x) => x.id === assetId);
  const s0 = ms(q.start), s1 = ms(q.end);
  if (!a) return { assetId, result: 'Blocked', gates: [{ label: 'Asset exists', state: 'Blocked', detail: `${assetId} not found` }] };
  g('Active asset identity', a.lifecycle === 'Active' ? 'Pass' : 'Blocked', a.lifecycle);
  const el = eligibilityOf(db, a.id, at);
  if (!el) g('Approved rental rights', 'Blocked', 'Not in the approved rental pool (no eligibility record). Presence at a site is not allocation authority.', 'Fleet coordinator');
  else {
    const custOk = q.customerId === '*' || el.customerIds === 'ANY' || el.customerIds.includes(q.customerId); // '*' = no customer chosen yet (availability search)
    const siteOk = el.siteIds.includes(q.siteId);
    const valid = ms(el.validTo) >= s1;
    g('Approved rental rights', custOk && siteOk && valid ? 'Pass' : 'Blocked', `${el.id} (${el.policyRef})${custOk ? '' : `; not approved for ${q.customerId}`}${siteOk ? '' : `; not approved for ${q.siteId}`}${valid ? '' : `; eligibility ends ${fmtDateTime(el.validTo)}`}`, 'Fleet coordinator', { kind: 'asset', id: a.id });
  }
  const typeOk = a.typeId === q.typeId;
  const modelOk = !q.modelIds?.length || q.modelIds.includes(a.modelId);
  g('Equipment class and model', typeOk && modelOk ? (el?.applicability === 'Unverified' ? 'Conditional' : 'Pass') : 'Blocked',
    !typeOk ? `${a.typeId} does not match ${q.typeId}` : !modelOk ? `${a.modelId} is not an approved model for this demand` : el?.applicability === 'Unverified' ? 'Applicability not verified for this configuration; authorized review needed (category alone is not interchangeability)' : `${a.modelId} verified`, 'Fleet coordinator');
  const jobs = db.workOrders.filter((w) => w.assetId === a.id && isOpen(w.status));
  if (HARD_STATES.includes(a.availability)) g('Technical readiness', 'Blocked', `${a.availability} since ${fmtDateTime(a.availabilitySince ?? '')}; no confirmed end. Cannot be allocated as ready.`, a.availability === 'Awaiting Authorized Release' ? 'Release reviewer (M08)' : 'Maintenance supervisor', jobs[0] ? { kind: 'workOrder', id: jobs[0].id } : undefined);
  else if (a.availability === 'In Use' && !db.rentals.some((r) => r.assetId === a.id && r.status === 'On hire')) g('Technical readiness', 'Conditional', 'In operational use; free at the requested start is not confirmed', 'Site supervisor');
  else g('Technical readiness', 'Pass', a.availability);
  const holds = db.holds.filter((h) => h.assetId === a.id && h.state === 'Active');
  g('No active equipment holds', holds.length ? 'Blocked' : 'Pass', holds.map((h) => `${h.id} ${h.reason}`).join('; ') || 'None', holds[0]?.ownerRole, holds[0] ? { kind: 'hold', id: holds[0].id } : undefined);
  const faults = openFaults(db, a.id);
  g('No unresolved incident', faults.length ? 'Blocked' : 'Pass', faults.map((f) => `${f.id} ${f.symptom}`).join('; ') || 'None', 'Maintenance supervisor', faults[0] ? { kind: 'fault', id: faults[0].id } : undefined);
  const excl = q.excludeRentalIds ?? [];
  const clash = db.rentals.filter((r) => r.assetId === a.id && !excl.includes(r.id) && (
    (r.status === 'Booked' && overlaps(s0 - BUF(), s1 + BUF(), ms(r.start), ms(r.end))) ||
    (r.status === 'On hire' && (ms(r.end) <= at || overlaps(s0 - BUF(), s1 + BUF(), ms(r.start), ms(r.end)))) ||
    r.status === 'Returned'));
  g('No overlapping booking or assignment', clash.length ? 'Blocked' : 'Pass', clash.map((r) => r.status === 'Returned' ? `${r.id} returned, awaiting review` : r.status === 'On hire' && ms(r.end) <= at ? `${r.id} overdue return; custody outstanding` : `${r.id} ${r.status === 'Booked' ? 'confirmed' : 'on hire'} ${fmtDateTime(r.start)}–${fmtDateTime(r.end)}`).join('; ') || `None (including ${RENTAL_POLICY.turnaroundMin} min turnaround)`, 'Fleet coordinator', clash[0] ? { kind: 'rental', id: clash[0].id } : undefined);
  const slots = db.planSlots.filter((s) => s.status === 'Published' && jobs.some((w) => w.id === s.workOrderId) && overlaps(s0, s1, ms(s.start), ms(s.end)));
  const unsched = jobs.filter((w) => !db.planSlots.some((s) => s.status === 'Published' && s.workOrderId === w.id) && !['Awaiting Review'].includes(w.status));
  g('No planned maintenance in the window', slots.length ? 'Blocked' : unsched.length ? 'Conditional' : 'Pass',
    slots.length ? slots.map((s) => `${s.workOrderId} planned ${fmtDateTime(s.start)}–${fmtDateTime(s.end)}`).join('; ') : unsched.length ? unsched.map((w) => `${w.id} ${w.status} (${w.type}) not yet scheduled; it may be planned into this window`).join('; ') : 'None',
    'Planner (M06)', slots[0] ? { kind: 'workOrder', id: slots[0].workOrderId } : unsched[0] ? { kind: 'workOrder', id: unsched[0].id } : undefined);
  const pm = db.pmInstances.filter((i) => i.assetId === a.id && i.status === 'Scheduled').sort((x, y) => ms(x.dueAt) - ms(y.dueAt))[0];
  if (pm && ms(pm.dueAt) < s1) g('PM obligation', 'Conditional', `${ms(pm.dueAt) < at ? 'PM overdue since' : 'PM due'} ${fmtDateTime(pm.dueAt)}, before the rental ends. The due date is not changed; plan it in M06.`, 'Planner (M06)', { kind: 'pmInstance', id: pm.id });
  else g('PM obligation', 'Pass', pm ? `Next PM due ${fmtDateTime(pm.dueAt)}` : 'No PM due');
  g('Location and custody', a.siteId === q.siteId ? 'Pass' : 'Conditional', a.siteId === q.siteId ? `At ${q.siteId}` : `At ${a.siteId}; transfer to ${q.siteId} needed and travel time is not verified`, 'Site supervisor');
  if (isTelemetryStale(db, a, at)) g('Data freshness', 'Conditional', `Meter/telemetry last read ${fmtDateTime(a.meterReadAt ?? '')}; condition and location are not current`, 'Site supervisor');
  const result = gates.some((x) => x.state === 'Blocked') ? 'Blocked' : gates.some((x) => x.state === 'Conditional') ? 'Conditional' : 'Eligible';
  const c: Candidate = { assetId, result, gates };
  if (result === 'Eligible') {
    const headroomDays = pm ? Math.min(30, Math.max(0, (ms(pm.dueAt) - s1) / DAY)) : 30;
    const usedDays = assignedMs(db, a.id, at - 30 * DAY, at) / DAY;
    c.scoreParts = [{ label: 'Site match', points: 40 }, { label: 'Days of PM headroom after return (max 30)', points: Math.round(headroomDays) }, { label: 'Utilization balance (minus days assigned in last 30)', points: -Math.round(usedDays) }];
    c.score = c.scoreParts.reduce((n, p) => n + p.points, 0);
  }
  return c;
}

/** Candidates for a request: approved pool first (ranked), then everything else of the class in scope as excluded. */
/** siteIds: the caller's permitted sites; units elsewhere are never evaluated or described. */
export function candidatesFor(db: DB, q: CandidateReq, siteIds: ID[], at = nowMs()) {
  const sites = new Set(siteIds);
  const all = db.assets.filter((a) => a.lifecycle === 'Active' && a.typeId === q.typeId && sites.has(a.siteId)).map((a) => evaluateCandidate(db, a.id, q, at));
  const rank = (x: Candidate, y: Candidate) => (y.score ?? 0) - (x.score ?? 0) || x.assetId.localeCompare(y.assetId);
  const pooled = (c: Candidate) => !!eligibilityOf(db, c.assetId, at);
  return {
    eligible: all.filter((c) => c.result === 'Eligible').sort(rank),
    conditional: all.filter((c) => c.result === 'Conditional'),
    blocked: all.filter((c) => c.result === 'Blocked' && pooled(c)),
    noRights: all.filter((c) => c.result === 'Blocked' && !pooled(c)),
  };
}

// ---------- demand, rental state and metrics ----------
export function demandProgress(db: DB, d: RentalDemand) {
  const rs = db.rentals.filter((r) => r.demandId === d.id && r.status !== 'Cancelled' && !r.replaces);
  const allocated = rs.length;
  const handedOver = rs.filter((r) => ['On hire', 'Returned', 'Closed'].includes(r.status)).length;
  const closed = rs.filter((r) => r.status === 'Closed').length;
  const remaining = Math.max(0, d.quantity - allocated);
  const state = d.status === 'Rejected' || d.status === 'Cancelled' || d.status === 'Submitted' ? d.status
    : closed >= d.quantity ? 'Fulfilled' : handedOver > 0 ? 'Fulfillment In Progress' : allocated === 0 ? 'Awaiting Allocation' : allocated < d.quantity ? 'Partially Allocated' : 'Allocated';
  return { rentals: rs, allocated, handedOver, remaining, state };
}

export type RentalState = 'Confirmed reservation' | 'Handover due' | 'Active' | 'Return due' | 'Overdue return' | 'Affected by fault' | 'Replacement pending' | 'Returned, awaiting review' | 'Closed' | 'Cancelled';
export function rentalState(db: DB, r: Rental, at = nowMs()): RentalState {
  if (r.status === 'Cancelled') return 'Cancelled';
  if (r.status === 'Closed') return 'Closed';
  if (r.status === 'Returned') return 'Returned, awaiting review';
  if (r.status === 'Booked') return at >= ms(r.start) - RENTAL_POLICY.handoverWindowMin * 60_000 ? 'Handover due' : 'Confirmed reservation';
  if (ms(r.end) <= at) return 'Overdue return';
  if (r.replacedBy && db.rentals.find((x) => x.id === r.replacedBy)?.status !== 'Cancelled') return 'Replacement pending';
  if (affected(db, r.assetId)) return 'Affected by fault';
  return ms(r.end) - at < DAY ? 'Return due' : 'Active';
}
/** An on-hire asset is affected when M02/M03/M08 records show it cannot keep working. */
export function affected(db: DB, assetId: ID) {
  const a = db.assets.find((x) => x.id === assetId);
  return !!a && (HARD_STATES.includes(a.availability) || db.holds.some((h) => h.assetId === assetId && h.state === 'Active')
    || db.workOrders.some((w) => w.assetId === assetId && w.type === 'Corrective' && isOpen(w.status)));
}

export function assignedMs(db: DB, assetId: ID | null, from: number, to: number, at = nowMs()) {
  let n = 0;
  for (const r of db.rentals.filter((x) => (!assetId || x.assetId === assetId) && x.handedOverAt)) {
    const s = ms(r.handedOverAt!), e = r.returnedAt ? ms(r.returnedAt) : r.status === 'On hire' ? at : s;
    n += Math.max(0, Math.min(e, to) - Math.max(s, from));
  }
  return n;
}

export const rentalVisible = (db: DB, user: User, r: Rental) => inScope(user, db, r.siteId ?? db.assets.find((a) => a.id === r.assetId)?.siteId ?? '');
export const demandVisible = (db: DB, user: User, d: RentalDemand) => inScope(user, db, d.siteId);

export function fleetMetrics(db: DB, user: User, at = nowMs()) {
  const sites = siteScope(user, db);
  const active = db.assets.filter((a) => a.lifecycle === 'Active' && sites.includes(a.siteId));
  const ready = active.filter((a) => a.availability === 'Available' || a.availability === 'In Use');
  const pool = rentalPool(db, sites);
  const freeNow = pool.filter((a) => a.availability === 'Available' && evaluateCandidate(db, a.id, { customerId: '*', siteId: a.siteId, typeId: a.typeId, start: new Date(at).toISOString(), end: new Date(at + HOUR).toISOString() }, at)
    .gates.every((x) => x.label === 'Approved rental rights' || x.label === 'PM obligation' || x.label === 'Equipment class and model' || x.state === 'Pass'));
  const rentals = db.rentals.filter((r) => rentalVisible(db, user, r));
  const onHire = rentals.filter((r) => r.status === 'On hire');
  const overdue = onHire.filter((r) => ms(r.end) <= at);
  const dueSoon = onHire.filter((r) => ms(r.end) > at && ms(r.end) - at < DAY);
  const upcoming = rentals.filter((r) => r.status === 'Booked');
  const review = rentals.filter((r) => r.status === 'Returned');
  const demands = db.rentalDemands.filter((d) => demandVisible(db, user, d));
  const pending = demands.filter((d) => d.status === 'Submitted');
  const open = demands.filter((d) => d.status === 'Reviewed' && ms(d.end) > at).map((d) => ({ d, p: demandProgress(db, d) }));
  const unallocated = open.reduce((n, x) => n + x.p.remaining, 0);
  const holdPool = pool.filter((a) => HARD_STATES.includes(a.availability) || db.holds.some((h) => h.assetId === a.id && h.state === 'Active'));
  return { active, ready, readinessPct: active.length ? (ready.length / active.length) * 100 : null, pool, freeNow, onHire, overdue, dueSoon, upcoming, review, pending, open, unallocated, holdPool };
}

/** Reservations and assignments whose interval meets a maintenance, PM, hold or overdue constraint. */
export function fleetConflicts(db: DB, user: User, at = nowMs()) {
  const out: { rentalId: ID; assetId: ID; kind: string; detail: string; owner: string; ref: { kind: string; id: ID } }[] = [];
  for (const r of db.rentals.filter((x) => LIVE_RENTAL.includes(x.status) && rentalVisible(db, user, x))) {
    const s0 = r.status === 'On hire' ? at : ms(r.start), s1 = ms(r.end);
    for (const b of blocksFor(db, r.assetId, at)) {
      if (b.ref.id === r.id) continue;
      if (b.type === 'Confirmed rental' || b.type === 'Active assignment') continue;
      const hit = b.end === null ? b.start < s1 : overlaps(s0, s1, b.start, b.end);
      if (!hit) continue;
      if (r.status === 'On hire' && (b.type === 'Overdue return')) continue;
      out.push({ rentalId: r.id, assetId: r.assetId, kind: b.type, detail: b.label, owner: b.type === 'Planned PM' || b.type === 'Maintenance' ? 'Planner (M06)' : b.type === 'Hold' ? 'Quality / release reviewer' : 'Fleet coordinator', ref: b.ref });
    }
    if (r.status === 'On hire' && affected(db, r.assetId)) {
      const w = db.workOrders.find((x) => x.assetId === r.assetId && x.type === 'Corrective' && isOpen(x.status));
      out.push({ rentalId: r.id, assetId: r.assetId, kind: 'Fault on hired asset', detail: w ? `${w.id} ${w.status}: ${w.title}` : 'Asset restricted (hold or not ready)', owner: 'Fleet coordinator', ref: w ? { kind: 'workOrder', id: w.id } : { kind: 'asset', id: r.assetId } });
    }
    if (r.status === 'Booked') {
      const prior = db.rentals.find((x) => x.assetId === r.assetId && x.id !== r.id && x.status === 'On hire' && ms(x.end) <= at);
      if (prior) out.push({ rentalId: r.id, assetId: r.assetId, kind: 'Overdue return', detail: `${prior.id} not returned; this reservation is at risk`, owner: 'Fleet coordinator', ref: { kind: 'rental', id: prior.id } });
    }
  }
  return out;
}

// ---------- utilization and forecast ----------
export function utilization(db: DB, user: User, days = 30, at = nowMs()) {
  const pool = rentalPool(db, siteScope(user, db));
  const from = at - days * DAY;
  const denom = pool.reduce((n, a) => { const e = eligibilityOf(db, a.id, at)!; return n + Math.max(0, at - Math.max(from, ms(e.validFrom))); }, 0);
  const used = pool.reduce((n, a) => n + assignedMs(db, a.id, from, at, at), 0);
  const durations = db.rentals.filter((r) => r.handedOverAt && r.returnedAt && ms(r.returnedAt) > from && pool.some((a) => a.id === r.assetId)).map((r) => (ms(r.returnedAt!) - ms(r.handedOverAt!)) / HOUR);
  return { days, poolSize: pool.length, denominatorDays: denom / DAY, assignedDays: used / DAY, pct: denom ? (used / denom) * 100 : null, operational: 'Unknown: no verified operating-hours source for rental use', avgAssignmentHours: durations.length ? durations.reduce((n, x) => n + x, 0) / durations.length : null, sample: durations.length };
}

const WEEK = 7 * DAY;
/** Weekly requested unit-days by class; 4-week rolling average validated on an ordered holdout. */
export function fleetForecast(db: DB, user: User, typeId: EquipmentTypeId, at = nowMs()) {
  const sites = siteScope(user, db);
  const ds = db.rentalDemands.filter((d) => d.typeId === typeId && sites.includes(d.siteId) && d.status !== 'Cancelled');
  const weeks = 8;
  const hist = Array.from({ length: weeks }, (_, i) => {
    const w0 = at - (weeks - i) * WEEK, w1 = w0 + WEEK;
    const v = ds.filter((d) => ms(d.createdAt) >= w0 && ms(d.createdAt) < w1).reduce((n, d) => n + d.requested.quantity * Math.max(0.25, (ms(d.requested.end) - ms(d.requested.start)) / DAY), 0);
    return { weekStart: new Date(w0).toISOString(), unitDays: Math.round(v * 100) / 100 };
  });
  const sample = ds.filter((d) => ms(d.createdAt) < at && ms(d.createdAt) >= at - weeks * WEEK).length;
  const known = ds.filter((d) => d.status === 'Reviewed' && ms(d.end) > at && ms(d.start) < at + 14 * DAY).map((d) => ({ id: d.id, quantity: d.quantity, start: d.start, end: d.end, remaining: demandProgress(db, d).remaining }));
  const pool = rentalPool(db, sites).filter((a) => a.typeId === typeId);
  const capacity = Array.from({ length: 7 }, (_, i) => {
    const d0 = at + i * DAY, d1 = d0 + DAY;
    const free = pool.filter((a) => !blocksFor(db, a.id, at).some((b) => b.hard && (b.end === null ? b.start < d1 : overlaps(d0, d1, b.start, b.end)))).length;
    return { day: new Date(d0).toISOString(), freeUnits: free };
  });
  const base = { typeId, method: '4-week rolling average of requested unit-days per week, ordered holdout on the last 4 weeks', horizon: 'next 7 days', history: hist, sample, known, capacity, poolUnits: pool.length,
    assumptions: ['Synthetic demand history only', 'Confirmed bookings are not counted again as new demand', 'Capacity counts units free for a whole day; buckets are not summed across days'] };
  const nonEmpty = hist.filter((h) => h.unitDays > 0).length;
  if (sample < 6 || nonEmpty < 5) return { ...base, available: false as const, reason: `Insufficient history (${sample} requests in ${weeks} weeks). Only known demand is shown.` };
  const avg = (xs: number[]) => xs.reduce((n, x) => n + x, 0) / xs.length;
  const errs = [4, 5, 6, 7].map((i) => Math.abs(avg(hist.slice(i - 4, i).map((h) => h.unitDays)) - hist[i].unitDays));
  const estimate = avg(hist.slice(-4).map((h) => h.unitDays));
  const mae = avg(errs);
  return { ...base, available: true as const, estimateUnitDays: Math.round(estimate * 10) / 10, range: [Math.max(0, Math.round((estimate - mae) * 10) / 10), Math.round((estimate + mae) * 10) / 10] as [number, number], backtestMAE: Math.round(mae * 10) / 10, uncertainty: 'Range is ± the holdout mean absolute error; not a calibrated probability.' };
}

/** What a customer may see: own account, granted sites, confirmed allocations only. */
export function customerRentalView(db: DB, customerId: ID, siteIds: ID[], at = nowMs()) {
  const label = (r: Rental) => { const s = rentalState(db, r, at); return s === 'Overdue return' ? 'Return date passed: please arrange the return' : s === 'Handover due' ? 'Confirmed: handover scheduled' : s === 'Affected by fault' || s === 'Replacement pending' ? 'Service issue: TCT is arranging support' : s === 'Returned, awaiting review' ? 'Returned: condition review in progress' : s === 'Return due' ? 'On hire: return due within 24 hours' : s === 'Active' ? 'On hire' : s; };
  const rentals = db.rentals.filter((r) => r.customerId === customerId && siteIds.includes(r.siteId ?? '') && r.status !== 'Cancelled' && (r.status !== 'Closed' || ms(r.end) > at - 30 * DAY))
    .map((r) => { const a = db.assets.find((x) => x.id === r.assetId)!; return { id: r.id, equipment: r.assetId, type: db.equipmentTypes.find((t) => t.id === a.typeId)?.name, site: db.sites.find((s) => s.id === r.siteId)?.name, start: r.start, end: r.end, status: label(r), demandId: r.demandId }; });
  const demands = db.rentalDemands.filter((d) => d.customerId === customerId && siteIds.includes(d.siteId) && ms(d.end) > at - 30 * DAY)
    .map((d) => { const p = demandProgress(db, d); return { id: d.id, type: db.equipmentTypes.find((t) => t.id === d.typeId)?.name, quantity: d.quantity, start: d.start, end: d.end, status: p.state === 'Submitted' ? 'Received, under review' : p.state, confirmedUnits: p.allocated }; });
  return { rentals, demands };
}
