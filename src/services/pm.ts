/**
 * M04 domain services: policy governance, enrollment, job drafts, planning
 * slots, meter-triggered evaluation, daily evaluation, verified completion and
 * next-due derivation. Governed actions use the shared preview → confirm →
 * audit flow (operations.ts dispatches here). Direct services are idempotent by
 * key. Nothing here changes equipment availability, releases equipment, issues
 * stock, sends external messages or moves an approved due target.
 */
import { HOUR, fmtDay, isoDay, ms, nowISO, nowMs, riyadhDayStart, DAY, dayStartFromIso } from '../domain/clock';
import { candidatesFor } from '../domain/metrics';
import { modelOf, primaryMeter } from '../domain/equipment';
import {
  addInterval, applicability, approvedFor, checkPolicyFields, dayToInstant, daysBetween, detectPmExceptions, dueState, enrollmentOf, jobFor, localDay, nextTarget, occurrences, policyLabel, policyOf, type PolicyFields,
} from '../domain/pm';
import { can, inScope, ROLES, rolesWith, type Permission } from '../domain/rbac';
import type { ActionPreviewRecord, ActionType, AuditEntry, DB, ID, PMEnrollment, PMException, PMInstance, PMPolicyDef, PMRun, User, WorkOrder } from '../domain/types';
import { isOpen } from '../domain/workflow';
import { nextId, store } from '../data/store';
import { ActionError } from './errors';
import { submitMeterObservation } from './equipment';
import type { Receipt } from './operations';

export const PM_ACTIONS: ActionType[] = ['pm_create_policy_draft', 'pm_submit_policy', 'pm_review_policy', 'pm_confirm_enrollment', 'pm_approve_enrollment', 'pm_transition_enrollment', 'pm_create_job_draft',
  'pm_plan_slot', 'pm_decide_slot', 'pm_acknowledge', 'pm_request_followup', 'pm_request_deferral', 'pm_decide_deferral', 'pm_ack_exception', 'pm_parts_inquiry'];
export const isPmAction = (t: ActionType) => PM_ACTIONS.includes(t);
export const PM_ACTION_LABEL: Record<string, string> = {
  pm_create_policy_draft: 'Save PM policy draft', pm_submit_policy: 'Submit policy for approval', pm_review_policy: 'Review PM policy', pm_confirm_enrollment: 'Enroll asset in PM policy', pm_approve_enrollment: 'Approve enrollment',
  pm_transition_enrollment: 'Transition to new policy revision', pm_create_job_draft: 'Draft PM job', pm_plan_slot: 'Propose service slot', pm_decide_slot: 'Decide slot proposal', pm_acknowledge: 'Acknowledge PM item',
  pm_request_followup: 'Request PM follow-up', pm_request_deferral: 'Request deferral', pm_decide_deferral: 'Decide deferral request', pm_ack_exception: 'Acknowledge PM exception', pm_parts_inquiry: 'Draft parts inquiry for stores',
};
const PERM: Record<string, Permission> = {
  pm_create_policy_draft: 'pm.policy.draft', pm_submit_policy: 'pm.policy.draft', pm_review_policy: 'pm.policy.approve', pm_confirm_enrollment: 'pm.enroll', pm_approve_enrollment: 'pm.enroll', pm_transition_enrollment: 'pm.policy.approve',
  pm_create_job_draft: 'wo.createPmDraft', pm_plan_slot: 'assignment.propose', pm_decide_slot: 'assignment.approve', pm_acknowledge: 'pm.acknowledge', pm_request_followup: 'followup.request',
  pm_request_deferral: 'pm.deferral.request', pm_decide_deferral: 'pm.policy.approve', pm_ack_exception: 'pm.acknowledge', pm_parts_inquiry: 'followup.request',
};
type Check = ActionPreviewRecord['checks'][number];
export interface PmEval { checks: Check[]; warnings: string[]; changes: string[]; perm: Permission; siteId?: ID; notFound?: string; ok: boolean; ex?: undefined; wo?: WorkOrder }
const roleLabels = (p: Permission) => rolesWith(p).map((r) => ROLES[r].label).join(', ');
const userName = (db: DB, id?: ID) => db.users.find((u) => u.id === id)?.name ?? id ?? '—';
const siteName = (db: DB, id?: ID) => db.sites.find((s) => s.id === id)?.name ?? id ?? '—';

export function pmTargetVersion(db: DB, t: ActionPreviewRecord['target']): string {
  switch (t.kind) {
    case 'pmInstance': { const i = db.pmInstances.find((x) => x.id === t.id); const w = i ? jobFor(db, i) : undefined; return `pi${i?.version ?? 'missing'}|${i?.status}|${i?.dueAt}|wo${w?.id}v${w?.version}`; }
    case 'pmPolicy': { const p = policyOf(db, t.id); return `pp${p?.version ?? 'missing'}|${p?.state}`; }
    case 'pmEnrollment': { const e = enrollmentOf(db, t.id); return `pe${e?.version ?? 'missing'}|${e?.state}`; }
    case 'pmProposal': return `ps:${db.pmProposals.find((x) => x.id === t.id)?.status}`;
    case 'pmException': return `px:${db.pmExceptions.find((x) => x.id === t.id)?.status}`;
    case 'asset': { const a = db.assets.find((x) => x.id === t.id); return `as${a?.version}|en${db.pmEnrollments.filter((e) => e.assetId === t.id).length}`; }
    default: return 'n/a';
  }
}

// ---------- shared helpers ----------
const pushRun = (d: DB, r: Omit<PMRun, 'id' | 'at' | 'retries' | 'ruleRevision'> & { retries?: number }): PMRun => {
  const run: PMRun = { id: nextId(d, 'PRN'), at: nowISO(), ruleRevision: 'r1', retries: 0, ...r };
  d.pmRuns.push(run);
  return run;
};
function notify(d: DB, toRole: User['role'], siteId: ID | undefined, title: string, body: string, link: { kind: 'pmInstance' | 'workOrder' | 'asset'; id: ID }, key: string, severity: 'info' | 'warning' | 'critical' = 'warning', ruleId?: string) {
  if (d.notifications.some((n) => n.dedupeKey === key)) return undefined;
  const id = nextId(d, 'N');
  d.notifications.push({ id, at: nowISO(), toRole, toSiteId: siteId, title, body, severity, link, ruleId, read: false, dedupeKey: key });
  return id;
}
export const draftGenerationEnabled = (db: DB) => db.automationRules.find((r) => r.id === 'AR-04')?.enabled !== false;
const activeEnrollment = (db: DB, assetId: ID, code?: string) => db.pmEnrollments.filter((e) => e.assetId === assetId && ['Active', 'Needs review', 'Pending approval'].includes(e.state) && (!code || policyOf(db, e.policyId)?.code === code));

