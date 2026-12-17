/**
 * M10 customer/site scope and the deterministic service-commitment engine.
 * Targets come only from Effective agreement versions with complete rules; a business-time
 * rule without a verified calendar is Not configured, ambiguous applicability is Review
 * required. Original targets are bound at creation and never silently recalculated;
 * only an approved pause adjusts the due time, with the original kept. Outcomes come from
 * qualifying events only (human-recorded response, M08 authorized release).
 * Riyadh has no DST, so site-local time is UTC+3 throughout (demo assumption).
 */
import { HOUR, isoDay, MIN, ms, nowMs, riyadhDayStart } from './clock';
import { can, siteScope } from './rbac';
import type { AgreementVersion, ClockPause, CommitmentInstance, CommitmentKind, CommitmentStatus, Customer, DB, ID, Priority, ServiceCalendar, ServiceRule, User, WorkOrder, WOType } from './types';

const KINDS: CommitmentKind[] = ['Response', 'Restoration', 'Customer update'];
const COMPLETES: Record<CommitmentKind, string[]> = { Response: ['Qualified response'], Restoration: ['Authorized release'], 'Customer update': [] };

// ---------- calendar arithmetic ----------
const hm = (s: string) => { const [h, m] = s.split(':').map(Number); return h * HOUR + m * MIN; };
const windowOf = (cal: ServiceCalendar, dayStart: number) => {
  const weekday = new Date(dayStart + 3 * HOUR).getUTCDay();
  if (!cal.days.includes(weekday) || cal.exceptions.includes(isoDay(dayStart))) return null;
  return [dayStart + hm(cal.start), dayStart + hm(cal.end)] as const;
};
/** Add eligible working minutes to t inside the calendar's windows (site time). */
export function addBusiness(t: number, minutes: number, cal: ServiceCalendar): number {
  let left = minutes * MIN;
  let cursor = t;
  for (let i = 0; i < 400; i++) {
    const day = riyadhDayStart(cursor);
    const w = windowOf(cal, day);
    if (w) {
      const from = Math.max(cursor, w[0]);
      const avail = Math.max(0, w[1] - from);
      if (left <= avail) return from + left;
      left -= avail;
    }
    cursor = day + 24 * HOUR;
  }
  throw new Error('Calendar has no working time in range');
}
export function businessBetween(a: number, b: number, cal: ServiceCalendar): number {
  let total = 0;
  for (let day = riyadhDayStart(a); day < b; day += 24 * HOUR) {
    const w = windowOf(cal, day);
    if (w) total += Math.max(0, Math.min(b, w[1]) - Math.max(a, w[0]));
  }
  return total / MIN;
}
/** Merge overlapping intervals so no eligible time is counted twice. */
export function mergeIntervals(xs: [number, number][]) {
  const s = [...xs].sort((a, b) => a[0] - b[0]);
  const out: [number, number][] = [];
  for (const x of s) { const last = out[out.length - 1]; if (last && x[0] <= last[1]) last[1] = Math.max(last[1], x[1]); else out.push([...x]); }
  return out;
}

