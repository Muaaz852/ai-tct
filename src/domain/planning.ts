/**
 * M06 planning engine: deterministic and pure. Hard constraints are checked here and
 * never by an AI score. Intervals are half-open [start, end): adjacent slots are allowed
 * (no buffer is configured in the demo). Breaks pause planned effort; a slot that spans a
 * break simply ends later. Planned slots are never labor (M05 owns actual time).
 */
import { DAY, HOUR, MIN, ms, nowMs, riyadhDayStart } from './clock';
import { siteScope } from './rbac';
import type { DB, ID, JobRequirement, PlanChange, PlanSlot, Technician, User, WorkOrder } from './types';
import { isOverdue, partsOf, woVisible } from './workorders';

type Iv = [number, number];
export const STEP_MIN = 30;
/** Job states whose published slot occupies a technician. */
export const SLOT_ACTIVE: WorkOrder['status'][] = ['Assigned', 'In Progress', 'Correction Required'];
export const FROZEN: WorkOrder['status'][] = ['In Progress', 'Correction Required'];

// ---------- interval maths ----------
export function union(iv: Iv[]): Iv[] {
  const s = iv.filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0]);
  const out: Iv[] = [];
  for (const [a, b] of s) { const l = out.at(-1); if (l && a <= l[1]) l[1] = Math.max(l[1], b); else out.push([a, b]); }
  return out;
}
export const total = (iv: Iv[]) => union(iv).reduce((n, [a, b]) => n + (b - a), 0);
export function intersect(a: Iv[], b: Iv[]): Iv[] {
  const out: Iv[] = [];
  for (const [x1, x2] of union(a)) for (const [y1, y2] of union(b)) { const s = Math.max(x1, y1), e = Math.min(x2, y2); if (e > s) out.push([s, e]); }
  return out;
}
export function subtract(a: Iv[], b: Iv[]): Iv[] {
  let cur = union(a);
  for (const [c, d] of union(b)) cur = cur.flatMap(([s, e]) => (d <= s || c >= e ? [[s, e] as Iv] : [...(c > s ? [[s, c] as Iv] : []), ...(d < e ? [[d, e] as Iv] : [])]));
  return cur;
}
export const overlaps = (a: Iv, b: Iv) => a[0] < b[1] && b[0] < a[1];
const iv = (x: { start: string; end: string }): Iv => [ms(x.start), ms(x.end)];

/** Pure capacity sum (AC15): roster minus breaks/absence (unioned), booked = union of bookings inside net time. */
export function netCapacity(roster: Iv[], unavailable: Iv[], booked: Iv[], draft: Iv[] = []) {
  const net = subtract(roster, unavailable);
  const netMin = total(net) / MIN;
  const bookedMin = total(intersect(net, booked)) / MIN;
  const draftMin = total(intersect(subtract(net, booked), draft)) / MIN;
  const overlapMin = (booked.reduce((n, [a, b]) => n + (b - a), 0) - total(booked)) / MIN;
  return {
    rosterMin: total(roster) / MIN, unavailableMin: total(intersect(roster, unavailable)) / MIN, netMin, bookedMin, draftMin,
    remainingMin: Math.max(0, netMin - bookedMin), loadPct: netMin ? (bookedMin / netMin) * 100 : null, draftLoadPct: netMin ? ((bookedMin + draftMin) / netMin) * 100 : null, overlapMin,
  };
}

// ---------- roster and slots ----------
export const techOf = (db: DB, id?: ID) => db.technicians.find((t) => t.id === id);
export const rostersOf = (db: DB, techId: ID, w: Iv) => db.rosters.filter((r) => r.technicianId === techId && r.state === 'Working' && overlaps(iv(r), w));
export function unavailableOf(db: DB, techId: ID, w: Iv): Iv[] {
  const breaks = rostersOf(db, techId, w).flatMap((r) => r.breaks.map(iv));
  const ex = db.rosterExceptions.filter((e) => e.technicianId === techId && e.status === 'Approved').map(iv);
  return union([...breaks, ...ex]).filter((x) => overlaps(x, w));
}
export const netRoster = (db: DB, techId: ID, w: Iv) => intersect(subtract(rostersOf(db, techId, w).map(iv), unavailableOf(db, techId, w)), [w]);