export function equivalentPmJob(db: DB, inst: PMInstance): WorkOrder | undefined {
  return db.workOrders.find((w) => isOpen(w.status) && (w.pmInstanceId === inst.id || (inst.workOrderId === w.id)));
}
/** Active corrective work or incident on the asset: shown as context, never a silent waiver (AC22). */
export function correctiveContext(db: DB, assetId: ID) {
  return { jobs: db.workOrders.filter((w) => w.assetId === assetId && isOpen(w.status) && w.type !== 'Preventive'), incidents: db.faults.filter((f) => f.assetId === assetId && (f.status === 'Open' || f.status === 'Linked to work order')) };
}
function newPmJob(d: DB, user: Pick<User, 'id'>, inst: PMInstance, via: string): WorkOrder {
  const a = d.assets.find((x) => x.id === inst.assetId)!;
  const p = policyOf(d, inst.boundPolicyId);
  const st = dueState(inst);
  const pr = st === 'Overdue' ? 'P2' : 'P3';
  const wo: WorkOrder = {
    id: nextId(d, 'WO'), title: `${p?.name ?? 'Preventive service'} (${st.toLowerCase()})`, type: 'Preventive', assetId: a.id, siteId: a.siteId, customerId: a.customerId, pmInstanceId: inst.id, priority: pr, status: 'Draft',
    createdAt: nowISO(), createdBy: user.id, dueAt: inst.dueAt, estimatedHours: p?.estimatedHours ?? 4, loggedHours: 0,
    description: `Generated for PM occurrence ${inst.id} under ${p ? policyLabel(p) : 'legacy policy'} (${via}). Due target ${fmtDay(ms(inst.dueAt))} is unchanged by this draft. Checklist ${p?.checklistRef ?? 'n/a'} (reference). Demo fixture interval, not an OEM recommendation.`,
    version: 1, origin: via === 'Automation' ? 'Automation' : 'AI draft (approved)',
    history: [{ at: nowISO(), from: null, to: 'Draft', by: user.id, note: `Drafted from PM occurrence ${inst.id}` }],
  };
  d.workOrders.push(wo);
  inst.workOrderId = wo.id; inst.version = (inst.version ?? 1) + 1;
  return wo;
}
/** Idempotent draft generation: key = occurrence + approved work type. Returns the WO and whether it was new. */
function ensureJob(d: DB, user: Pick<User, 'id'>, inst: PMInstance, eventId: string | undefined, via: 'Automation' | 'UI', ruleId: string): { wo?: WorkOrder; created: boolean; reason?: string } {
  const key = `pm-job:${inst.id}:Preventive`;
  const existing = d.workOrders.find((w) => isOpen(w.status) && w.pmInstanceId === inst.id);
  if (existing) { pushRun(d, { ruleId, key, eventId, occurrenceId: inst.id, outcome: 'No-op (duplicate)', detail: `${existing.id} already covers ${inst.id}. No additional draft.` }); return { wo: existing, created: false, reason: 'existing' }; }
  if (!draftGenerationEnabled(d)) { pushRun(d, { ruleId, key, eventId, occurrenceId: inst.id, outcome: 'No-op (duplicate)', detail: 'Draft generation is disabled (AR-04). The occurrence is surfaced for manual drafting.' }); return { created: false, reason: 'disabled' }; }
  const wo = newPmJob(d, user, inst, via);
  const a = d.assets.find((x) => x.id === inst.assetId)!;
  notify(d, 'planner', a.siteId, `PM job drafted: ${wo.id}`, `${wo.id} on ${a.id} for ${inst.id} (${dueState(inst)}). Needs planning and assignment. Due target unchanged.`, { kind: 'workOrder', id: wo.id }, `pm:job:${inst.id}`, 'info', ruleId);
  pushRun(d, { ruleId, key, eventId, occurrenceId: inst.id, outcome: 'Generated', detail: `${wo.id} drafted once for ${inst.id}; planner notified.` });
  return { wo, created: true };
}
function syncExceptions(d: DB): { raised: number; resolved: number } {
  const found = detectPmExceptions(d);
  let raised = 0, resolved = 0;
  for (const x of found) {
    const cur = d.pmExceptions.find((e) => e.key === x.key);
    if (!cur) { d.pmExceptions.push({ id: nextId(d, 'PXE'), ...x, detectedAt: nowISO(), status: 'Open', ownerUserId: 'U-MM' }); raised++; }
    else if (cur.status === 'Resolved') { cur.status = 'Open'; cur.detail = x.detail; raised++; }
  }
  for (const e of d.pmExceptions) if (e.key.startsWith('pmx:') && e.status !== 'Resolved' && !found.some((x) => x.key === e.key) && ['Missing baseline', 'Suspect meter reading', 'Stale meter data', 'Overlapping enrollment'].includes(e.kind)) { e.status = 'Resolved'; e.decision = 'Condition no longer detected'; resolved++; }
  return { raised, resolved };
}