// ---------- agreement resolution ----------
const covers = (v: AgreementVersion, siteId: ID) => v.siteIds === 'all' || v.siteIds.includes(siteId);
export function effectiveAt(v: AgreementVersion, at: number) {
  return (v.status === 'Effective' || v.status === 'Superseded') && !!v.effectiveFrom && ms(v.effectiveFrom) <= at && (!v.effectiveTo || at < ms(v.effectiveTo));
}
export type Resolution = { state: 'ok'; rule: ServiceRule; version: AgreementVersion } | { state: 'none' } | { state: 'ambiguous'; candidates: AgreementVersion[] };
export function resolveRule(db: DB, customerId: ID, siteId: ID, kind: CommitmentKind, woType: WOType, at: number): Resolution {
  const hits = db.agreements.filter((v) => v.customerId === customerId && covers(v, siteId) && effectiveAt(v, at)).flatMap((v) => v.rules.filter((r) => r.kind === kind && r.woTypes.includes(woType)).map((rule) => ({ rule, version: v })));
  if (!hits.length) return { state: 'none' };
  if (new Set(hits.map((h) => h.version.agreementId)).size > 1) return { state: 'ambiguous', candidates: hits.map((h) => h.version) };
  return { state: 'ok', ...hits[0] };
}
export const calendarOf = (db: DB, id?: ID) => db.calendars.find((c) => c.id === id);
/** Original target for a rule: elapsed hours, or eligible working hours in a verified calendar. */
export function targetFor(db: DB, rule: ServiceRule, priority: Priority, triggerMs: number): { due?: number; trace: string[]; notConfigured?: string } {
  const h = rule.hours[priority];
  if (h == null) return { trace: [], notConfigured: `${rule.id} defines no ${priority} target` };
  if (rule.basis === 'Elapsed') return { due: triggerMs + h * HOUR, trace: [`Elapsed: trigger + ${h} h (${rule.id})`] };
  const cal = calendarOf(db, rule.calendarId);
  if (!cal || !cal.verified) return { trace: [], notConfigured: `${rule.id} is business-time but has no verified calendar` };
  return { due: addBusiness(triggerMs, h * 60, cal), trace: [`Business time: ${h} eligible h in ${cal.id} rev ${cal.revision} (${cal.start}–${cal.end}, site time)`] };
}
/** Adjusted due = original + approved, merged pause time (eligible time only for business rules). */
export function adjustedDue(db: DB, inst: CommitmentInstance, pauses: ClockPause[] = db.clockPauses.filter((p) => p.instanceId === inst.id)) {
  if (!inst.originalDue) return undefined;
  const orig = ms(inst.originalDue);
  const merged = mergeIntervals(pauses.map((p) => [ms(p.start), ms(p.end)]));
  if (!merged.length) return orig;
  const rule = ruleOf(db, inst);
  const cal = calendarOf(db, rule?.calendarId);
  if (inst.basis === 'Business' && cal) return addBusiness(orig, merged.reduce((a, [s, e]) => a + businessBetween(s, e, cal), 0), cal);
  return orig + merged.reduce((a, [s, e]) => a + (e - s), 0);
}
export const ruleOf = (db: DB, inst: CommitmentInstance) => db.agreements.find((v) => v.id === inst.versionId)?.rules.find((r) => r.id === inst.ruleId);

// ---------- status ----------
export const completionOf = (db: DB, inst: CommitmentInstance) =>
  db.commitmentEvents.filter((e) => e.instanceId === inst.id && !e.supersededBy && COMPLETES[inst.kind].includes(e.type)).sort((a, b) => ms(a.occurredAt) - ms(b.occurredAt))[0];
export function statusOf(db: DB, inst: CommitmentInstance, at = nowMs()): CommitmentStatus {
  if (inst.terminal === 'Not configured' || inst.terminal === 'Review required') return inst.terminal;
  const due = inst.adjustedDue ? ms(inst.adjustedDue) : undefined;
  const done = completionOf(db, inst);
  if (done && due != null) return ms(done.occurredAt) <= due ? 'Met' : 'Missed';
  const w = db.workOrders.find((x) => x.id === inst.workOrderId);
  if (w?.status === 'Cancelled') return 'Cancelled';
  if (due == null) return 'Not configured';
  const left = due - at;
  if (left < 0) return 'Overdue';
  return left <= (inst.riskMinutes ?? 0) * MIN ? 'At Risk' : 'On Track';
}
export const OPEN_STATES: CommitmentStatus[] = ['On Track', 'At Risk', 'Overdue'];

/** Advisory risk evidence (separate from the deterministic status). Unknown stays unknown. */
export function riskSignals(db: DB, inst: CommitmentInstance) {
  const w = db.workOrders.find((x) => x.id === inst.workOrderId);
  const a = db.assets.find((x) => x.id === inst.assetId);
  const out: { text: string; ref: { kind: 'workOrder' | 'partRequest' | 'asset'; id: ID }; owner: string }[] = [];
  if (!w) return out;
  if (w.status === 'On Hold') out.push({ text: `${w.id} on hold: ${w.holdReason ?? 'reason not recorded'}`, ref: { kind: 'workOrder', id: w.id }, owner: 'Site supervisor' });
  for (const r of db.partRequests.filter((x) => x.workOrderId === w.id && ['Requested', 'Short', 'Purchase requested'].includes(x.status))) out.push({ text: `${r.id} ${r.partId} is ${r.status}; parts ETA unknown`, ref: { kind: 'partRequest', id: r.id }, owner: 'Stores (M09)' });
  if (w.status === 'Awaiting Review') out.push({ text: `${w.id} awaiting quality review (M08)`, ref: { kind: 'workOrder', id: w.id }, owner: 'Quality reviewer' });
  if (a?.availability === 'Awaiting Authorized Release' && inst.kind === 'Restoration') out.push({ text: `${a.id} awaiting authorized release; restoration completes only on release`, ref: { kind: 'asset', id: a.id }, owner: 'Release reviewer (M08)' });
  if (['Draft', 'Triaged'].includes(w.status)) out.push({ text: `${w.id} not yet assigned; completion estimate unknown`, ref: { kind: 'workOrder', id: w.id }, owner: 'Planner (M06)' });
  return out;
}

