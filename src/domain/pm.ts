/**
 * M04 preventive maintenance domain rules. Pure functions only: due
 * calculation, due-state derivation, next-occurrence logic, scoped queries and
 * metrics. Due state, work state and planned slot are independent dimensions.
 * All intervals in the demo data are synthetic fixtures, never OEM guidance.
 */
import { DAY, HOUR, dayStartFromIso, fmtDay, isoDay, ms, nowMs, riyadhDayStart } from './clock';
import { assetInScope, assetMap, pmCompliance, pmRows, pmState, type PMState, type Scope } from './metrics';
import { inScope } from './rbac';
import type { Asset, DB, ID, PMEnrollment, PMInstance, PMPolicyDef, User, WorkOrder } from './types';
import { isOpen } from './workflow';
import { isPassive, primaryMeter } from './equipment';

export type PmDueState = PMState | 'Needs data';
export const HORIZON_DAYS = 15; // demo upcoming horizon (KB-PM-004), same as M01
export const STALE_METER_HOURS = 72;

// ---------- calendar maths (Asia/Riyadh local dates, month-end clamp) ----------
export function addInterval(dayIso: string, every: number, unit: 'days' | 'weeks' | 'months'): string {
  const [y, m, d] = dayIso.split('-').map(Number);
  if (unit === 'months') {
    const total = m - 1 + every;
    const ty = y + Math.floor(total / 12);
    const tm = ((total % 12) + 12) % 12;
    const last = new Date(Date.UTC(ty, tm + 1, 0)).getUTCDate();
    return `${ty}-${String(tm + 1).padStart(2, '0')}-${String(Math.min(d, last)).padStart(2, '0')}`; // clamp to month end
  }
  const t = Date.UTC(y, m - 1, d) + every * (unit === 'weeks' ? 7 : 1) * DAY;
  return new Date(t).toISOString().slice(0, 10);
}
/** A calendar target is a local date; stored as midday Riyadh so it can never slip across a day boundary. */
export const dayToInstant = (day: string) => new Date(dayStartFromIso(day) + 12 * HOUR).toISOString();
export const localDay = (iso: string) => isoDay(ms(iso));
export const daysBetween = (aIso: string, bIso: string) => Math.round((riyadhDayStart(ms(bIso)) - riyadhDayStart(ms(aIso))) / DAY);

// ---------- lookup ----------
export const policyOf = (db: DB, id?: ID) => db.pmDefs.find((p) => p.id === id);
export const approvedFor = (db: DB, code: string) => db.pmDefs.filter((p) => p.code === code && p.state === 'Approved').sort((a, b) => b.revision - a.revision)[0];
export const enrollmentOf = (db: DB, id?: ID) => db.pmEnrollments.find((e) => e.id === id);
export const intervalText = (p: PMPolicyDef) => [
  p.date ? `${p.date.every} ${p.date.unit}` : null,
  p.meter ? `${p.meter.every} ${p.meter.unit}` : null,
].filter(Boolean).join(p.combination === 'earliest' ? ' or ' : ' / ') + (p.combination === 'earliest' ? ' (earliest)' : '');
export const triggerText = (p: PMPolicyDef) => p.combination === 'earliest' ? 'Date or meter (earliest)' : p.combination === 'date' ? 'Calendar date' : 'Meter reading';
export const policyLabel = (p: PMPolicyDef) => `${p.code} r${p.revision}`;
export const occurrenceLabel = (i: PMInstance) => i.id;