// ======================= governed actions: evaluate =======================
type EvalInput = { actionType: ActionType; target: ActionPreviewRecord['target']; params?: Record<string, unknown> };
export function evaluatePm(db: DB, user: User, input: EvalInput): PmEval {
  const p = input.params ?? {};
  const checks: Check[] = [];
  const warnings: string[] = [];
  const changes: string[] = [];
  let perm = PERM[input.actionType];
  let siteId: ID | undefined;
  let notFound: string | undefined;
  let wo: WorkOrder | undefined;
  const inst = input.target.kind === 'pmInstance' ? db.pmInstances.find((x) => x.id === input.target.id) : undefined;
  const asset = input.target.kind === 'asset' ? db.assets.find((x) => x.id === input.target.id) : inst ? db.assets.find((x) => x.id === inst.assetId) : undefined;
  const policy = input.target.kind === 'pmPolicy' ? policyOf(db, input.target.id) : undefined;
  const enr = input.target.kind === 'pmEnrollment' ? enrollmentOf(db, input.target.id) : undefined;
  const prop = input.target.kind === 'pmProposal' ? db.pmProposals.find((x) => x.id === input.target.id) : undefined;
  const pex = input.target.kind === 'pmException' ? db.pmExceptions.find((x) => x.id === input.target.id) : undefined;
  if (input.target.kind === 'pmInstance' && !inst) notFound = `PM occurrence ${input.target.id} does not exist.`;
  if (input.target.kind === 'asset' && !asset) notFound = `Asset ${input.target.id} does not exist.`;
  if (input.target.kind === 'pmPolicy' && !policy) notFound = `Policy ${input.target.id} does not exist.`;
  if (input.target.kind === 'pmEnrollment' && !enr) notFound = `Enrollment ${input.target.id} does not exist.`;
  if (input.target.kind === 'pmProposal' && !prop) notFound = `Slot proposal ${input.target.id} does not exist.`;
  if (input.target.kind === 'pmException' && !pex) notFound = `PM exception ${input.target.id} does not exist.`;
  if (prop) siteId = db.assets.find((x) => x.id === db.pmInstances.find((i) => i.id === prop.occurrenceId)?.assetId)?.siteId;
  else if (pex) siteId = db.assets.find((x) => x.id === pex.assetId)?.siteId;
  else if (enr) siteId = db.assets.find((x) => x.id === enr.assetId)?.siteId;
  else siteId = asset?.siteId;

  if (!notFound) switch (input.actionType) {
    case 'pm_create_policy_draft': {
      const f = p as PolicyFields & { typeIds?: string[] };
      checks.push(...checkPolicyFields(db, f));
      const code = String(f.code ?? '').trim();
      checks.push({ label: 'Policy code is a fictional demo code', ok: /^PM-DEMO-[A-Z0-9-]{1,12}$/.test(code), detail: code || 'e.g. PM-DEMO-DATE-J' });
      checks.push({ label: 'Applicable equipment type chosen', ok: !!f.typeIds?.length });
      const rev = Math.max(0, ...db.pmDefs.filter((x) => x.code === code).map((x) => x.revision)) + 1;
      const open = db.pmDefs.find((x) => x.code === code && ['Draft', 'Pending approval'].includes(x.state));
      checks.push({ label: 'No other draft in flight for this code', ok: !open, detail: open ? `${policyLabel(open)} is ${open.state}` : undefined });
      changes.push(`Create ${code} revision ${rev} as Draft (author ${user.name}). No enrollment, occurrence or job changes.`);
      if (rev > 1) changes.push(`Existing approved revision stays effective until this one is approved. Open occurrences keep their bound revision.`);
      warnings.push('Demo interval fixture: values come only from the cited source and are not manufacturer recommendations. AI can suggest fields but cannot approve.');
      break;
    }
    case 'pm_submit_policy': {
      checks.push({ label: 'Policy is a draft', ok: policy!.state === 'Draft', detail: policy!.state });
      checks.push({ label: 'Author or maintenance manager submits', ok: policy!.authorId === user.id || user.role === 'maint_manager', detail: `Author ${userName(db, policy!.authorId)}` });
      checks.push(...checkPolicyFields(db, { code: policy!.code, name: policy!.name, typeIds: policy!.typeIds, dateEvery: policy!.date?.every, dateUnit: policy!.date?.unit, meterEvery: policy!.meter?.every, meterUnit: policy!.meter?.unit, combination: policy!.combination, cadence: policy!.cadence, sourceDoc: policy!.sourceDoc, sourceRevision: policy!.sourceRevision, sourceSection: policy!.sourceSection }));
      changes.push(`${policyLabel(policy!)}: Draft → Pending approval. A different authorized reviewer must approve; it cannot start schedules before then.`);
      break;
    }
    case 'pm_review_policy': {
      const approve = p.decision !== 'Reject';
      checks.push({ label: 'Policy is awaiting approval', ok: policy!.state === 'Pending approval', detail: policy!.state });
      checks.push({ label: 'Reviewer is not the author', ok: policy!.authorId !== user.id, detail: `Author ${userName(db, policy!.authorId)}. No self-approval.` });
      const src = db.knowledge.find((k) => k.id === policy!.sourceDoc && k.revision === policy!.sourceRevision);
      checks.push({ label: 'Source is an approved current revision', ok: src?.status === 'Approved (demo)', detail: src ? `${src.id} rev ${src.revision} ${src.status}` : 'Source not found' });
      if (!approve) checks.push({ label: 'Rejection reason recorded', ok: String(p.note ?? '').trim().length >= 5 });
      if (approve) {
        const prior = approvedFor(db, policy!.code);
        const open = db.pmInstances.filter((i) => i.status === 'Scheduled' && policyOf(db, i.boundPolicyId)?.code === policy!.code).length;
        changes.push(`${policyLabel(policy!)}: Pending approval → Approved, effective ${fmtDay(nowMs())}`);
        if (prior) changes.push(`${policyLabel(prior)} → Superseded for new schedules`);
        changes.push(`${open} open occurrence(s) keep their bound revision. Enrollments are not rewritten; a transition needs its own recorded decision.`);
      } else changes.push(`${policyLabel(policy!)}: Pending approval → Rejected. Reason: "${String(p.note ?? '')}"`);
      break;
    }
    case 'pm_confirm_enrollment': {
      const pol = policyOf(db, String(p.policyId ?? ''));
      if (!can(user.role, 'pm.enroll')) perm = 'pm.enroll.propose';
      checks.push({ label: 'Policy selected', ok: !!pol });
      if (pol) {
        checks.push({ label: 'Policy is approved and effective', ok: pol.state === 'Approved' && ms(pol.effectiveFrom) <= nowMs() + DAY, detail: `${policyLabel(pol)} is ${pol.state}${pol.state !== 'Approved' ? '. Draft, pending, rejected or superseded revisions cannot start schedules.' : ''}` });
        const ap = applicability(db, asset!, pol);
        checks.push({ label: 'Applicable to this asset', ok: ap.ok, detail: ap.reasons.join(' ') || `${asset!.typeId} · ${asset!.model}` });
        const dup = activeEnrollment(db, asset!.id, pol.code)[0];
        checks.push({ label: 'No existing enrollment in this policy', ok: !dup, detail: dup ? `${dup.id} (${dup.state}) already links ${asset!.id} to ${pol.code}. No duplicate is created.` : undefined });
        const meter = primaryMeter(db, asset!);
        const held = db.meterObs.some((o) => o.assetId === asset!.id && o.quality === 'Held for review');
        const baseDate = String(p.baselineDate ?? '');
        if (pol.date) checks.push({ label: 'Baseline date supplied', ok: /^\d{4}-\d{2}-\d{2}$/.test(baseDate) && baseDate <= isoDay(nowMs()), detail: baseDate || 'Required. No baseline is guessed.' });
        if (pol.meter) {
          const bm = p.baselineMeter == null || p.baselineMeter === '' ? asset!.meterHours : Number(p.baselineMeter);
          checks.push({ label: 'Accepted baseline meter reading', ok: bm != null && isFinite(bm) && bm >= 0 && !!meter?.unit && !held, detail: held ? 'A held (suspect) reading exists. Resolve it in M02 first.' : bm != null ? `${bm} ${meter?.unit ?? ''}` : 'No accepted reading. A missing baseline is never treated as zero.' });
        }
        if (pol.state === 'Approved' && ap.ok && !dup) changes.push(can(user.role, 'pm.enroll') ? `Enroll ${asset!.id} in ${policyLabel(pol)} (Active) and create the first occurrence (${pol.cadence === 'fixed' ? 'fixed anchor' : 'completion-based'}).` : `Propose enrollment of ${asset!.id} in ${policyLabel(pol)}. A maintenance manager must approve before any occurrence exists.`);
        const cc = correctiveContext(db, asset!.id);
        if (cc.jobs.length || cc.incidents.length) warnings.push(`${asset!.id} has active corrective work (${[...cc.jobs.map((w) => w.id), ...cc.incidents.map((f) => f.id)].join(', ')}). Enrollment does not waive it.`);
      }
      changes.push('Enrollment never changes asset availability.');
      break;
    }
    case 'pm_approve_enrollment': {
      const pol = policyOf(db, enr!.policyId)!;
      checks.push({ label: 'Enrollment is awaiting approval', ok: enr!.state === 'Pending approval', detail: enr!.state });
      checks.push({ label: 'Approver is not the proposer', ok: enr!.proposedBy !== user.id, detail: `Proposed by ${userName(db, enr!.proposedBy)}` });
      checks.push({ label: 'Policy still approved', ok: pol.state === 'Approved', detail: `${policyLabel(pol)} ${pol.state}` });
      const dup = db.pmEnrollments.find((e) => e.id !== enr!.id && e.assetId === enr!.assetId && e.state === 'Active' && policyOf(db, e.policyId)?.code === pol.code);
      checks.push({ label: 'No active enrollment in the same policy', ok: !dup, detail: dup ? `${dup.id} is already active` : undefined });
      changes.push(`${enr!.id}: Pending approval → Active; first occurrence created for ${enr!.assetId}.`);
      break;
    }
    case 'pm_transition_enrollment': {
      const cur = policyOf(db, enr!.policyId)!;
      const next = policyOf(db, String(p.policyId ?? ''));
      checks.push({ label: 'Target revision is approved, same policy code, newer', ok: !!next && next.state === 'Approved' && next.code === cur.code && next.revision > cur.revision, detail: next ? `${policyLabel(next)} ${next.state}` : 'Choose a revision' });
      checks.push({ label: 'Reason recorded', ok: String(p.reason ?? '').trim().length >= 5 });
      const open = db.pmInstances.find((i) => i.enrollmentId === enr!.id && i.status === 'Scheduled');
      changes.push(`${enr!.id}: future occurrences bind to ${next ? policyLabel(next) : '—'}.`);
      changes.push(p.rebindOpen && open ? `Open occurrence ${open.id} is re-bound by recorded decision (history is not rewritten).` : `Open occurrence ${open?.id ?? '(none)'} keeps ${policyLabel(cur)}.`);
      break;
    }
    case 'pm_create_job_draft': {
      const st = dueState(inst!);
      checks.push({ label: 'Occurrence is open', ok: inst!.status === 'Scheduled', detail: inst!.status });
      checks.push({ label: 'Due state is established', ok: st !== 'Needs data', detail: st === 'Needs data' ? inst!.needsData : `${st}` });
      const dup = equivalentPmJob(db, inst!);
      checks.push({ label: 'No equivalent active job', ok: !dup, detail: dup ? `${dup.id} (${dup.status}) already covers ${inst!.id}. No duplicate draft.` : 'Checked by occurrence ID' });
      const cc = correctiveContext(db, inst!.assetId);
      if (cc.jobs.length || cc.incidents.length) warnings.push(`Active corrective work on ${inst!.assetId}: ${[...cc.jobs.map((w) => `${w.id} ${w.status}`), ...cc.incidents.map((f) => f.id)].join(', ')}. The PM obligation stays separate; it is not waived.`);
      if (!dup) { changes.push(`Create Preventive work order (Draft, ${st === 'Overdue' ? 'P2' : 'P3'}) for ${inst!.id} on ${inst!.assetId}`); changes.push('Open work orders +1. Due target and asset availability unchanged.'); }
      break;
    }
    case 'pm_plan_slot': {
      const day = String(p.slotDay ?? '');
      const hours = Number(p.hours ?? policyOf(db, inst!.boundPolicyId)?.estimatedHours ?? 4);
      const today = isoDay(nowMs());
      checks.push({ label: 'Occurrence is open', ok: inst!.status === 'Scheduled', detail: inst!.status });
      checks.push({ label: 'Slot date valid and not in the past', ok: /^\d{4}-\d{2}-\d{2}$/.test(day) && day >= today, detail: day || 'Choose a date' });
      checks.push({ label: 'Duration is positive', ok: hours > 0 && hours <= 12, detail: `${hours} h` });
      const techId = String(p.technicianId ?? '');
      if (techId) {
        const pseudo = { assetId: inst!.assetId, siteId: asset!.siteId, estimatedHours: hours, loggedHours: 0 } as WorkOrder;
        const c = candidatesFor(db, pseudo).find((x) => x.tech.id === techId);
        const future = day > today;
        const reasons = (c?.reasons ?? ['Technician not found']).filter((r) => !(future && ['Off shift', 'Leave', 'Training', 'On shift'].includes(r)));
        checks.push({ label: 'Technician qualified at this site', ok: !!c && reasons.length === 0, detail: reasons.length ? `Excluded: ${reasons.join('; ')}` : `${c!.tech.name}, ${c!.tech.grade}` });
        if (c && future && !reasons.length) warnings.push('Shift roster for future days is planned in M06; the on-shift check applies to today only.');
        if (c) warnings.push(...c.warnings);
        const clash = db.pmInstances.filter((i) => i.id !== inst!.id && i.plannedSlot?.technicianId === techId && localDay(i.plannedSlot.start) === day);
        const total = clash.reduce((n, i) => n + i.plannedSlot!.hours, 0) + hours;
        if (total > (c?.tech.shiftHoursToday ?? 8)) warnings.push(`Booking conflict: ${total} planned hours on ${day} (${clash.map((i) => i.id).join(', ') || 'this slot'}) exceed shift capacity.`);
      }
      const dueDay = localDay(inst!.dueAt);
      const pastDue = day > dueDay && inst!.dueBasis !== 'estimate';
      if (pastDue) warnings.push(`Slot ${day} is after the due day ${dueDay}. The required due target is NOT moved and the occurrence stays ${dueState(inst!).toLowerCase()} until a verified completion.`);
      if (asset && ['Breakdown', 'Maintenance', 'Awaiting Authorized Release'].includes(asset.availability)) warnings.push(`${asset.id} is currently ${asset.availability}. The obligation stays scheduled; this is a planning conflict, not a waiver.`);
      const jb = jobFor(db, inst!);
      if (jb && db.partRequests.some((r) => r.workOrderId === jb.id && r.status === 'Short')) warnings.push(`Parts for ${jb.id} are short (stores follow-up needed). No stock is issued or bought here.`);
      const direct = can(user.role, 'assignment.approve');
      changes.push(direct ? `Confirm slot ${day} (${hours} h${techId ? `, ${db.technicians.find((t) => t.id === techId)?.name}` : ''}) for ${inst!.id}.` : `Propose slot ${day} for ${inst!.id}. A supervisor must approve it.`);
      changes.push('Required due target unchanged. Technician assignment on the job is not committed (full scheduling in M06).');
      break;
    }
    case 'pm_decide_slot': {
      const o = db.pmInstances.find((i) => i.id === prop!.occurrenceId)!;
      checks.push({ label: 'Proposal awaiting approval', ok: prop!.status === 'Awaiting approval', detail: prop!.status });
      checks.push({ label: 'Decider is not the proposer', ok: prop!.createdBy !== user.id, detail: prop!.createdBy === user.id ? 'Separation of duties: another authorized user must decide' : undefined });
      checks.push({ label: 'Occurrence still open', ok: o.status === 'Scheduled', detail: o.status });
      if (prop!.technicianId) {
        const a = db.assets.find((x) => x.id === o.assetId)!;
        const c = candidatesFor(db, { assetId: o.assetId, siteId: a.siteId, estimatedHours: prop!.hours, loggedHours: 0 } as WorkOrder).find((x) => x.tech.id === prop!.technicianId);
        const reasons = (c?.reasons ?? []).filter((r) => !['Off shift', 'Leave', 'Training'].includes(r) || localDay(prop!.slotStart) <= isoDay(nowMs()));
        checks.push({ label: 'Technician still qualified', ok: !!c && reasons.length === 0, detail: reasons.join('; ') || c?.tech.name });
      }
      changes.push(p.decision === 'Reject' ? `Reject proposal ${prop!.id}; no slot is set.` : `Confirm slot ${localDay(prop!.slotStart)} for ${o.id}. Due target unchanged.`);
      break;
    }
    case 'pm_acknowledge': {
      checks.push({ label: 'Occurrence is open', ok: inst!.status === 'Scheduled', detail: inst!.status });
      checks.push({ label: 'Not already acknowledged', ok: !inst!.ackAt, detail: inst!.ackAt ? `By ${userName(db, inst!.ackBy)}` : undefined });
      changes.push(`Acknowledge ${inst!.id} (${dueState(inst!)}). Due state, due date and asset status are unchanged.`);
      break;
    }
    case 'pm_request_followup': {
      const owner = db.users.find((u) => u.id === String(p.ownerUserId ?? ''));
      checks.push({ label: 'Owner is an internal user covering the site', ok: !!owner && owner.role !== 'customer' && (owner.siteScope === 'all' || owner.siteScope.includes(asset!.siteId)), detail: owner ? `${owner.name}, ${ROLES[owner.role].label}` : 'Choose an owner' });
      checks.push({ label: 'Note recorded', ok: String(p.note ?? '').trim().length >= 3 });
      const open = db.followUps.find((f) => f.exceptionKey === `PM:${inst!.id}` && f.status === 'Open' && f.ownerUserId === owner?.id);
      checks.push({ label: 'No open follow-up for the same owner', ok: !open, detail: open ? `${open.id} already open` : undefined });
      changes.push(`Create follow-up for ${owner?.name ?? '—'}: "${String(p.note ?? '')}". In-app notification only. The occurrence status is not reset.`);
      break;
    }
    case 'pm_request_deferral': {
      checks.push({ label: 'Occurrence is open', ok: inst!.status === 'Scheduled', detail: inst!.status });
      checks.push({ label: 'Reason recorded (10+ characters)', ok: String(p.reason ?? '').trim().length >= 10 });
      const open = db.pmExceptions.find((e) => e.kind === 'Deferral request' && e.occurrenceId === inst!.id && e.status === 'Open');
      checks.push({ label: 'No deferral request already open', ok: !open, detail: open?.id });
      changes.push(`Record deferral request for ${inst!.id}. The approved due target does not move; the request goes to the maintenance manager and the policy process.`);
      warnings.push('A deferral is never approved automatically and never extends an interval. Safety-related intervals are confirmed by authorized personnel.');
      break;
    }
    case 'pm_decide_deferral': {
      checks.push({ label: 'Deferral request is open', ok: pex!.kind === 'Deferral request' && pex!.status === 'Open', detail: `${pex!.kind} ${pex!.status}` });
      checks.push({ label: 'Decider is not the requester', ok: pex!.requestedBy !== user.id, detail: pex!.requestedBy === user.id ? 'Separation of duties: another authorized user must decide' : undefined });
      if (p.decision !== 'Reject') checks.push({ label: 'Decision note recorded', ok: String(p.note ?? '').trim().length >= 5 });
      changes.push(p.decision === 'Reject' ? 'Reject the request; occurrence unchanged.' : 'Route to the policy change process. The due target and overdue status are NOT changed by this decision.');
      break;
    }
    case 'pm_ack_exception': {
      checks.push({ label: 'Exception is open', ok: pex!.status === 'Open', detail: pex!.status });
      changes.push(`Acknowledge ${pex!.id} (${pex!.kind}). The condition stays visible until it is resolved at the source.`);
      break;
    }
    case 'pm_parts_inquiry': {
      const part = db.parts.find((x) => x.compatibleTypes.includes(asset!.typeId));
      checks.push({ label: 'A compatible part is known', ok: !!part, detail: part ? `${part.partNumber} ${part.name}` : 'No approved part reference for this type' });
      const stock = part ? db.stock.find((s) => s.partId === part.id && s.siteId === asset!.siteId) : undefined;
      changes.push(`Draft an inquiry to stores for ${part?.name ?? '—'} (on hand ${stock?.onHand ?? 0}, reserved ${stock?.reserved ?? 0} at ${siteName(db, asset!.siteId)}). Nothing is reserved, issued or purchased.`);
      break;
    }
  }

  const permitted = can(user.role, perm);
  const scoped = !siteId || inScope(user, db, siteId);
  checks.unshift(
    { label: 'Your role is authorized', ok: permitted, detail: permitted ? ROLES[user.role].label : `Requires ${roleLabels(perm)}` },
    { label: 'Target is inside your site scope', ok: scoped, detail: siteId ? siteName(db, siteId) : 'Not site-specific' },
  );
  if (notFound) checks.push({ label: 'Target exists', ok: false, detail: notFound });
  return { checks, warnings, changes, perm, siteId, notFound, wo, ok: checks.every((c) => c.ok) };
}