export const liveSlots = (db: DB) => db.planSlots.filter((s) => s.status === 'Published' && SLOT_ACTIVE.includes(db.workOrders.find((w) => w.id === s.workOrderId)?.status as WorkOrder['status']));
export const slotOf = (db: DB, woId: ID) => db.planSlots.find((s) => s.workOrderId === woId && s.status === 'Published');
export const slotsOf = (db: DB, techId: ID, extra: Pick<PlanSlot, 'technicianIds' | 'start' | 'end' | 'workOrderId'>[] = []) => [...liveSlots(db), ...extra].filter((s) => s.technicianIds.includes(techId));

/** Remaining planned effort for a job (estimate minus logged), at least one step. */
export const effortMin = (w: WorkOrder) => Math.max(STEP_MIN, Math.round(Math.max(0, w.estimatedHours - w.loggedHours) * 60 / STEP_MIN) * STEP_MIN);

/** End of a slot that starts at `start` and needs `minutes` of net rostered time; undefined if the shift ends first. */
export function slotEnd(db: DB, techId: ID, start: number, minutes: number): number | undefined {
  let need = minutes * MIN;
  for (const [a, b] of netRoster(db, techId, [start, start + 2 * DAY])) {
    if (b <= start) continue;
    const s = Math.max(a, start);
    if (s > start && need === minutes * MIN) return undefined; // must start inside net rostered time
    if (b - s >= need) return s + need;
    need -= b - s;
    // effort continues only across a break inside the same roster entry
    const entry = rostersOf(db, techId, [b, b + 1]).find((r) => ms(r.end) > b);
    if (!entry) return undefined;
  }
  return undefined;
}

/** First moment at or after t inside the technician's net rostered time (skips breaks). */
export function nextNet(db: DB, techId: ID, t: number): number | undefined {
  return netRoster(db, techId, [t, t + 2 * DAY]).map(([a]) => Math.max(a, t)).find((x) => x >= t);
}

export function capacityOf(db: DB, techId: ID, w: Iv, draft: Iv[] = []) {
  const roster = rostersOf(db, techId, w).map((r) => intersect([iv(r)], [w])).flat();
  const booked = slotsOf(db, techId).map(iv);
  return { ...netCapacity(roster, unavailableOf(db, techId, w), intersect(booked, [w]), draft), bookedCount: slotsOf(db, techId).filter((s) => overlaps(iv(s), w)).length };
}

export const today = (at = nowMs()): Iv => { const d = riyadhDayStart(at); return [d, d + DAY]; };
export type PresenceState = 'Booked now' | 'Available now' | 'Off shift' | 'On break';
/** Now-snapshot that reconciles with M01 (booked = has an Assigned or In Progress job). */
export function presence(db: DB, t: Technician, at = nowMs()): PresenceState {
  if (t.shift !== 'On shift') return 'Off shift';
  if (db.workOrders.some((w) => w.assignedTechnicianId === t.id && (w.status === 'Assigned' || w.status === 'In Progress'))) return 'Booked now';
  if (unavailableOf(db, t.id, [at, at + 1]).length) return 'On break';
  return 'Available now';
}

// ---------- requirements and eligibility ----------
export interface Req { headcount: number; skill: Technician['skills'][number]; resourceType?: 'Workshop bay'; accessKnown: boolean; minutes: number; note?: string; source: string }
export function reqFor(db: DB, w: WorkOrder): Req {
  const o: JobRequirement | undefined = db.jobReqs.find((r) => r.workOrderId === w.id);
  const a = db.assets.find((x) => x.id === w.assetId)!;
  return { headcount: o?.headcount ?? 1, skill: a.typeId, resourceType: o?.resourceType, accessKnown: o?.accessKnown ?? true, minutes: effortMin(w), note: o?.note, source: o?.source ?? 'Derived from asset category and job estimate (demo)' };
}

export interface Check { label: string; ok: boolean; detail?: string; hard?: boolean }
type Booking = Pick<PlanSlot, 'technicianIds' | 'start' | 'end' | 'workOrderId' | 'resourceId'>;