// ---------- projection sync (runs after every committed transaction) ----------
export function syncCommitments(d: DB, at: number) {
  if (!d.agreements) return;
  for (const w of d.workOrders) {
    if (!w.customerId) continue;
    for (const kind of KINDS) {
      const key = `${kind}:${w.id}`;
      if (d.commitmentInstances.some((i) => i.key === key)) continue;
      const trig = ms(w.createdAt);
      const res = resolveRule(d, w.customerId, w.siteId, kind, w.type, trig);
      if (res.state === 'none') continue;
      const id = nextLocalId(d, 'CMT');
      const base = { id, key, kind, customerId: w.customerId, siteId: w.siteId, assetId: w.assetId, workOrderId: w.id, triggerAt: w.createdAt };
      if (res.state === 'ambiguous') { d.commitmentInstances.push({ ...base, terminal: 'Review required', trace: [`Ambiguous: ${res.candidates.map((v) => v.id).join(', ')} all apply; human review required`] }); continue; }
      const t = targetFor(d, res.rule, w.priority, trig);
      const due = t.due != null ? new Date(t.due).toISOString() : undefined;
      d.commitmentInstances.push({ ...base, ruleId: res.rule.id, versionId: res.version.id, basis: res.rule.basis, calendarRevision: calendarOf(d, res.rule.calendarId)?.revision, riskMinutes: res.rule.riskMinutes,
        originalDue: due, adjustedDue: due, terminal: t.notConfigured ? 'Not configured' : undefined, trace: [`Trigger: ${w.id} created ${w.createdAt}`, `Rule ${res.rule.id} in ${res.version.id} (${res.rule.sourceRef})`, ...(t.notConfigured ? [t.notConfigured] : t.trace)] });
      d.commitmentEvents.push({ id: nextLocalId(d, 'CEV'), instanceId: id, type: 'Trigger', occurredAt: w.createdAt, recordedAt: new Date(at).toISOString(), by: 'SYSTEM', sourceRef: w.id });
    }
  }
  // Restoration completes only on an M08 authorized release covering the job.
  for (const inst of d.commitmentInstances.filter((i) => i.kind === 'Restoration' && !i.terminal)) {
    if (completionOf(d, inst)) continue;
    const rel = d.releases?.find((r) => r.workOrderIds.includes(inst.workOrderId) && ms(r.at) >= ms(inst.triggerAt));
    if (rel) d.commitmentEvents.push({ id: nextLocalId(d, 'CEV'), instanceId: inst.id, type: 'Authorized release', occurredAt: rel.at, recordedAt: new Date(at).toISOString(), by: rel.decidedBy, sourceRef: rel.id });
  }
  // Mirror the bound restoration target onto the job so M01/M03/M05 read the same instance.
  for (const inst of d.commitmentInstances.filter((i) => i.kind === 'Restoration')) {
    const w = d.workOrders.find((x) => x.id === inst.workOrderId);
    if (w) { if (inst.adjustedDue) w.slaDueAt = inst.adjustedDue; else delete w.slaDueAt; }
  }
  // Escalate once per level per instance (internal in-app queue only).
  for (const inst of d.commitmentInstances) {
    const st = statusOf(d, inst, at);
    if (st !== 'At Risk' && st !== 'Overdue') continue;
    const key = `${inst.id}:${st}`;
    if (d.serviceEscalations.some((e) => e.key === key)) continue;
    const owner = d.customers.find((c) => c.id === inst.customerId)?.coordinatorId ?? 'U-OPS';
    d.serviceEscalations.push({ id: nextLocalId(d, 'SVE'), instanceId: inst.id, level: st, ownerId: owner, at: new Date(at).toISOString(), status: 'Open', key });
  }
}
// Local id helper (the store's nextId lives in data/, which domain/ must not import).
function nextLocalId(d: DB, prefix: string) { d.counters[prefix] = (d.counters[prefix] ?? 0) + 1; return `${prefix}-${String(d.counters[prefix]).padStart(4, '0')}`; }