// ======================= governed actions: execute =======================
function policyFromParams(d: DB, user: User, f: any): PMPolicyDef {
  const code = String(f.code).trim();
  const rev = Math.max(0, ...d.pmDefs.filter((x) => x.code === code).map((x) => x.revision)) + 1;
  return {
    id: `${code}@r${rev}`, code, revision: rev, name: String(f.name), state: 'Draft', fixture: true, typeIds: f.typeIds, monthEnd: 'clamp', marginDays: 15, marginMeter: 20,
    date: f.dateEvery ? { every: Number(f.dateEvery), unit: f.dateUnit } : undefined, meter: f.meterEvery ? { type: 'engine_hours', unit: f.meterUnit, every: Number(f.meterEvery) } : undefined,
    combination: f.dateEvery && f.meterEvery ? 'earliest' : f.dateEvery ? 'date' : 'meter', cadence: f.cadence, sourceDoc: f.sourceDoc, sourceRevision: f.sourceRevision, sourceSection: f.sourceSection,
    checklistRef: String(f.checklistRef ?? 'CL-GEN-D rev 1'), estimatedHours: Number(f.estimatedHours ?? 4), skills: [], effectiveFrom: nowISO(), authorId: user.id, version: 1,
    supersedes: d.pmDefs.filter((x) => x.code === code && x.state === 'Approved').sort((a, b) => b.revision - a.revision)[0]?.id,
    history: [{ at: nowISO(), by: user.id, text: 'Draft saved' }],
  };
}
/** Create an occurrence for an enrollment from its anchor. Date policies get a confirmed local-date target; meter targets are baseline + interval. */
function firstOccurrence(d: DB, e: PMEnrollment, p: PMPolicyDef): PMInstance {
  const a = d.assets.find((x) => x.id === e.assetId)!;
  const seq = e.nextSequence;
  const baseDay = localDay(e.baselineDate ?? nowISO());
  const day = p.date ? addInterval(baseDay, p.date.every, p.date.unit) : undefined;
  const meter = p.meter && e.baselineMeter != null ? Math.round((e.baselineMeter + p.meter.every) * 10) / 10 : undefined;
  const inst: PMInstance = {
    id: `PMI-${a.id}-${e.id.slice(3)}-${seq}`, scheduleId: `PMS-${a.id}`, assetId: a.id, policyId: d.pmPolicies.find((x) => x.typeId === a.typeId)?.id ?? 'PM-GPU-A',
    dueAt: day ? dayToInstant(day) : new Date(nowMs() + 30 * DAY).toISOString(), status: 'Scheduled', enrollmentId: e.id, sequence: seq, boundPolicyId: p.id, dueBasis: day ? 'date' : 'estimate',
    dateTargetAt: day ? dayToInstant(day) : undefined, targetMeter: meter, meterUnit: p.meter?.unit, version: 1,
  };
  d.pmInstances.push(inst);
  e.nextSequence = seq + 1;
  return inst;
}