/** Hard constraints for one technician on one interval. Every failure is a reason, never a score. */
export function techChecks(db: DB, w: WorkOrder, techId: ID, s: number, e: number, provisional: Booking[] = []): Check[] {
  const t = techOf(db, techId);
  if (!t) return [{ label: 'Technician exists', ok: false, detail: techId }];
  const r = reqFor(db, w);
  const q = db.quals.find((x) => x.technicianId === t.id && x.capability === r.skill);
  const certBad = t.certifications.find((c) => ms(c.expiresAt) < e);
  const inRoster = rostersOf(db, t.id, [s, e]).some((x) => ms(x.start) <= s && ms(x.end) >= e);
  const absent = db.rosterExceptions.find((x) => x.technicianId === t.id && x.status === 'Approved' && overlaps(iv(x), [s, e]));
  const clash = slotsOf(db, t.id, provisional).find((x) => x.workOrderId !== w.id && overlaps(iv(x), [s, e]));
  return [
    { label: 'Same site as the job', ok: t.siteId === w.siteId, detail: t.siteId === w.siteId ? undefined : `${t.name} covers ${db.sites.find((x) => x.id === t.siteId)?.name} only` },
    { label: `Verified ${r.skill} qualification valid through the slot`, ok: !!q && q.status === 'Verified' && ms(q.effectiveFrom) <= s && (!q.expiresAt || ms(q.expiresAt) >= e),
      detail: !q ? `No ${r.skill} qualification on record` : q.status !== 'Verified' ? `${q.label} is unverified; needs verification before planning` : q.expiresAt && ms(q.expiresAt) < e ? `${q.label} expires ${new Date(q.expiresAt).toISOString()} (during or before the slot)` : q.label },
    { label: 'Mandatory safety certifications valid through the slot', ok: !certBad, detail: certBad ? `${certBad.name} ${ms(certBad.expiresAt) < nowMs() ? 'expired' : 'expires before slot end'}` : undefined },
    { label: 'Rostered for the whole slot', ok: inRoster, detail: inRoster ? undefined : 'Outside the confirmed roster (no implicit overtime)' },
    { label: 'No approved absence in the slot', ok: !absent, detail: absent ? `${absent.kind}: ${absent.reason}` : undefined },
    { label: 'No overlapping booking for this technician', ok: !clash, detail: clash ? `${clash.workOrderId} booked ${new Date(clash.start).toISOString()}–${new Date(clash.end).toISOString()}` : undefined },
  ];
}

/** Job-level hard checks plus soft warnings for a proposed slot. */
export function jobChecks(db: DB, w: WorkOrder, techIds: ID[], s: number, e: number, resourceId?: ID, provisional: Booking[] = []): { checks: Check[]; warnings: string[] } {
  const r = reqFor(db, w);
  const checks: Check[] = [];
  const warnings: string[] = [];
  checks.push({ label: 'Job is in a plannable state', ok: ['Triaged', 'Assigned'].includes(w.status), detail: FROZEN.includes(w.status) ? `${w.status}: active work is frozen and cannot be moved here` : w.status === 'Draft' ? 'Draft: triage in M05 first' : w.status });
  checks.push({ label: `Required headcount ${r.headcount}`, ok: techIds.length === r.headcount, detail: techIds.length < r.headcount ? `${techIds.length} of ${r.headcount} selected; not fully staffed` : `${techIds.length} selected` });
  checks.push({ label: 'Positive duration inside the planning window', ok: e > s && s >= nowMs() - MIN, detail: s < nowMs() - MIN ? 'Slot starts in the past' : undefined });
  checks.push({ label: 'Site access confirmed', ok: r.accessKnown, detail: r.accessKnown ? undefined : `Access window unknown${r.note ? `: ${r.note}` : ''}. Review required; not dispatch-ready.` });
  const short = partsOf(db, w.id).filter((p) => ['Requested', 'Short', 'Purchase requested'].includes(p.status));
  checks.push({ label: 'Parts ready or not required', ok: short.length === 0, detail: short.length ? `${short.map((p) => `${p.id} ${p.status}`).join(', ')}. Conditional only; stores confirm in M09.` : 'No open shortage on record (stock not otherwise verified)' });
  if (r.resourceType) {
    const res = db.planResources.find((x) => x.id === resourceId);
    const type = db.assets.find((a) => a.id === w.assetId)!.typeId;
    if (!res) checks.push({ label: `${r.resourceType} selected`, ok: false, detail: 'This job needs a workshop bay' });
    else {
      const used = [...liveSlots(db), ...provisional].filter((x) => x.resourceId === res.id && x.workOrderId !== w.id && overlaps(iv(x), [s, e])).length + res.holds.filter((h) => overlaps(iv(h), [s, e])).length;
      checks.push({ label: `${res.name} compatible and at the job site`, ok: res.siteId === w.siteId && res.compatibleTypes.includes(type), detail: res.siteId !== w.siteId ? 'Different site' : res.compatibleTypes.includes(type) ? undefined : `${res.name} not configured for ${type}` });
      checks.push({ label: `${res.name} has free capacity`, ok: used < res.capacity, detail: `${used} of ${res.capacity} in use in this interval` });
    }
  }
  const asset = db.assets.find((a) => a.id === w.assetId)!;
  if (asset.availability === 'In Use') warnings.push(`${asset.id} is In Use; confirm hand-back before the slot.`);
  if (e > ms(w.dueAt)) warnings.push(`Slot ends after the due target (${new Date(w.dueAt).toISOString()}). The target stays unchanged; this needs supervisor review.`);
  if (isOverdue(w)) warnings.push(`${w.id} is already overdue.`);
  return { checks, warnings };
}