// ---------- applicability and policy validation ----------
export function applicability(db: DB, a: Asset, p: PMPolicyDef): { ok: boolean; reasons: string[] } {
  const reasons: string[] = [];
  if (!p.typeIds.includes(a.typeId)) reasons.push(`${p.code} applies to ${p.typeIds.join(', ')}; ${a.id} is ${a.typeId}.`);
  if (p.modelIds?.length && !p.modelIds.includes(a.modelId)) reasons.push(`${p.code} is limited to model ${p.modelIds.join(', ')}.`);
  if (p.meter && (isPassive(db, a) || !primaryMeter(db, a)?.unit)) reasons.push(`${a.id} is calendar-only; ${p.code} needs a ${p.meter.type.replace('_', ' ')} meter. No meter is invented.`);
  if (p.meter && !isPassive(db, a)) {
    const m = primaryMeter(db, a);
    if (m?.unit && m.unit !== p.meter.unit) reasons.push(`Meter unit mismatch: asset meter is ${m.unit}, policy expects ${p.meter.unit}.`);
  }
  if (a.lifecycle !== 'Active') reasons.push(`${a.id} is ${a.lifecycle}; only Active equipment can be enrolled.`);
  return { ok: reasons.length === 0, reasons };
}
export interface PolicyFields { code?: string; name?: string; typeIds?: string[]; dateEvery?: number; dateUnit?: string; meterEvery?: number; meterUnit?: string; combination?: string; cadence?: string; sourceDoc?: string; sourceRevision?: string; sourceSection?: string }
/** Schema, interval, unit and source checks for a candidate policy (preview_policy_draft). */
export function checkPolicyFields(db: DB, f: PolicyFields): { label: string; ok: boolean; detail?: string }[] {
  const out: { label: string; ok: boolean; detail?: string }[] = [];
  const hasDate = f.dateEvery != null && f.dateEvery !== (undefined as never);
  const hasMeter = f.meterEvery != null;
  out.push({ label: 'Name and code present', ok: !!f.name?.trim() && !!f.code?.trim() });
  out.push({ label: 'At least one trigger', ok: hasDate || hasMeter, detail: hasDate || hasMeter ? undefined : 'Add a calendar or meter interval from an approved source' });
  if (hasDate) out.push({ label: 'Calendar interval is a positive whole number', ok: Number.isInteger(f.dateEvery) && f.dateEvery! > 0, detail: `${f.dateEvery} ${f.dateUnit ?? ''}` });
  if (hasDate) out.push({ label: 'Calendar unit valid', ok: ['days', 'weeks', 'months'].includes(String(f.dateUnit)), detail: String(f.dateUnit ?? 'missing') });
  if (hasMeter) out.push({ label: 'Meter interval is positive', ok: Number(f.meterEvery) > 0, detail: `${f.meterEvery} ${f.meterUnit ?? ''}` });
  if (hasMeter) out.push({ label: 'Meter unit valid', ok: ['h', 'km', 'cycles'].includes(String(f.meterUnit)), detail: String(f.meterUnit ?? 'missing') });
  out.push({ label: 'Combination rule defined', ok: hasDate && hasMeter ? f.combination === 'earliest' : true, detail: hasDate && hasMeter ? 'Combined triggers need an approved rule (earliest-of)' : undefined });
  out.push({ label: 'Cadence anchor defined', ok: f.cadence === 'fixed' || f.cadence === 'completion', detail: f.cadence ?? 'missing' });
  const src = db.knowledge.find((k) => k.id === f.sourceDoc && k.revision === f.sourceRevision);
  out.push({ label: 'Source is an approved current document revision', ok: src?.status === 'Approved (demo)', detail: src ? `${src.id} rev ${src.revision}: ${src.status}` : 'No source document and revision supplied. An interval is never inferred.' });
  out.push({ label: 'Source section cited', ok: !!f.sourceSection?.trim() });
  return out;
}