export function executePm(user: User, pv: ActionPreviewRecord, via: AuditEntry['via']): Receipt {
  const p = pv.params;
  const ids: ID[] = [];
  return store.transact(user, via, (d, audit0) => {
    const audit: typeof audit0 = (x) => { audit0({ outcome: 'success', ...x }); ids.push(`AUD-${String(d.counters.AUD ?? 0).padStart(6, '0')}`); };
    let resultRef = '';
    let message = '';
    const inst = pv.target.kind === 'pmInstance' ? d.pmInstances.find((x) => x.id === pv.target.id) : undefined;
    const asset = pv.target.kind === 'asset' ? d.assets.find((x) => x.id === pv.target.id) : inst ? d.assets.find((x) => x.id === inst.assetId) : undefined;
    switch (pv.actionType) {
      case 'pm_create_policy_draft': {
        const pol = policyFromParams(d, user, p);
        d.pmDefs.push(pol);
        audit({ action: 'PM policy draft saved', entity: 'pmPolicy', entityId: pol.id, detail: `${pol.name}. Source ${pol.sourceDoc} rev ${pol.sourceRevision} ${pol.sourceSection}`, after: 'Draft' });
        resultRef = pol.id; message = `${pol.id} saved as Draft. Submit it for approval when the source is verified.`;
        break;
      }
      case 'pm_submit_policy': {
        const pol = policyOf(d, pv.target.id)!;
        pol.state = 'Pending approval'; pol.version++; pol.history.push({ at: nowISO(), by: user.id, text: 'Submitted for approval' });
        notify(d, 'maint_manager', undefined, `PM policy awaiting approval: ${policyLabel(pol)}`, `${pol.name} was submitted by ${userName(d, user.id)}.`, { kind: 'asset', id: 'n/a' }, `pmpol:${pol.id}`, 'info');
        audit({ action: 'PM policy submitted', entity: 'pmPolicy', entityId: pol.id, detail: pol.name, before: 'Draft', after: 'Pending approval' });
        resultRef = pol.id; message = `${policyLabel(pol)} is awaiting approval by a maintenance manager.`;
        break;
      }
      case 'pm_review_policy': {
        const pol = policyOf(d, pv.target.id)!;
        const approve = p.decision !== 'Reject';
        if (approve) {
          const prior = d.pmDefs.filter((x) => x.code === pol.code && x.state === 'Approved' && x.id !== pol.id);
          for (const x of prior) { x.state = 'Superseded'; x.effectiveTo = nowISO(); x.version++; x.history.push({ at: nowISO(), by: user.id, text: `Superseded by ${policyLabel(pol)}` }); }
          pol.state = 'Approved'; pol.approverId = user.id; pol.effectiveFrom = nowISO(); pol.reviewNote = String(p.note ?? '') || undefined;
          pushRun(d, { ruleId: 'AR-23', key: `pm-policy:${pol.id}`, outcome: 'Evaluated', detail: `${policyLabel(pol)} effective. Open occurrences keep their bound revision; no history rewritten.` });
        } else { pol.state = 'Rejected'; pol.approverId = user.id; pol.reviewNote = String(p.note); }
        pol.version++; pol.history.push({ at: nowISO(), by: user.id, text: approve ? 'Approved' : `Rejected: ${p.note}` });
        audit({ action: approve ? 'PM policy approved' : 'PM policy rejected', entity: 'pmPolicy', entityId: pol.id, detail: String(p.note ?? ''), before: 'Pending approval', after: pol.state });
        resultRef = pol.id; message = approve ? `${policyLabel(pol)} is Approved and effective. It can now be used for new enrollments.` : `${policyLabel(pol)} rejected.`;
        break;
      }
      case 'pm_confirm_enrollment': {
        const pol = policyOf(d, String(p.policyId))!;
        const direct = can(user.role, 'pm.enroll');
        const bm = p.baselineMeter == null || p.baselineMeter === '' ? asset!.meterHours : Number(p.baselineMeter);
        const e: PMEnrollment = { id: nextId(d, 'EN'), assetId: asset!.id, policyId: pol.id, state: direct ? 'Active' : 'Pending approval', baselineDate: p.baselineDate ? dayToInstant(String(p.baselineDate)) : undefined,
          baselineMeter: pol.meter && bm != null ? bm : undefined, baselineSource: `Entered by ${user.name}${pol.meter ? ' with latest accepted reading' : ''}`, nextSequence: 1, effectiveFrom: nowISO(), proposedBy: user.id, approvedBy: direct ? user.id : undefined, version: 1 };
        d.pmEnrollments.push(e);
        let occ: PMInstance | undefined;
        if (direct) occ = firstOccurrence(d, e, pol);
        syncExceptions(d);
        audit({ action: direct ? 'PM enrollment created' : 'PM enrollment proposed', entity: 'pmEnrollment', entityId: e.id, detail: `${asset!.id} in ${policyLabel(pol)}${occ ? `; first occurrence ${occ.id}` : ''}`, after: e.state });
        resultRef = e.id; message = direct ? `${asset!.id} enrolled in ${policyLabel(pol)}. First occurrence ${occ!.id} targets ${fmtDay(ms(occ!.dueAt))}.` : `Proposal ${e.id} awaits maintenance manager approval.`;
        break;
      }
      case 'pm_approve_enrollment': {
        const e = enrollmentOf(d, pv.target.id)!;
        const pol = policyOf(d, e.policyId)!;
        e.state = 'Active'; e.approvedBy = user.id; e.version++;
        const occ = firstOccurrence(d, e, pol);
        syncExceptions(d);
        audit({ action: 'PM enrollment approved', entity: 'pmEnrollment', entityId: e.id, detail: `${e.assetId} in ${policyLabel(pol)}; occurrence ${occ.id}`, before: 'Pending approval', after: 'Active' });
        resultRef = e.id; message = `${e.id} is Active. First occurrence ${occ.id}.`;
        break;
      }
      case 'pm_transition_enrollment': {
        const e = enrollmentOf(d, pv.target.id)!;
        const next = policyOf(d, String(p.policyId))!;
        const before = e.policyId;
        e.policyId = next.id; e.version++;
        const open = d.pmInstances.find((i) => i.enrollmentId === e.id && i.status === 'Scheduled');
        if (p.rebindOpen && open) { open.boundPolicyId = next.id; open.version = (open.version ?? 1) + 1; }
        audit({ action: 'PM enrollment transitioned', entity: 'pmEnrollment', entityId: e.id, detail: `${policyOf(d, before) ? policyLabel(policyOf(d, before)!) : before} → ${policyLabel(next)}. ${p.rebindOpen ? `Open occurrence ${open?.id} re-bound by decision` : 'Open occurrence keeps its bound revision'}. Reason: ${p.reason}`, before, after: next.id });
        resultRef = e.id; message = `${e.id} now follows ${policyLabel(next)} for future occurrences${p.rebindOpen ? ' and the open one' : ''}.`;
        break;
      }
      case 'pm_create_job_draft': {
        const r = ensureJob(d, user, inst!, undefined, 'UI', 'AR-23');
        if (!r.wo || !r.created) throw new ActionError('duplicate_action', `${r.wo?.id ?? 'A job'} already covers ${inst!.id}.`);
        audit({ action: 'PM job drafted', entity: 'workOrder', entityId: r.wo.id, detail: `Preventive draft for ${inst!.id} on ${inst!.assetId}. Due target unchanged.`, after: 'Draft' });
        resultRef = r.wo.id; message = `${r.wo.id} drafted for ${inst!.id}. It needs planning and assignment; availability is unchanged.`;
        break;
      }
      case 'pm_plan_slot': {
        const day = String(p.slotDay);
        const hours = Number(p.hours ?? 4);
        const direct = can(user.role, 'assignment.approve');
        for (const old of d.pmProposals.filter((x) => x.occurrenceId === inst!.id && ['Awaiting approval', 'Confirmed'].includes(x.status))) old.status = 'Superseded';
        const start = new Date(dayStartFromIso(day) + 8 * HOUR).toISOString();
        const pr = { id: nextId(d, 'PSP'), occurrenceId: inst!.id, slotStart: start, hours, technicianId: p.technicianId ? String(p.technicianId) : undefined, reason: String(p.reason ?? 'Planner proposal'), dueAt: inst!.dueAt,
          pastDue: day > localDay(inst!.dueAt) && inst!.dueBasis !== 'estimate', status: (direct ? 'Confirmed' : 'Awaiting approval') as 'Confirmed', createdBy: user.id, createdAt: nowISO(), decidedBy: direct ? user.id : undefined };
        d.pmProposals.push(pr);
        inst!.plannedSlot = { start, hours, technicianId: pr.technicianId, proposalId: pr.id, status: direct ? 'Confirmed' : 'Awaiting approval' };
        inst!.version = (inst!.version ?? 1) + 1;
        if (!direct) notify(d, 'supervisor', asset!.siteId, `Slot proposal awaiting approval: ${inst!.id}`, `${userName(d, user.id)} proposed ${day} for ${inst!.id} (${asset!.id}).`, { kind: 'pmInstance', id: inst!.id }, `pm:slot:${pr.id}`, 'info');
        pushRun(d, { ruleId: 'AR-23', key: `pm-slot:${pr.id}`, occurrenceId: inst!.id, outcome: 'Evaluated', detail: `Slot ${day} ${direct ? 'confirmed' : 'proposed'}${pr.pastDue ? ' AFTER the due day; due target unchanged and overdue not hidden' : ''}.` });
        audit({ action: direct ? 'PM slot confirmed' : 'PM slot proposed', entity: 'pmInstance', entityId: inst!.id, detail: `${day}, ${hours} h${pr.technicianId ? `, ${userName(d, pr.technicianId)}` : ''}. Due target unchanged${pr.pastDue ? ' (slot after due)' : ''}.`, after: pr.status });
        resultRef = pr.id; message = direct ? `Slot ${day} confirmed for ${inst!.id}. The due target is unchanged.` : `Proposal ${pr.id} awaits supervisor approval.`;
        break;
      }
      case 'pm_decide_slot': {
        const pr = d.pmProposals.find((x) => x.id === pv.target.id)!;
        const o = d.pmInstances.find((i) => i.id === pr.occurrenceId)!;
        pr.status = p.decision === 'Reject' ? 'Rejected' : 'Confirmed'; pr.decidedBy = user.id;
        if (pr.status === 'Confirmed') o.plannedSlot = { start: pr.slotStart, hours: pr.hours, technicianId: pr.technicianId, proposalId: pr.id, status: 'Confirmed' };
        else o.plannedSlot = undefined;
        o.version = (o.version ?? 1) + 1;
        audit({ action: `PM slot ${pr.status.toLowerCase()}`, entity: 'pmInstance', entityId: o.id, detail: `Proposal ${pr.id}. Due target unchanged.`, after: pr.status });
        resultRef = pr.id; message = `Proposal ${pr.id} ${pr.status.toLowerCase()}.`;
        break;
      }
      case 'pm_acknowledge': {
        inst!.ackBy = user.id; inst!.ackAt = nowISO(); inst!.version = (inst!.version ?? 1) + 1;
        audit({ action: 'PM item acknowledged', entity: 'pmInstance', entityId: inst!.id, detail: `${dueState(inst!)}. Status and due date unchanged.`, before: 'Unacknowledged', after: 'Acknowledged' });
        resultRef = inst!.id; message = `${inst!.id} acknowledged. It stays ${dueState(inst!).toLowerCase()} until completed.`;
        break;
      }
      case 'pm_request_followup': {
        const owner = d.users.find((u) => u.id === String(p.ownerUserId))!;
        const fu = { id: nextId(d, 'FU'), exceptionKey: `PM:${inst!.id}`, target: { kind: 'pmInstance' as const, id: inst!.id }, ownerUserId: owner.id, note: String(p.note), dueAt: new Date(nowMs() + 8 * HOUR).toISOString(), status: 'Open' as const, createdBy: user.id, createdAt: nowISO() };
        d.followUps.push(fu);
        notify(d, owner.role, asset!.siteId, `PM follow-up: ${inst!.id}`, `${userName(d, user.id)} asked ${owner.name}: ${fu.note}`, { kind: 'pmInstance', id: inst!.id }, `pm:fu:${fu.id}`, 'info');
        audit({ action: 'PM follow-up requested', entity: 'followUp', entityId: fu.id, detail: `${inst!.id}: ${fu.note}. Occurrence status not reset.`, after: 'Open' });
        resultRef = fu.id; message = `Follow-up ${fu.id} created for ${owner.name}.`;
        break;
      }
      case 'pm_request_deferral': {
        const ex: PMException = { id: nextId(d, 'PXE'), key: `pmx:deferral:${inst!.id}:${d.counters.PXE}`, kind: 'Deferral request', severity: 'High', assetId: inst!.assetId, occurrenceId: inst!.id, policyId: inst!.boundPolicyId,
          detail: `Deferral requested for ${inst!.id}: ${p.reason}`, facts: [`Requested by ${userName(d, user.id)}`, `Current due ${fmtDay(ms(inst!.dueAt))} (${dueState(inst!)})`], nextStep: 'Maintenance manager decides; any interval change goes through the policy process.', detectedAt: nowISO(), status: 'Open', ownerUserId: 'U-MM', requestedBy: user.id };
        d.pmExceptions.push(ex);
        notify(d, 'maint_manager', asset!.siteId, `Deferral requested: ${inst!.id}`, ex.detail, { kind: 'pmInstance', id: inst!.id }, `pm:defer:${ex.id}`, 'warning');
        audit({ action: 'PM deferral requested', entity: 'pmInstance', entityId: inst!.id, detail: `${p.reason}. Due target unchanged.`, after: 'Pending decision' });
        resultRef = ex.id; message = `Deferral request ${ex.id} routed to the maintenance manager. ${inst!.id} is unchanged.`;
        break;
      }
      case 'pm_decide_deferral': {
        const ex = d.pmExceptions.find((x) => x.id === pv.target.id)!;
        ex.status = 'Resolved'; ex.decision = p.decision === 'Reject' ? `Rejected${p.note ? `: ${p.note}` : ''}` : `Routed to policy change process: ${p.note}`;
        audit({ action: 'PM deferral decided', entity: 'pmException', entityId: ex.id, detail: `${ex.decision}. Occurrence ${ex.occurrenceId} due target unchanged.`, after: ex.decision });
        resultRef = ex.id; message = `${ex.id}: ${ex.decision}`;
        break;
      }
      case 'pm_ack_exception': {
        const ex = d.pmExceptions.find((x) => x.id === pv.target.id)!;
        ex.status = 'Acknowledged'; ex.ownerUserId = ex.ownerUserId ?? user.id;
        audit({ action: 'PM exception acknowledged', entity: 'pmException', entityId: ex.id, detail: `${ex.kind}: ${ex.detail}`, before: 'Open', after: 'Acknowledged' });
        resultRef = ex.id; message = `${ex.id} acknowledged. It remains until the condition is resolved at the source.`;
        break;
      }
      case 'pm_parts_inquiry': {
        const part = d.parts.find((x) => x.compatibleTypes.includes(asset!.typeId))!;
        const pi = { id: nextId(d, 'PI'), incidentId: inst!.id, workOrderId: inst!.workOrderId, partId: part.id, siteId: asset!.siteId, note: String(p.note ?? `Upcoming PM ${inst!.id}: confirm stock for ${part.name}`), status: 'Draft for stores' as const, createdBy: user.id, createdAt: nowISO() };
        d.partsInquiries.push(pi);
        notify(d, 'storekeeper', asset!.siteId, `PM parts inquiry: ${inst!.id}`, pi.note, { kind: 'pmInstance', id: inst!.id }, `pm:pi:${pi.id}`, 'info');
        audit({ action: 'PM parts inquiry drafted', entity: 'pmInstance', entityId: inst!.id, detail: `${part.partNumber}. No stock reserved, issued or bought.`, after: 'Draft for stores' });
        resultRef = pi.id; message = `Inquiry ${pi.id} drafted for stores. No stock was reserved or purchased.`;
        break;
      }
    }
    d.idempotency[`preview:${pv.id}`] = { at: nowISO(), resultRef };
    const x = d.previews.find((y) => y.id === pv.id)!;
    x.status = 'Executed'; x.resultRef = resultRef;
    return { previewId: pv.id, actionType: pv.actionType, resultRef, message, auditIds: ids, replayed: false };
  });
}