export function evaluateSlot(db: DB, w: WorkOrder, techIds: ID[], s: number, e: number, resourceId?: ID, provisional: Booking[] = []) {
  const j = jobChecks(db, w, techIds, s, e, resourceId, provisional);
  const per = techIds.map((id) => ({ id, checks: techChecks(db, w, id, s, e, provisional) }));
  const checks = [...j.checks, ...per.flatMap((p) => p.checks.map((c) => ({ ...c, label: `${techOf(db, p.id)?.name ?? p.id}: ${c.label}` })))];
  return { checks, warnings: j.warnings, ok: checks.every((c) => c.ok) };
}

/** Candidate list for a job at a given start: hard eligibility first, then a transparent soft rank. */
export function candidates(db: DB, w: WorkOrder, start: number, provisional: Booking[] = []) {
  const r = reqFor(db, w);
  const day = today(start);
  return db.technicians.map((t) => {
    const end = slotEnd(db, t.id, start, r.minutes);
    const checks = techChecks(db, w, t.id, start, end ?? start + r.minutes * MIN, provisional);
    if (end == null) checks.push({ label: 'Effort fits in the remaining shift', ok: false, detail: 'Shift ends before the estimated effort is complete' });
    const cap = capacityOf(db, t.id, day);
    return { tech: t, end, checks, eligible: checks.every((c) => c.ok), reasons: checks.filter((c) => !c.ok).map((c) => c.detail ?? c.label), bookedMin: cap.bookedMin, remainingMin: cap.remainingMin };
  }).sort((a, b) => Number(b.eligible) - Number(a.eligible) || a.bookedMin - b.bookedMin || a.tech.id.localeCompare(b.tech.id));
}

/** Earliest feasible slot for a job in [from, to): stepping by STEP_MIN, choosing the least-booked eligible crew. */
export function findSlot(db: DB, w: WorkOrder, from: number, to: number, provisional: Booking[] = []) {
  const r = reqFor(db, w);
  const bays = r.resourceType ? db.planResources.filter((x) => x.siteId === w.siteId) : [undefined];
  let best: { techIds: ID[]; start: number; end: number; resourceId?: ID } | undefined;
  let blocker = 'No eligible technician is rostered and free in the horizon';
  const first = Math.ceil(Math.max(from, nowMs()) / (STEP_MIN * MIN)) * STEP_MIN * MIN;
  for (let s = first; s < to && !best; s += STEP_MIN * MIN) {
    const c = candidates(db, w, s, provisional).filter((x) => x.eligible && x.end != null);
    if (!c.length) continue;
    if (c.length < r.headcount) { blocker = `Only ${c.length} of ${r.headcount} required technicians eligible at the best time`; continue; }
    const crew = c.slice(0, r.headcount);
    const end = Math.max(...crew.map((x) => x.end!));
    for (const b of bays) {
      const ev = evaluateSlot(db, w, crew.map((x) => x.tech.id), s, end, b?.id, provisional);
      if (ev.ok) { best = { techIds: crew.map((x) => x.tech.id), start: s, end, resourceId: b?.id }; break; }
      blocker = ev.checks.find((x) => !x.ok)?.detail ?? blocker;
    }
  }
  return { slot: best, blocker };
}