// ---------- due evaluation ----------
/** True when a confirmed (not estimated) due basis exists. */
export const isConfirmed = (i: PMInstance) => i.dueBasis !== 'estimate';
export function dueState(i: PMInstance, at = nowMs()): PmDueState {
  if (i.status !== 'Scheduled') return i.status;
  const base = pmState(i, at);
  if (i.needsData && (base === 'Upcoming' || base === 'Later')) return 'Needs data';
  return base;
}
export type WorkState = 'Not planned' | 'Planned' | 'Job drafted' | 'Assigned' | 'In progress' | 'Blocked / on hold' | 'Submitted' | 'Awaiting review' | 'Completed / closed' | 'Correction required';
export function jobFor(db: DB, i: PMInstance): WorkOrder | undefined {
  return db.workOrders.find((w) => w.pmInstanceId === i.id && isOpen(w.status)) ?? db.workOrders.filter((w) => w.pmInstanceId === i.id).sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
}
export function workState(db: DB, i: PMInstance): WorkState {
  const w = jobFor(db, i);
  if (i.status === 'Completed') return 'Completed / closed';
  if (!w || w.status === 'Cancelled') return i.plannedSlot ? 'Planned' : 'Not planned';
  switch (w.status) {
    case 'Draft': case 'Triaged': return i.plannedSlot ? 'Planned' : 'Job drafted';
    case 'Assigned': return 'Assigned';
    case 'In Progress': return 'In progress';
    case 'On Hold': return 'Blocked / on hold';
    case 'Completed by Technician': return 'Submitted';
    case 'Awaiting Review': return 'Awaiting review';
    case 'Correction Required': return 'Correction required';
    case 'Closed': return 'Completed / closed';
    default: return 'Not planned';
  }
}
export interface Remaining { text: string; days?: number; meter?: number; overdue: boolean }
export function remaining(db: DB, i: PMInstance, at = nowMs()): Remaining {
  const a = db.assets.find((x) => x.id === i.assetId);
  const parts: string[] = [];
  let days: number | undefined;
  let meter: number | undefined;
  if (i.needsData && i.dueBasis !== 'date') return { text: 'Unknown (needs data)', overdue: false };
  if (i.dueBasis !== 'estimate' || !i.targetMeter) {
    days = Math.round((riyadhDayStart(ms(i.dueAt)) - riyadhDayStart(at)) / DAY);
    parts.push(days === 0 ? 'today' : days > 0 ? `${days} d left` : `${-days} d overdue`);
  } else parts.push('date not confirmed');
  if (i.targetMeter != null && a?.meterHours != null) {
    meter = Math.round((i.targetMeter - a.meterHours) * 10) / 10;
    parts.push(meter > 0 ? `${meter} ${i.meterUnit ?? 'h'} left` : `reached (${a.meterHours} ${i.meterUnit ?? 'h'})`);
  }
  return { text: parts.join(' · '), days, meter, overdue: (days ?? 0) < 0 && i.dueBasis !== 'estimate' };
}
export function triggerLabel(db: DB, i: PMInstance): string {
  const p = policyOf(db, i.boundPolicyId);
  if (!p) return 'Legacy schedule';
  if (i.dueBasis === 'meter') return 'Meter reached';
  if (i.dueBasis === 'estimate') return 'Meter (estimate)';
  return p.combination === 'earliest' ? 'Date or meter' : 'Calendar date';
}

// ---------- next occurrence (S07) ----------
export interface NextResult { day?: string; meter?: number; missed: number; note: string; review?: string }
/**
 * Fixed cadence follows the approved anchor (previous target + interval) and
 * never moves because a service was late. Completion cadence follows the
 * validated actual completion. Missing data never produces a guessed target.
 */
export function nextTarget(p: PMPolicyDef, prev: { day: string; meter?: number }, actual: { day: string; meter?: number }): NextResult {
  let day: string | undefined;
  let meter: number | undefined;
  let missed = 0;
  const review: string[] = [];
  if (p.date) {
    if (p.cadence === 'fixed') {
      day = addInterval(prev.day, p.date.every, p.date.unit);
      // Fixed cadence skipped periods: flag instead of generating a burst of jobs.
      let probe = day;
      while (probe < actual.day && missed < 60) { missed++; probe = addInterval(probe, p.date.every, p.date.unit); }
    } else day = addInterval(actual.day, p.date.every, p.date.unit);
  }
  if (p.meter) {
    const anchor = p.cadence === 'fixed' ? prev.meter : actual.meter;
    if (anchor == null) review.push(p.cadence === 'fixed' ? 'previous meter target missing' : 'actual completion meter missing');
    else meter = Math.round((anchor + p.meter.every) * 10) / 10;
    if (p.cadence === 'completion' && actual.meter == null) meter = undefined;
  }
  if (p.meter && meter == null && !p.date) return { missed, note: `Next target not calculated: ${review.join(', ')}. Review required; no value was guessed.`, review: review.join(', ') };
  const bits = [day ? `date ${fmtDay(dayStartFromIso(day))}` : null, meter != null ? `${meter} ${p.meter!.unit}` : null].filter(Boolean).join(' / ');
  return { day, meter, missed, note: `${p.cadence === 'fixed' ? 'Fixed cadence: previous approved target plus interval' : 'Completion-based: actual completion plus interval'} → ${bits}${review.length ? `. Meter target needs review (${review.join(', ')})` : ''}.`, review: review.length ? review.join(', ') : undefined };
}