// ======================= direct services =======================
export interface PmEventResult { duplicate: boolean; observation: string; outcome: string; qualified: ID[]; jobs: ID[]; held?: string[] }
/** Accepted meter observation → deterministic threshold evaluation. Replays and second conditions never add a job, occurrence or notification (AC14, AC15). */
export function processMeterEvent(user: User, ev: { assetId: ID; value: number; unit?: string; measuredAt?: string; sourceRef: string; source?: 'Fleet telemetry' | 'Manual' }, via: AuditEntry['via'] = 'UI'): PmEventResult {
  const db0 = store.get();
  const a0 = db0.assets.find((x) => x.id === ev.assetId);
  if (!a0) throw new ActionError('not_found', `Asset ${ev.assetId} not found.`);
  if (!inScope(user, db0, a0.siteId) || user.role === 'customer') throw new ActionError('unauthorized', `Asset ${ev.assetId} is outside your authorized scope.`);
  const meter = modelOf(db0, a0)?.meters.find((m) => m.primary);
  if (!meter) throw new ActionError('validation', `${a0.id} has no primary meter.`);
  const measuredAt = ev.measuredAt ?? nowISO();
  const key = `pm-meter:${ev.sourceRef}`;
  const out = submitMeterObservation(user, { assetId: a0.id, meterId: meter.id, value: ev.value, unit: ev.unit ?? meter.unit ?? 'h', measuredAt, source: ev.source ?? 'Manual', sourceRef: ev.sourceRef }, via);
  if (out.outcome === 'Duplicate') {
    store.meta(user, via, (d) => { pushRun(d, { ruleId: 'AR-24', key, eventId: ev.sourceRef, outcome: 'No-op (duplicate)', detail: `Replay of ${ev.sourceRef} (${out.id}). No occurrence, job or notification added.` }); });
    return { duplicate: true, observation: out.id, outcome: 'Duplicate', qualified: [], jobs: [] };
  }
  if (out.outcome === 'Held for review' || out.outcome === 'Rejected') {
    store.transact(user, via, (d, audit) => {
      pushRun(d, { ruleId: 'AR-24', key, eventId: ev.sourceRef, outcome: 'Held for review', detail: `${out.outcome}: ${out.reasons.join(' ')} No due target was invented; any valid calendar trigger stays in force.` });
      syncExceptions(d);
      audit({ action: 'PM meter evaluation held', entity: 'asset', entityId: a0.id, detail: `${ev.value} ${ev.unit ?? ''}: ${out.reasons.join(' ')}`, outcome: 'rejected' });
    });
    return { duplicate: false, observation: out.id, outcome: out.outcome, qualified: [], jobs: [], held: out.reasons };
  }
  return store.transact(user, via, (d, audit) => {
    const qualified: ID[] = []; const jobs: ID[] = [];
    const a = d.assets.find((x) => x.id === a0.id)!;
    for (const e of d.pmEnrollments.filter((x) => x.assetId === a.id && x.state === 'Active')) {
      const p = policyOf(d, e.policyId);
      if (!p?.meter) continue;
      const inst = d.pmInstances.find((i) => i.enrollmentId === e.id && i.status === 'Scheduled');
      if (!inst || inst.targetMeter == null || inst.qualifiedAt) continue;
      if (ev.value < inst.targetMeter) continue;
      if (inst.needsData && inst.dueBasis !== 'date') continue;
      inst.qualifiedAt = new Date(measuredAt).toISOString(); inst.qualifyingObsId = out.id;
      const dateT = inst.dateTargetAt && ms(inst.dateTargetAt) < ms(measuredAt) ? inst.dateTargetAt : undefined;
      if (!dateT) { inst.dueAt = inst.qualifiedAt; inst.dueBasis = 'meter'; }
      inst.version = (inst.version ?? 1) + 1;
      qualified.push(inst.id);
      pushRun(d, { ruleId: 'AR-24', key: `pm-qualify:${inst.id}`, eventId: ev.sourceRef, occurrenceId: inst.id, outcome: 'Qualified', detail: `${ev.value} ${meter.unit} reached target ${inst.targetMeter}. First qualifying accepted observation ${out.id} at ${measuredAt}; exact crossing time between the previous and this reading is unknown.` });
      notify(d, 'planner', a.siteId, `PM due: ${inst.id}`, `${a.id} reached its meter target (${ev.value} of ${inst.targetMeter} ${meter.unit}). Due today.`, { kind: 'pmInstance', id: inst.id }, `pm:due:${inst.id}`, 'warning', 'AR-24');
      const r = ensureJob(d, user, inst, ev.sourceRef, 'Automation', 'AR-24');
      if (r.wo && r.created) jobs.push(r.wo.id);
      audit({ action: 'PM meter threshold reached', entity: 'pmInstance', entityId: inst.id, detail: `${a.id} ${ev.value} ${meter.unit} ≥ target ${inst.targetMeter}${r.created ? `; ${r.wo!.id} drafted once` : ''}. Asset availability unchanged.`, after: 'Due today' });
    }
    if (!qualified.length) pushRun(d, { ruleId: 'AR-24', key, eventId: ev.sourceRef, outcome: 'Evaluated', detail: `${a.id} reading ${ev.value} ${meter.unit} accepted; no PM threshold reached.` });
    return { duplicate: false, observation: out.id, outcome: out.outcome, qualified, jobs };
  });
}