// ---------- demand classification ----------
export type DemandClass = 'Ready to plan' | 'Needs triage' | 'Planned' | 'Frozen (in progress)' | 'Blocked' | 'Review required';
export interface DemandRow { w: WorkOrder; cls: DemandClass; reason: string; slot?: PlanSlot; req: Req }
export function demand(db: DB, user: User, siteIds?: ID[]): DemandRow[] {
  const sites = siteIds ?? siteScope(user, db);
  return db.workOrders.filter((w) => woVisible(db, user, w) && sites.includes(w.siteId) && ['Draft', 'Triaged', 'Assigned', 'In Progress', 'On Hold', 'Correction Required'].includes(w.status)).map((w) => {
    const req = reqFor(db, w);
    const slot = slotOf(db, w.id);
    const short = partsOf(db, w.id).some((p) => ['Requested', 'Short', 'Purchase requested'].includes(p.status));
    const cls: DemandClass = FROZEN.includes(w.status) ? 'Frozen (in progress)' : w.status === 'On Hold' ? 'Blocked' : w.status === 'Draft' ? 'Needs triage' : w.status === 'Assigned' && slot ? 'Planned' : short ? 'Blocked' : !req.accessKnown ? 'Review required' : 'Ready to plan';
    const reason = cls === 'Blocked' ? (w.holdReason ? `On hold: ${w.holdReason}` : 'Parts shortage') : cls === 'Needs triage' ? 'Template and priority not confirmed (M05)' : cls === 'Review required' ? 'Access window unknown' : cls === 'Frozen (in progress)' ? 'Active work; not moved by planning' : cls === 'Planned' ? 'Published slot' : 'Triaged and unassigned';
    return { w, cls, reason, slot, req };
  }).sort((a, b) => a.w.priority.localeCompare(b.w.priority) || ms(a.w.dueAt) - ms(b.w.dueAt) || a.w.id.localeCompare(b.w.id));
}

// ---------- conflicts ----------
export interface Conflict { key: string; type: string; severity: 'Hard' | 'Warning'; detail: string; workOrderIds: ID[]; technicianIds: ID[]; slotIds: ID[] }
export function conflicts(db: DB, user: User, siteIds?: ID[]): Conflict[] {
  const sites = siteIds ?? siteScope(user, db);
  const out: Conflict[] = [];
  const slots = liveSlots(db).filter((s) => sites.includes(db.workOrders.find((w) => w.id === s.workOrderId)!.siteId));
  for (let i = 0; i < slots.length; i++) for (let j = i + 1; j < slots.length; j++) {
    const a = slots[i], b = slots[j];
    const shared = a.technicianIds.filter((t) => b.technicianIds.includes(t));
    if (shared.length && overlaps(iv(a), iv(b))) out.push({ key: `overlap:${a.id}:${b.id}`, type: 'Overlapping assignment', severity: 'Hard', detail: `${shared.map((t) => techOf(db, t)?.name).join(', ')} booked on ${a.workOrderId} and ${b.workOrderId} at the same time`, workOrderIds: [a.workOrderId, b.workOrderId], technicianIds: shared, slotIds: [a.id, b.id] });
    if (a.resourceId && a.resourceId === b.resourceId && overlaps(iv(a), iv(b))) { const r = db.planResources.find((x) => x.id === a.resourceId)!; if (r.capacity < 2) out.push({ key: `bay:${a.id}:${b.id}`, type: 'Resource over capacity', severity: 'Hard', detail: `${r.name} double-booked`, workOrderIds: [a.workOrderId, b.workOrderId], technicianIds: [], slotIds: [a.id, b.id] }); }
  }
  for (const s of slots) {
    const w = db.workOrders.find((x) => x.id === s.workOrderId)!;
    for (const t of s.technicianIds) {
      const tech = techOf(db, t)!;
      const inRoster = rostersOf(db, t, iv(s)).some((r) => ms(r.start) <= ms(s.start) && ms(r.end) >= ms(s.end));
      if (!inRoster) out.push({ key: `roster:${s.id}:${t}`, type: 'Outside roster', severity: 'Hard', detail: `${w.id} slot runs outside ${tech.name}'s confirmed shift`, workOrderIds: [w.id], technicianIds: [t], slotIds: [s.id] });
      const ex = db.rosterExceptions.find((x) => x.technicianId === t && x.status === 'Approved' && overlaps(iv(x), iv(s)));
      if (ex) out.push({ key: `absence:${s.id}:${ex.id}`, type: 'Absence affects slot', severity: 'Hard', detail: `${tech.name} ${ex.kind.toLowerCase()} (${ex.id}) overlaps ${w.id}`, workOrderIds: [w.id], technicianIds: [t], slotIds: [s.id] });
      const r = reqFor(db, w);
      const q = db.quals.find((x) => x.technicianId === t && x.capability === r.skill);
      if (!q || q.status !== 'Verified' || (q.expiresAt && ms(q.expiresAt) < ms(s.end))) out.push({ key: `qual:${s.id}:${t}`, type: 'Qualification issue', severity: 'Hard', detail: `${tech.name}: ${!q ? 'no' : q.status !== 'Verified' ? 'unverified' : 'expiring'} ${r.skill} qualification for ${w.id}`, workOrderIds: [w.id], technicianIds: [t], slotIds: [s.id] });
    }
    if (ms(s.end) > ms(w.dueAt)) out.push({ key: `due:${s.id}`, type: 'Slot after due target', severity: 'Warning', detail: `${w.id} is planned to finish after its due target; the target is unchanged`, workOrderIds: [w.id], technicianIds: s.technicianIds, slotIds: [s.id] });
    if (s.technicianIds.length < reqFor(db, w).headcount) out.push({ key: `crew:${s.id}`, type: 'Insufficient staffing', severity: 'Hard', detail: `${w.id} needs ${reqFor(db, w).headcount} technicians; ${s.technicianIds.length} planned`, workOrderIds: [w.id], technicianIds: s.technicianIds, slotIds: [s.id] });
  }
  for (const row of demand(db, user, sites)) {
    if (row.cls === 'Ready to plan' && row.w.priority === 'P1') out.push({ key: `urgent:${row.w.id}`, type: 'Urgent job unassigned', severity: 'Warning', detail: `${row.w.id} (${row.w.priority}) has no slot`, workOrderIds: [row.w.id], technicianIds: [], slotIds: [] });
    if (row.cls === 'Ready to plan' && isOverdue(row.w)) out.push({ key: `overdue:${row.w.id}`, type: 'Overdue and unplanned', severity: 'Warning', detail: `${row.w.id} is past due with no slot`, workOrderIds: [row.w.id], technicianIds: [], slotIds: [] });
    if (row.cls === 'Review required') out.push({ key: `access:${row.w.id}`, type: 'Unknown access', severity: 'Warning', detail: `${row.w.id}: ${row.reason}`, workOrderIds: [row.w.id], technicianIds: [], slotIds: [] });
  }
  return out.sort((a, b) => (a.severity === b.severity ? a.key.localeCompare(b.key) : a.severity === 'Hard' ? -1 : 1));
}