// ---------- scope ----------
export const customerSiteIds = (db: DB, c: Customer) => [...new Set([...c.siteIds, ...db.customerSites.filter((r) => r.customerId === c.id && r.status === 'Active').map((r) => r.siteId)])];
/** Internal staff see an account only where one of its active sites is in their scope. Customers never use M10. */
export function customerVisible(db: DB, user: User, c?: Customer) {
  if (!c || user.role === 'customer' || !can(user.role, 'cust.view')) return false;
  const mine = siteScope(user, db);
  if (c.status === 'Draft') return can(user.role, 'cust.manage') && db.customerSites.some((r) => r.customerId === c.id && r.status !== 'Ended' && mine.includes(r.siteId));
  return customerSiteIds(db, c).some((s) => mine.includes(s));
}
export const visibleCustomers = (db: DB, user: User) => db.customers.filter((c) => customerVisible(db, user, c));
export const scopedSites = (db: DB, user: User, c: Customer) => customerSiteIds(db, c).filter((s) => siteScope(user, db).includes(s));
export const activeService = (db: DB, assetId: ID) => db.assetServices.find((r) => r.assetId === assetId && r.status === 'Active');
/** Assets serviced for the customer (active service relationship), limited to the user's sites. */
export const customerAssets = (db: DB, user: User, c: Customer) => db.assets.filter((a) => activeService(db, a.id)?.serviceCustomerId === c.id && siteScope(user, db).includes(a.siteId));
export const customerJobs = (db: DB, user: User, c: Customer): WorkOrder[] => db.workOrders.filter((w) => w.customerId === c.id && siteScope(user, db).includes(w.siteId));
export function scopedCommitments(db: DB, user: User, customerId?: ID) {
  const ok = new Set(visibleCustomers(db, user).map((c) => c.id));
  const sites = siteScope(user, db);
  return db.commitmentInstances.filter((i) => ok.has(i.customerId) && sites.includes(i.siteId) && (!customerId || i.customerId === customerId));
}
export function agreementAuthorityOf(db: DB, userId: ID, customerId: ID) {
  const recs = db.agreementAuthorities.filter((a) => a.userId === userId && (a.customerIds === 'all' || a.customerIds.includes(customerId)));
  const valid = recs.find((a) => ms(a.expiresAt) > nowMs());
  return { valid, why: valid ? undefined : recs.length ? `${recs[0].id} expired ${recs[0].expiresAt.slice(0, 10)}` : 'No delegated agreement-approval authority for this customer' };
}
/** Duplicate candidates by shared significant name tokens; similarity is never an automatic merge. */
export function duplicateCandidates(db: DB, name: string) {
  const tok = (s: string) => new Set(s.toLowerCase().replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter((t) => t.length > 3 && !['airline', 'airlines', 'cargo', 'ground', 'handling', 'charter', 'lines'].includes(t)));
  const mine = tok(name);
  return db.customers.filter((c) => [...tok(c.name)].some((t) => mine.has(t)) || c.name.toLowerCase() === name.trim().toLowerCase());
}

export function cmMetrics(db: DB, user: User, at = nowMs()) {
  const custs = visibleCustomers(db, user).filter((c) => c.status !== 'Draft');
  const inst = scopedCommitments(db, user).map((i) => ({ i, s: statusOf(db, i, at) }));
  const met = inst.filter((x) => x.s === 'Met').length;
  const missed = inst.filter((x) => x.s === 'Missed').length;
  return {
    customers: custs, sites: [...new Set(custs.flatMap((c) => scopedSites(db, user, c)))],
    inst, atRisk: inst.filter((x) => x.s === 'At Risk'), overdue: inst.filter((x) => x.s === 'Overdue'), met, missed,
    notConfigured: inst.filter((x) => x.s === 'Not configured' || x.s === 'Review required'),
    attainment: met + missed > 0 ? { met, missed, pct: Math.round((met / (met + missed)) * 100) } : null,
    escalations: db.serviceEscalations.filter((e) => e.status === 'Open' && inst.some((x) => x.i.id === e.instanceId)),
    pendingDrafts: db.commDrafts.filter((d) => d.status === 'Draft' && custs.some((c) => c.id === d.customerId)),
  };
}