export interface EvalSummary { evaluated: number; jobsDrafted: ID[]; notified: number; noOps: number; exceptionsRaised: number; exceptionsResolved: number }
/** Daily evaluation (simulated scheduler): job drafts for confirmed due/overdue occurrences, staged one-time notifications, exception sync. */
export function runPmEvaluation(user: User, via: AuditEntry['via'] = 'UI'): EvalSummary {
  if (!can(user.role, 'pm.evaluate')) throw new ActionError('unauthorized', `${ROLES[user.role].label} cannot run the PM evaluation. Requires ${roleLabels('pm.evaluate')}.`);
  return store.transact(user, via, (d, audit) => {
    const s: EvalSummary = { evaluated: 0, jobsDrafted: [], notified: 0, noOps: 0, exceptionsRaised: 0, exceptionsResolved: 0 };
    const today = riyadhDayStart(nowMs());
    for (const inst of d.pmInstances.filter((i) => i.status === 'Scheduled' && i.enrollmentId)) {
      s.evaluated++;
      const st = dueState(inst);
      const a = d.assets.find((x) => x.id === inst.assetId)!;
      if (st === 'Due today' || st === 'Overdue') {
        const r = ensureJob(d, user, inst, `eval:${isoDay(nowMs())}`, 'Automation', 'AR-23');
        if (r.created) s.jobsDrafted.push(r.wo!.id); else s.noOps++;
        const days = Math.round((today - riyadhDayStart(ms(inst.dueAt))) / DAY);
        const stages: [string, boolean, User['role'], string][] = [
          ['due', st === 'Due today', 'supervisor', `PM due today: ${inst.id}`],
          ['overdue', st === 'Overdue', 'supervisor', `PM overdue: ${inst.id}`],
          ['overdue3', st === 'Overdue' && days >= 3, 'maint_manager', `PM overdue ${days} days: ${inst.id}`],
        ];
        for (const [stage, on, role, title] of stages) if (on) {
          const id = notify(d, role, a.siteId, title, `${a.id} · ${policyOf(d, inst.boundPolicyId)?.code ?? 'PM'} · due ${fmtDay(ms(inst.dueAt))}. Required target unchanged; ${st === 'Overdue' ? 'it stays overdue until a verified completion' : 'plan the service today'}.`, { kind: 'pmInstance', id: inst.id }, `pm:${inst.id}:${stage}`, stage === 'due' ? 'warning' : 'critical', 'AR-25');
          if (id) { s.notified++; pushRun(d, { ruleId: 'AR-25', key: `pm:${inst.id}:${stage}`, occurrenceId: inst.id, outcome: 'Notified', detail: `${title} → ${role} (in-app, once per stage).` }); }
        }
      }
    }
    const ex = syncExceptions(d);
    s.exceptionsRaised = ex.raised; s.exceptionsResolved = ex.resolved;
    pushRun(d, { ruleId: 'AR-23', key: `pm-eval:${isoDay(nowMs())}#${d.pmRuns.length + 1}`, outcome: 'Evaluated', detail: `Evaluated ${s.evaluated} open occurrence(s): ${s.jobsDrafted.length} job draft(s), ${s.notified} notification(s), ${s.noOps} no-op(s), ${ex.raised} exception(s) raised. Simulated scheduler (demo clock).` });
    audit({ action: 'PM evaluation run', entity: 'system', entityId: 'pm-evaluation', detail: `Jobs ${s.jobsDrafted.join(', ') || 'none'}; notifications ${s.notified}; no-ops ${s.noOps}.` });
    return s;
  });
}