// ---------- scoped queries ----------
export interface PmFilters { siteIds?: ID[]; customerId?: ID; typeId?: string; policyCode?: string; state?: PmDueState | 'Open' | 'all'; trigger?: string; q?: string; work?: WorkState }
export interface PmOcc { inst: PMInstance; asset: Asset; policy?: PMPolicyDef; state: PmDueState; work: WorkState; job?: WorkOrder; rem: Remaining }
export function occVisible(db: DB, user: User, a: Asset): boolean {
  if (user.role === 'customer') return false;
  return inScope(user, db, a.siteId);
}
export function occurrences(db: DB, user: User, f: PmFilters = {}, at = nowMs()): PmOcc[] {
  const m = assetMap(db);
  const q = f.q?.trim().toLowerCase();
  return db.pmInstances
    .filter((i) => { const a = m.get(i.assetId); return !!a && occVisible(db, user, a); })
    .map((inst) => {
      const asset = m.get(inst.assetId)!;
      return { inst, asset, policy: policyOf(db, inst.boundPolicyId), state: dueState(inst, at), work: workState(db, inst), job: jobFor(db, inst), rem: remaining(db, inst, at) };
    })
    .filter((o) => (!f.siteIds?.length || f.siteIds.includes(o.asset.siteId)) && (!f.customerId || o.asset.customerId === f.customerId) && (!f.typeId || o.asset.typeId === f.typeId)
      && (!f.policyCode || o.policy?.code === f.policyCode) && (!f.trigger || triggerLabel(db, o.inst) === f.trigger) && (!f.work || o.work === f.work)
      && (!f.state || f.state === 'all' || (f.state === 'Open' ? o.inst.status === 'Scheduled' : o.state === f.state))
      && (!q || `${o.inst.id} ${o.asset.id} ${o.policy?.code ?? ''} ${o.asset.model}`.toLowerCase().includes(q)))
    .sort((a, b) => ms(a.inst.dueAt) - ms(b.inst.dueAt));
}

export function scopeOf(f: PmFilters, user: User, db: DB): Scope {
  return { siteIds: f.siteIds?.length ? f.siteIds : user.siteScope === 'all' ? db.sites.map((s) => s.id) : user.siteScope, customerId: f.customerId, typeId: f.typeId as Scope['typeId'], period: 'today' };
}

/** Counts reuse M01's PM rows so the two modules cannot disagree. */
export function pmMetrics(db: DB, user: User, f: PmFilters = {}, period: Scope['period'] = 'today') {
  const s = { ...scopeOf(f, user, db), period };
  const rows = pmRows(db, s);
  const all = occurrences(db, user, { ...f, state: 'Open' });
  const by = (st: PMState) => rows.filter((r) => r.state === st);
  const active = all.filter((o) => ['Overdue', 'Due today', 'Upcoming'].includes(o.state));
  const jobs = new Set(active.map((o) => o.job?.id).filter(Boolean));
  const comp = pmCompliance(db, s);
  const blocked = (o: PmOcc) => !!o.job && o.job.status === 'On Hold' && o.job.holdReason === 'Parts Unavailable' || !!db.partRequests.find((p) => p.workOrderId === o.job?.id && p.status === 'Short');
  return {
    scope: s, dueToday: by('Due today'), overdue: by('Overdue'), upcoming: by('Upcoming'),
    scheduled: active.filter((o) => ['Assigned', 'In progress', 'Planned'].includes(o.work)),
    needsPlanning: active.filter((o) => ['Not planned', 'Job drafted'].includes(o.work) && o.state !== 'Upcoming'),
    partsBlocked: active.filter(blocked),
    awaitingReview: all.filter((o) => ['Awaiting review', 'Submitted'].includes(o.work)),
    needsData: all.filter((o) => o.state === 'Needs data'),
    completed: db.pmInstances.filter((i) => i.status === 'Completed' && assetInScope(assetMap(db).get(i.assetId)!, s)),
    compliance: comp, activeCount: active.length, jobCount: jobs.size, eligibleDenominator: all.filter((o) => o.state !== 'Needs data').length,
  };
}
export const blockedByParts = (db: DB, o: PmOcc) => (o.job?.status === 'On Hold' && o.job.holdReason === 'Parts Unavailable') || db.partRequests.some((p) => p.workOrderId === o.job?.id && p.status === 'Short');