// ---------- what-if plan (heuristic, labeled demo) ----------
export function buildPlan(db: DB, user: User, o: { siteIds?: ID[]; from: number; to: number; jobIds?: ID[] }) {
  const rows = demand(db, user, o.siteIds).filter((r) => !o.jobIds || o.jobIds.includes(r.w.id));
  const changes: PlanChange[] = [];
  const skipped: { workOrderId: ID; reason: string }[] = [];
  const provisional: Booking[] = [];
  // P1 first, then overdue, then earliest due, then id (stable).
  const order = rows.filter((r) => r.cls === 'Ready to plan').sort((a, b) => a.w.priority.localeCompare(b.w.priority) || Number(isOverdue(b.w)) - Number(isOverdue(a.w)) || ms(a.w.dueAt) - ms(b.w.dueAt) || a.w.id.localeCompare(b.w.id));
  for (const r of rows.filter((x) => x.cls !== 'Ready to plan' && x.cls !== 'Planned')) skipped.push({ workOrderId: r.w.id, reason: `${r.cls}: ${r.reason}` });
  for (const r of order) {
    const f = findSlot(db, r.w, o.from, o.to, provisional);
    if (!f.slot) { skipped.push({ workOrderId: r.w.id, reason: `No feasible slot: ${f.blocker}` }); continue; }
    const b = { workOrderId: r.w.id, technicianIds: f.slot.techIds, start: new Date(f.slot.start).toISOString(), end: new Date(f.slot.end).toISOString(), resourceId: f.slot.resourceId };
    provisional.push(b);
    changes.push({ ...b, kind: 'assign', dueWarning: f.slot.end > ms(r.w.dueAt) ? 'Ends after due target' : undefined });
  }
  return { changes, skipped, considered: rows.length, provisional };
}

export const horizon = (days = 2, at = nowMs()): Iv => [at, riyadhDayStart(at) + days * DAY];
export const hoursLabel = (m: number) => `${(m / 60).toFixed(1)} h`;
export { HOUR };