export interface CompletionInput { occurrenceId: ID; actualAt?: string; actualMeter?: number; verification?: string; eventId?: string }
export interface CompletionResult { completionId: ID; replayed: boolean; nextOccurrenceId?: ID; onTime: boolean; lateDays: number; note: string; review?: string }
/**
 * Verified completion (demo fixture until M05/M08). Needs a verification reference and a linked job.
 * It completes the occurrence and derives ONE next occurrence. It never touches availability or releases equipment.
 */
export function recordVerifiedCompletion(user: User, c: CompletionInput, via: AuditEntry['via'] = 'UI'): CompletionResult {
  const db = store.get();
  const inst = db.pmInstances.find((i) => i.id === c.occurrenceId);
  const fail = (code: 'unauthorized' | 'validation' | 'not_found', msg: string): never => {
    const err = new ActionError(code, msg);
    store.meta(user, via, (_d, audit) => audit({ action: 'PM completion rejected', entity: 'pmInstance', entityId: c.occurrenceId, detail: msg, outcome: 'rejected' }));
    throw err;
  };
  if (!can(user.role, 'pm.completion.record')) fail('unauthorized', `${ROLES[user.role].label} cannot record a verified completion. Requires ${roleLabels('pm.completion.record')}. Completion needs the approved downstream process; technician completion alone is not enough.`);
  if (!inst) return fail('not_found', `Occurrence ${c.occurrenceId} not found.`);
  const asset = db.assets.find((a) => a.id === inst.assetId)!;
  if (!inScope(user, db, asset.siteId)) fail('unauthorized', `${asset.id} is outside your site scope.`);
  const key = `pm-done:${inst.id}:${c.eventId ?? c.verification}`;
  const prior = db.pmCompletions.find((x) => x.occurrenceId === inst.id);
  if (inst.status === 'Completed' && prior) {
    store.meta(user, via, (d) => { pushRun(d, { ruleId: 'AR-26', key, eventId: c.eventId, occurrenceId: inst.id, outcome: 'No-op (duplicate)', detail: `Replay: ${inst.id} already completed (${prior.id}). No new occurrence or history change.` }); });
    return { completionId: prior.id, replayed: true, nextOccurrenceId: prior.nextOccurrenceId, onTime: prior.onTime, lateDays: prior.lateDays, note: prior.nextNote };
  }
  if (!c.verification || !/^(QV|QD)-/.test(c.verification)) fail('validation', 'Completion needs a verification reference from the accepted M08 review (QD-…; QV-… on legacy records). A technician submission, a reminder click or an AI request cannot complete a PM or release equipment (M08 releases; PM completion does not).');
  const job = jobFor(db, inst);
  if (!job || job.status === 'Cancelled') fail('validation', `No linked job evidence for ${inst.id}. Draft or link the PM job first.`);
  if (inst.needsData && inst.dueBasis !== 'date' && c.actualMeter == null) { /* allowed: handled below as review */ }
  return store.transact(user, via, (d, audit): CompletionResult => {
    const i = d.pmInstances.find((x) => x.id === inst.id)!;
    const e = enrollmentOf(d, i.enrollmentId)!;
    const p = policyOf(d, i.boundPolicyId)!;
    const actualAt = c.actualAt ?? nowISO();
    const late = localDay(actualAt) > localDay(i.dueAt);
    const lateDays = late ? Math.max(1, daysBetween(i.dueAt, actualAt)) : 0;
    const prevDay = localDay(i.dateTargetAt ?? i.dueAt);
    const nt = nextTarget(p, { day: prevDay, meter: i.targetMeter }, { day: localDay(actualAt), meter: c.actualMeter });
    const cid = nextId(d, 'PCM');
    i.status = 'Completed'; i.completedAt = actualAt; i.completionId = cid; i.version = (i.version ?? 1) + 1;
    let nextId_: ID | undefined;
    const seq = (i.sequence ?? e.nextSequence) + 1;
    if (!d.pmInstances.some((x) => x.enrollmentId === e.id && x.sequence === seq)) {
      const day = nt.day;
      const a = d.assets.find((x) => x.id === i.assetId)!;
      const next: PMInstance = {
        id: `PMI-${i.assetId}-${e.id.slice(3)}-${seq}`, scheduleId: i.scheduleId, assetId: i.assetId, policyId: i.policyId, dueAt: day ? dayToInstant(day) : new Date(nowMs() + 30 * DAY).toISOString(), status: 'Scheduled',
        enrollmentId: e.id, sequence: seq, boundPolicyId: i.boundPolicyId, dueBasis: day ? 'date' : 'estimate', dateTargetAt: day ? dayToInstant(day) : undefined, targetMeter: nt.meter, meterUnit: p.meter?.unit, version: 1,
        needsData: nt.review ? `Next meter target not calculated: ${nt.review}. Review required; nothing was guessed.` : undefined,
      };
      d.pmInstances.push(next); nextId_ = next.id; e.nextSequence = Math.max(e.nextSequence, seq + 1);
      if (nt.review) d.pmExceptions.push({ id: nextId(d, 'PXE'), key: `pmx:nextreview:${next.id}`, kind: 'Missing baseline', severity: 'High', assetId: a.id, occurrenceId: next.id, policyId: p.id, detail: `Completion of ${i.id} lacked ${nt.review}. The next meter target is not set.`, facts: [nt.note], nextStep: 'Provide the verified completion meter reading through the authorized correction path.', detectedAt: nowISO(), status: 'Open', ownerUserId: 'U-MM' });
    }
    if (nt.missed > 0) d.pmExceptions.push({ id: nextId(d, 'PXE'), key: `pmx:missed:${i.id}`, kind: 'Missed occurrences', severity: 'Medium', assetId: i.assetId, occurrenceId: i.id, policyId: p.id, detail: `Fixed cadence skipped ${nt.missed} period(s) before this late completion. One next occurrence was created; no burst of jobs.`, facts: [`Original due ${fmtDay(ms(i.dueAt))}`, `Actual ${fmtDay(ms(actualAt))}`], nextStep: 'Review whether catch-up service is approved by policy.', detectedAt: nowISO(), status: 'Open', ownerUserId: 'U-MM' });
    e.lastServiceAt = actualAt; if (c.actualMeter != null) e.baselineMeter = c.actualMeter; e.version++;
    d.pmCompletions.push({ id: cid, occurrenceId: i.id, key, enrollmentId: e.id, jobId: job!.id, actualAt, actualMeter: c.actualMeter, policyId: p.id, dueAt: i.dueAt, onTime: !late, lateDays, nextOccurrenceId: nextId_, nextNote: nt.note,
      verification: c.verification!, source: 'Demo fixture (simulated verified event)', recordedBy: user.id, recordedAt: nowISO() });
    d.serviceRecords.push({ id: `SR-P${String(d.pmCompletions.length).padStart(3, '0')}`, assetId: i.assetId, siteId: asset.siteId, kind: 'Preventive', summary: `PM ${i.id} completed (${late ? `${lateDays} d late` : 'on time'}); simulated verified event ${c.verification}`, startedAt: actualAt, completedAt: actualAt, technicianId: job!.assignedTechnicianId ?? d.technicians.find((t) => t.siteId === asset.siteId)?.id ?? 'T-01' });
    i.serviceRecordId = `SR-P${String(d.pmCompletions.length).padStart(3, '0')}`;
    pushRun(d, { ruleId: 'AR-26', key, eventId: c.eventId, occurrenceId: i.id, outcome: 'Completed', detail: `${i.id} completed ${late ? `${lateDays} d late` : 'on time'}; next ${nextId_ ?? 'not created'}. ${nt.note}` });
    syncExceptions(d);
    audit({ action: 'PM completion recorded (simulated verification)', entity: 'pmInstance', entityId: i.id, detail: `Verification ${c.verification}; ${late ? `late by ${lateDays} d (original due kept)` : 'on time'}. ${nt.note} Asset availability unchanged; release remains M08.`, before: 'Scheduled', after: 'Completed' });
    return { completionId: cid, replayed: false, nextOccurrenceId: nextId_, onTime: !late, lateDays, note: nt.note, review: nt.review };
  });
}

/** Failure injection used by the demo panel: wrong unit, rollback and stale readings go through the same M02 validation. */
export function demoMeterScenario(user: User, kind: 'wrong_unit' | 'rollback' | 'future', assetId: ID) {
  const a = store.get().assets.find((x) => x.id === assetId)!;
  const base = a.meterHours ?? 0;
  const ref = `demo-${kind}-${assetId}-${store.get().dataVersion}`;
  if (kind === 'wrong_unit') return processMeterEvent(user, { assetId, value: base + 1, unit: 'km', sourceRef: ref, source: 'Manual' });
  if (kind === 'rollback') return processMeterEvent(user, { assetId, value: Math.max(0, base - 120), sourceRef: ref, source: 'Manual' });
  return processMeterEvent(user, { assetId, value: base + 1, measuredAt: new Date(nowMs() + 6 * HOUR).toISOString(), sourceRef: ref, source: 'Manual' });
}

export { occurrences };