// ---------- exception detection (stored by key; this only proposes) ----------
export interface ExceptionDraft { key: string; kind: import('./types').PMException['kind']; severity: 'High' | 'Medium' | 'Low'; assetId: ID; occurrenceId?: ID; policyId?: ID; detail: string; facts: string[]; nextStep: string }
export function detectPmExceptions(db: DB, at = nowMs()): ExceptionDraft[] {
  const out: ExceptionDraft[] = [];
  const a = assetMap(db);
  for (const e of db.pmEnrollments) {
    const p = policyOf(db, e.policyId);
    const asset = a.get(e.assetId);
    if (!p || !asset) continue;
    const occ = db.pmInstances.find((i) => i.enrollmentId === e.id && i.status === 'Scheduled');
    if (['Active', 'Needs review'].includes(e.state) && p.meter && e.baselineMeter == null)
      out.push({ key: `pmx:baseline:${e.id}`, kind: 'Missing baseline', severity: 'High', assetId: asset.id, occurrenceId: occ?.id, policyId: p.id, detail: `${asset.id} is enrolled in ${policyLabel(p)} without an accepted baseline meter reading.`, facts: [`Enrollment ${e.id} is ${e.state}`, 'Due target is unknown and is not treated as zero'], nextStep: 'Record an accepted baseline reading or approved correction in M02, then re-evaluate.' });
    if (e.state === 'Active' && p.meter) {
      const held = db.meterObs.filter((o) => o.assetId === asset.id && o.quality === 'Held for review');
      if (held.length) out.push({ key: `pmx:suspect:${asset.id}`, kind: 'Suspect meter reading', severity: 'High', assetId: asset.id, occurrenceId: occ?.id, policyId: p.id, detail: `${held.length} reading held for review on ${asset.id}. The meter trigger is not evaluated from suspect data.`, facts: held.map((h) => `${h.id}: ${h.value} ${h.unit}. ${h.reason ?? ''}`.trim()), nextStep: 'Resolve the held reading in M02 (accept replacement baseline or reject). A valid calendar trigger stays in force.' });
      else if (asset.meterReadAt && at - ms(asset.meterReadAt) > STALE_METER_HOURS * HOUR)
        out.push({ key: `pmx:stale:${asset.id}`, kind: 'Stale meter data', severity: 'Medium', assetId: asset.id, occurrenceId: occ?.id, policyId: p.id, detail: `Latest accepted reading on ${asset.id} is older than ${STALE_METER_HOURS} h.`, facts: [`Last reading ${asset.meterReadAt}`], nextStep: 'Check the telemetry mapping or record a manual cross-check.' });
    }
    if (e.state === 'Pending approval' && db.pmEnrollments.some((x) => x.id !== e.id && x.assetId === e.assetId && x.state === 'Active' && policyOf(db, x.policyId)?.code === p.code))
      out.push({ key: `pmx:overlap:${e.id}`, kind: 'Overlapping enrollment', severity: 'Medium', assetId: asset.id, policyId: p.id, detail: `Proposed enrollment ${e.id} duplicates an active ${p.code} enrollment on ${asset.id}.`, facts: [`Proposed by ${e.proposedBy ?? 'unknown'}`], nextStep: 'Reject the proposal or retire the older enrollment through an approved change.' });
  }
  return out;
}

export const siteOfOcc = (db: DB, i: PMInstance) => db.assets.find((x) => x.id === i.assetId)?.siteId;
export type { PMEnrollment };

// ---------- meter trend estimate (Meter Intelligence input; always an estimate) ----------
export interface Estimate { day?: string; ratePerDay?: number; samples: number; quality: 'Adequate' | 'Insufficient'; note: string }
export function estimateThreshold(db: DB, assetId: ID, target: number): Estimate {
  const obs = db.meterObs.filter((o) => o.assetId === assetId && (o.quality === 'Accepted' || o.quality === 'Corrected')).sort((a, b) => ms(a.measuredAt) - ms(b.measuredAt));
  if (obs.length < 3) return { samples: obs.length, quality: 'Insufficient', note: `Only ${obs.length} accepted reading(s). A date is not projected from sparse usage.` };
  const first = obs[0], last = obs[obs.length - 1];
  const spanDays = (ms(last.measuredAt) - ms(first.measuredAt)) / DAY;
  if (spanDays < 7) return { samples: obs.length, quality: 'Insufficient', note: 'Readings span under 7 days. No projection.' };
  const rate = (last.value - first.value) / spanDays;
  if (rate <= 0) return { samples: obs.length, quality: 'Insufficient', note: 'No positive usage trend in the accepted readings.' };
  const daysLeft = Math.max(0, (target - last.value) / rate);
  const day = isoDay(ms(last.measuredAt) + daysLeft * DAY);
  return { day, ratePerDay: Math.round(rate * 100) / 100, samples: obs.length, quality: 'Adequate', note: `Estimate only: ${obs.length} accepted readings over ${Math.round(spanDays)} days (${Math.round(rate * 100) / 100} per day). Not a confirmed due date; assumes steady usage.` };
}
