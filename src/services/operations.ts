/**
 * Domain services: the ONLY place that changes operational records. UI buttons,
 * MCP commit tools and automation all call these functions.
 *
 * Action flow (M01 §11): preview → human confirmation → commit. A preview is a
 * persisted record (ID, expiry, target version, data version) that never
 * executes anything. A commit re-checks role, scope, record version and
 * duplicates, then executes in one transaction with an audit receipt. Failures
 * never show success and never change equipment status.
 */
import { HOUR, MIN, fmtDuration, ms, nowISO, nowMs } from '../domain/clock';
import { candidatesFor, ownerFor } from '../domain/metrics';
import { assertSite, can, inScope, PermissionError, ROLES, rolesWith, type Permission, activeAccount } from '../domain/rbac';
import type {
  ActionPreviewRecord, ActionType, AssignmentProposal, AuditEntry, DB, ExceptionState, Fault, FollowUp, ID, RecordRef, TelemetryEvent, User, WorkOrder,
} from '../domain/types';
import { isOpen } from '../domain/workflow';
import { nextId, store } from '../data/store';
import { ActionError, toActionError } from './errors';
import { findException, type DraftSpec, type ExceptionItem } from './exceptions';
import { EQUIPMENT_ACTION_LABEL, equipmentTargetVersion, evaluateEquipment, executeEquipment, isEquipmentAction } from './equipment';
import { evaluateIncident, executeIncident, INCIDENT_ACTION_LABEL, incidentTargetVersion, isIncidentAction } from './incidents';
import { evaluatePm, executePm, isPmAction, PM_ACTION_LABEL, pmTargetVersion } from './pm';
import { evaluateWo, executeWo, isWoAction, WO_ACTION_LABEL, woTargetVersion } from './workorders';
import { evaluateQuality, executeQuality, HUMAN_ONLY, isQualityAction, Q_ACTION_LABEL, qualityTargetVersion } from './quality';
import { CM_ACTION_LABEL, CM_HUMAN_ONLY, customerTargetVersion, evaluateCustomer, executeCustomer, isCustomerAction } from './customers';
import { PORTAL_ACTION_LABEL, PORTAL_HUMAN_ONLY, evaluatePortal, executePortal, isPortalAction, portalTargetVersion } from './portal';
import { AUTO_ACTION_LABEL, AUTO_HUMAN_ONLY, autoTargetVersion, evaluateAuto, executeAuto, isAutoAction } from './automation-rules';
import { INTEL_ACTION_LABEL, INTEL_HUMAN_ONLY, evaluateIntel, executeIntel, intelTargetVersion, isIntelAction } from './intelligence';
import { KB_ACTION_LABEL, KB_HUMAN_ONLY, evaluateKnowledge, executeKnowledge, isKnowledgeAction, knowledgeTargetVersion } from './knowledge';
import { REPORT_ACTION_LABEL, RPT_HUMAN_ONLY, evaluateReport, executeReport, isReportAction, reportTargetVersion } from './reporting';
import { RENTAL_ACTION_LABEL, RNT_HUMAN_ONLY, evaluateRental, executeRental, isRentalAction, rentalTargetVersion } from './rental';
import { evaluateInventory, executeInventory, INV_ACTION_LABEL, INV_HUMAN_ONLY, inventoryTargetVersion, isInventoryAction } from './inventory';
import { bookSlot, defaultSlot, evaluatePlan, executePlan, isPlanAction, PLAN_ACTION_LABEL, planTargetVersion } from './planning';

export const PREVIEW_TTL_MS = 10 * 60_000; // real time
export const ACTION_LABEL: Record<ActionType, string> = {
  acknowledge_exception: 'Acknowledge',
  assign_owner: 'Assign owner',
  dismiss_exception: 'Dismiss with reason',
  request_follow_up: 'Request follow-up',
  create_work_order_draft: 'Draft work order',
  submit_assignment_proposal: 'Propose technician',
  approve_assignment: 'Approve assignment',
  ...(INCIDENT_ACTION_LABEL as Record<string, string>),
  ...(PM_ACTION_LABEL as Record<string, string>),
  ...(WO_ACTION_LABEL as Record<string, string>),
  ...(PLAN_ACTION_LABEL as Record<string, string>),
  ...(Q_ACTION_LABEL as Record<string, string>),
  ...(INV_ACTION_LABEL as Record<string, string>),
  ...(CM_ACTION_LABEL as Record<string, string>),
  ...(PORTAL_ACTION_LABEL as Record<string, string>),
  ...(RENTAL_ACTION_LABEL as Record<string, string>),
  ...(REPORT_ACTION_LABEL as Record<string, string>),
  ...(KB_ACTION_LABEL as Record<string, string>),
  ...(INTEL_ACTION_LABEL as Record<string, string>),
  ...(AUTO_ACTION_LABEL as Record<string, string>),
  ...(EQUIPMENT_ACTION_LABEL as Record<Exclude<ActionType, 'acknowledge_exception' | 'assign_owner' | 'dismiss_exception' | 'request_follow_up' | 'create_work_order_draft' | 'submit_assignment_proposal' | 'approve_assignment'>, string>),
};
const PERM: Partial<Record<ActionType, Permission>> = {
  acknowledge_exception: 'exception.acknowledge',
  assign_owner: 'exception.assignOwner',
  dismiss_exception: 'exception.dismiss',
  request_follow_up: 'followup.request',
  create_work_order_draft: 'wo.createDraft',
  submit_assignment_proposal: 'assignment.propose',
  approve_assignment: 'assignment.approve',
};

export type PreviewTarget = ActionPreviewRecord['target'];
export interface PreviewInput {
  actionType: ActionType;
  target: PreviewTarget;
  params?: Record<string, unknown>;
}
export interface Receipt {
  previewId: ID;
  actionType: ActionType;
  resultRef: string;
  message: string;
  auditIds: ID[];
  replayed: boolean;
}

// ---------- helpers ----------
const roleLabels = (p: Permission) => rolesWith(p).map((r) => ROLES[r].label).join(', ');
const userName = (db: DB, id?: ID) => db.users.find((u) => u.id === id)?.name ?? id ?? '—';
const exState = (d: DB, key: string): ExceptionState => (d.exceptionState[key] ??= { key, status: 'New', version: 0 });

export function targetVersion(db: DB, t: PreviewTarget, actionType?: ActionType): string {
  if (actionType && isWoAction(actionType)) return woTargetVersion(db, t);
  if (actionType && isPlanAction(actionType)) return planTargetVersion(db, t);
  if (actionType && isQualityAction(actionType)) return qualityTargetVersion(db, t);
  if (actionType && isInventoryAction(actionType)) return inventoryTargetVersion(db, t);
  if (actionType && isCustomerAction(actionType)) return customerTargetVersion(db, t);
  if (actionType && isPortalAction(actionType)) return portalTargetVersion(db, t);
  if (actionType && isRentalAction(actionType)) return rentalTargetVersion(db, t);
  if (actionType && isReportAction(actionType)) return reportTargetVersion(db, t);
  if (actionType && isKnowledgeAction(actionType)) return knowledgeTargetVersion(db, t);
  if (actionType && isIntelAction(actionType)) return intelTargetVersion(db, t);
  if (actionType && isAutoAction(actionType)) return autoTargetVersion(db, t);
  if (['pmInstance', 'pmPolicy', 'pmEnrollment', 'pmProposal', 'pmException'].includes(t.kind)) return pmTargetVersion(db, t);
  if (t.kind === 'asset') return `${equipmentTargetVersion(db, t)}|pm${db.pmEnrollments.filter((e) => e.assetId === t.id).length}`;
  if (['fault', 'correlation', 'escalation', 'customerUpdate'].includes(t.kind)) return incidentTargetVersion(db, t);
  if (!['exception', 'workOrder', 'proposal'].includes(t.kind)) return equipmentTargetVersion(db, t);
  if (t.kind === 'exception') {
    const ex = findException(db, t.id);
    const a = ex?.assetId ? db.assets.find((x) => x.id === ex.assetId) : undefined;
    return `ex${db.exceptionState[t.id]?.version ?? 0}${a ? `|${a.id}v${a.version}` : ''}`;
  }
  if (t.kind === 'workOrder') return `wo${db.workOrders.find((w) => w.id === t.id)?.version ?? 'missing'}`;
  if (t.kind === 'proposal') {
    const p = db.proposals.find((x) => x.id === t.id);
    const w = db.workOrders.find((x) => x.id === p?.workOrderId);
    return `ap:${p?.status}|wo${w?.version}`;
  }
  return 'n/a';
}

export function duplicateJobFor(db: DB, d: DraftSpec): WorkOrder | undefined {
  return db.workOrders.find((w) => isOpen(w.status) && w.assetId === d.assetId && (
    (d.faultId && w.faultId === d.faultId) || (d.pmInstanceId && w.pmInstanceId === d.pmInstanceId) || (d.woType === 'Investigation' && w.type === 'Investigation')));
}

/** Pure evaluation used by both preview and commit, so the preview is exactly what will happen. */
export function evaluate(db: DB, user: User, input: PreviewInput) {
  if (isWoAction(input.actionType)) return { ...evaluateWo(db, user, input), ex: undefined as ExceptionItem | undefined };
  if (isPlanAction(input.actionType)) return { ...evaluatePlan(db, user, input), ex: undefined as ExceptionItem | undefined };
  if (isQualityAction(input.actionType)) return { ...evaluateQuality(db, user, input), ex: undefined as ExceptionItem | undefined };
  if (isInventoryAction(input.actionType)) return { ...evaluateInventory(db, user, input), ex: undefined as ExceptionItem | undefined };
  if (isCustomerAction(input.actionType)) return { ...evaluateCustomer(db, user, input), ex: undefined as ExceptionItem | undefined };
  if (isPortalAction(input.actionType)) return { ...evaluatePortal(db, user, input), ex: undefined as ExceptionItem | undefined };
  if (isRentalAction(input.actionType)) return { ...evaluateRental(db, user, input), ex: undefined as ExceptionItem | undefined };
  if (isReportAction(input.actionType)) return { ...evaluateReport(db, user, input), ex: undefined as ExceptionItem | undefined };
  if (isKnowledgeAction(input.actionType)) return { ...evaluateKnowledge(db, user, input), ex: undefined as ExceptionItem | undefined };
  if (isIntelAction(input.actionType)) return { ...evaluateIntel(db, user, input), ex: undefined as ExceptionItem | undefined };
  if (isAutoAction(input.actionType)) return { ...evaluateAuto(db, user, input), ex: undefined as ExceptionItem | undefined };
  if (isPmAction(input.actionType)) return { ...evaluatePm(db, user, input), ex: undefined as ExceptionItem | undefined };
  if (isIncidentAction(input.actionType)) return { ...evaluateIncident(db, user, input), ex: undefined as ExceptionItem | undefined };
  if (isEquipmentAction(input.actionType)) return { ...evaluateEquipment(db, user, input), ex: undefined as ExceptionItem | undefined };
  const p = input.params ?? {};
  const checks: ActionPreviewRecord['checks'] = [];
  const warnings: string[] = [];
  const changes: string[] = [];
  let perm = PERM[input.actionType]!;
  let siteId: ID | undefined;
  let ex: ExceptionItem | undefined;
  let wo: WorkOrder | undefined;
  let notFound: string | undefined;

  if (input.target.kind === 'exception') {
    ex = findException(db, input.target.id);
    if (!ex) notFound = `Exception ${input.target.id} is no longer active.`;
    siteId = ex?.siteId;
  } else if (input.target.kind === 'workOrder') {
    wo = db.workOrders.find((w) => w.id === input.target.id);
    if (!wo) notFound = `Work order ${input.target.id} does not exist.`;
    siteId = wo?.siteId;
  } else if (input.target.kind === 'proposal') {
    const ap = db.proposals.find((x) => x.id === input.target.id);
    wo = db.workOrders.find((w) => w.id === ap?.workOrderId);
    if (!ap || !wo) notFound = `Proposal ${input.target.id} does not exist.`;
    siteId = wo?.siteId;
  }

  if (!notFound) switch (input.actionType) {
    case 'acknowledge_exception': {
      checks.push({ label: 'Not already acknowledged', ok: ex!.status !== 'Acknowledged', detail: `Current status ${ex!.status}` });
      changes.push(`Queue status: ${ex!.status} → Acknowledged (by ${user.name})`);
      changes.push('No change to equipment status, incidents or work orders');
      if (ex!.priority === 'Critical') warnings.push('Critical items stay in the queue after acknowledgement until the underlying condition is resolved.');
      break;
    }
    case 'assign_owner': {
      const owner = db.users.find((u) => u.id === p.ownerUserId);
      checks.push({ label: 'Owner is an internal user', ok: !!owner && owner.role !== 'customer', detail: owner ? `${owner.name}, ${ROLES[owner.role].label}` : 'No owner selected' });
      checks.push({ label: 'Owner covers the site', ok: !!owner && (!siteId || owner.siteScope === 'all' || owner.siteScope.includes(siteId)), detail: siteId ? db.sites.find((x) => x.id === siteId)?.name : 'All sites' });
      changes.push(`Owner: ${userName(db, ex!.ownerUserId)} → ${owner?.name ?? '—'}`);
      break;
    }
    case 'dismiss_exception': {
      const reason = String(p.reason ?? '').trim();
      checks.push({ label: 'Item is non-critical and informational', ok: ex!.dismissible, detail: `${ex!.priority} ${ex!.category}. Only Low informational items can be dismissed.` });
      checks.push({ label: 'Reason recorded', ok: reason.length >= 5, detail: reason || 'Reason is required (5+ characters)' });
      changes.push(`Queue status: ${ex!.status} → Dismissed. Reason: "${reason}"`);
      break;
    }
    case 'request_follow_up': {
      const owner = db.users.find((u) => u.id === (p.ownerUserId ?? ex!.ownerUserId));
      const note = String(p.note ?? ex!.nextAction);
      const dueH = Number(p.dueHours ?? 4);
      checks.push({ label: 'Follow-up owner is valid for the site', ok: !!owner && owner.role !== 'customer' && (!siteId || owner.siteScope === 'all' || owner.siteScope.includes(siteId)), detail: owner ? `${owner.name}, ${ROLES[owner.role].label}` : 'Owner missing' });
      const open = db.followUps.find((f) => f.exceptionKey === ex!.key && f.status === 'Open' && f.ownerUserId === owner?.id);
      checks.push({ label: 'No open follow-up for the same owner', ok: !open, detail: open ? `${open.id} already open` : undefined });
      changes.push(`Create follow-up for ${owner?.name ?? '—'} due in ${dueH} h: "${note}"`);
      changes.push(`Queue status: ${ex!.status} → Follow-up requested`);
      changes.push(`In-app notification to ${owner?.name ?? '—'} (no email, SMS or WhatsApp is sent)`);
      if (ex!.category === 'Parts blocker') warnings.push('A follow-up does not reserve, transfer or purchase stock. Purchases need separate authorization (M09).');
      break;
    }
    case 'create_work_order_draft': {
      const d = ex!.draft;
      if (d?.woType === 'Preventive') perm = can(user.role, 'wo.createDraft') ? 'wo.createDraft' : 'wo.createPmDraft';
      checks.push({ label: 'A draft rule applies to this exception', ok: !!d, detail: d ? `${d.woType} ${d.priority}` : 'This category does not create work orders' });
      const dup = d ? duplicateJobFor(db, d) : undefined;
      checks.push({ label: 'No matching open job', ok: !dup, detail: dup ? `${dup.id} (${dup.status}) already covers this. Request follow-up instead.` : 'Checked fault, PM instance and open investigations' });
      if (d) {
        changes.push(`Create ${d.woType} work order (Draft, ${d.priority}) on ${d.assetId}: "${d.title}"`);
        if (d.faultId) changes.push(`Link incident ${d.faultId} to the new job`);
        if (d.pmInstanceId) changes.push(`Link PM instance ${d.pmInstanceId} to the new job`);
        changes.push(`Open work orders +1, drafts +1. Equipment status unchanged.`);
      }
      warnings.push('The draft needs triage and technician assignment before work starts.');
      break;
    }
    case 'submit_assignment_proposal': {
      const tech = db.technicians.find((t) => t.id === p.technicianId);
      checks.push({ label: 'Job is waiting for assignment', ok: !!wo && ['Draft', 'Triaged'].includes(wo.status) && !wo.assignedTechnicianId, detail: wo ? `${wo.id} is ${wo.status}` : undefined });
      const pending = db.proposals.find((x) => x.workOrderId === wo?.id && x.status === 'Awaiting approval');
      checks.push({ label: 'No proposal already awaiting approval', ok: !pending, detail: pending ? `${pending.id} awaiting approval` : undefined });
      if (!tech) checks.push({ label: 'Technician selected', ok: false, detail: 'Choose a technician' });
      else {
        const c = candidatesFor(db, wo!).find((x) => x.tech.id === tech.id)!;
        checks.push({ label: 'Eligible: site, skill, shift, certification', ok: c.eligible, detail: c.eligible ? `${tech.name} at ${db.sites.find((x) => x.id === tech.siteId)?.name}, ${tech.grade}` : c.reasons.join('; ') });
        warnings.push(...c.warnings);
        changes.push(`Create assignment proposal: ${tech.name} for ${wo!.id}`);
      }
      changes.push(`Approval required from ${roleLabels('assignment.approve')} at the job site. The job is not assigned until approved.`);
      break;
    }
    case 'approve_assignment': {
      const ap = db.proposals.find((x) => x.id === input.target.id)!;
      const tech = db.technicians.find((t) => t.id === ap.technicianId)!;
      checks.push({ label: 'Proposal awaiting approval', ok: ap.status === 'Awaiting approval', detail: ap.status });
      checks.push({ label: 'Approver is not the proposer', ok: ap.proposedBy !== user.id, detail: ap.proposedBy === user.id ? 'Separation of duties: another authorized user must approve' : undefined });
      checks.push({ label: 'Job still unassigned', ok: ['Draft', 'Triaged'].includes(wo!.status) && !wo!.assignedTechnicianId, detail: `${wo!.id} is ${wo!.status}` });
      const c = candidatesFor(db, wo!).find((x) => x.tech.id === tech.id)!;
      checks.push({ label: 'Technician still eligible', ok: c.eligible, detail: c.eligible ? tech.name : c.reasons.join('; ') });
      warnings.push(...c.warnings);
      changes.push(`${wo!.id}: ${wo!.status} → Assigned to ${tech.name}`);
      changes.push(`Proposal ${ap.id}: Awaiting approval → Approved`);
      break;
    }
  }

  const permitted = can(user.role, perm);
  const scoped = !siteId || inScope(user, db, siteId);
  checks.unshift(
    { label: 'Your role is authorized', ok: permitted, detail: permitted ? ROLES[user.role].label : `Requires ${roleLabels(perm)}` },
    { label: 'Target is inside your site scope', ok: scoped, detail: siteId ? db.sites.find((x) => x.id === siteId)?.name : 'Not site-specific' },
  );
  if (notFound) checks.push({ label: 'Target exists', ok: false, detail: notFound });
  return { checks, warnings, changes, perm, siteId, ex, wo, notFound, ok: checks.every((c) => c.ok) };
}

// ---------- preview / cancel / commit ----------
export function createPreview(user: User, input: PreviewInput, via: AuditEntry['via'] = 'UI'): ActionPreviewRecord {
  const db = store.get();
  if (db.users.some((u) => u.id === user.id) && !activeAccount(db, user.id)) throw new ActionError('unauthorized', 'This account is suspended or revoked.');
  const ev = evaluate(db, user, input);
  return store.meta(user, via, (d) => {
    const pv: ActionPreviewRecord = {
      id: nextId(d, 'PV'), actionType: input.actionType, target: input.target, params: input.params ?? {},
      proposedChanges: ev.changes, checks: ev.checks, warnings: ev.warnings, requiredRoles: rolesWith(ev.perm),
      createdBy: user.id, createdAt: nowISO(), expiresAtReal: Date.now() + PREVIEW_TTL_MS,
      targetVersion: targetVersion(db, input.target, input.actionType), dataVersion: db.dataVersion, status: 'Open',
    };
    d.previews.push(pv);
    if (d.previews.length > 200) d.previews.splice(0, d.previews.length - 200);
    return pv;
  });
}

export function cancelPreview(user: User, previewId: ID) {
  store.meta(user, 'UI', (d) => {
    const pv = d.previews.find((x) => x.id === previewId);
    if (pv && pv.status === 'Open') pv.status = 'Cancelled';
  });
}

function recordFailure(user: User, pv: ActionPreviewRecord | undefined, err: ActionError, via: AuditEntry['via'], markFailed: boolean) {
  store.meta(user, via, (d, audit) => {
    if (pv && markFailed) { const x = d.previews.find((y) => y.id === pv.id); if (x) x.status = 'Failed'; }
    d.automationRuns.push({ id: nextId(d, 'RUN'), ruleId: 'AR-09', at: nowISO(), idempotencyKey: `preview:${pv?.id ?? 'none'}`, outcome: 'Failed', detail: `${err.code}: ${err.message}` });
    audit({ action: `${pv ? ACTION_LABEL[pv.actionType] : 'Action'} ${err.code === 'unauthorized' ? 'rejected' : 'failed'}`, entity: pv?.target.kind === 'exception' ? 'exception' : pv?.target.kind === 'new' ? 'asset' : (pv?.target.kind as AuditEntry['entity']) ?? 'system',
      entityId: pv?.target.id ?? '—', detail: `${err.code}: ${err.message}`, outcome: err.code === 'unauthorized' ? 'rejected' : 'failed' });
  });
}

export function commitPreview(user: User, previewId: ID, via: AuditEntry['via'] = 'UI'): Receipt {
  const db = store.get();
  const pv = db.previews.find((x) => x.id === previewId);
  try {
    if (!pv) throw new ActionError('not_found', `Preview ${previewId} does not exist. Create a new preview.`);
    const prior = db.idempotency[`preview:${pv.id}`];
    if (pv.status === 'Executed' && prior) {
      return { previewId, actionType: pv.actionType, resultRef: prior.resultRef, message: `Already executed: ${prior.resultRef}. No duplicate was created.`, auditIds: [], replayed: true };
    }
    if (pv.status !== 'Open') throw new ActionError('validation', `Preview ${pv.id} is ${pv.status.toLowerCase()}. Create a new preview.`);
    if (pv.createdBy !== user.id) throw new ActionError('unauthorized', 'Only the user who reviewed the preview can confirm it.');
    if ((HUMAN_ONLY.includes(pv.actionType) || INV_HUMAN_ONLY.includes(pv.actionType) || CM_HUMAN_ONLY.includes(pv.actionType) || PORTAL_HUMAN_ONLY.includes(pv.actionType) || RNT_HUMAN_ONLY.includes(pv.actionType) || RPT_HUMAN_ONLY.includes(pv.actionType) || KB_HUMAN_ONLY.includes(pv.actionType) || INTEL_HUMAN_ONLY.includes(pv.actionType) || AUTO_HUMAN_ONLY.includes(pv.actionType)) && via !== 'UI') throw new ActionError('unauthorized', `${ACTION_LABEL[pv.actionType]} is a protected human decision; it cannot be confirmed through ${via}.`);
    if (Date.now() > pv.expiresAtReal) throw new ActionError('expired', `Preview ${pv.id} expired. Refresh and preview again.`);
    const input: PreviewInput = { actionType: pv.actionType, target: pv.target, params: pv.params };
    const ev = evaluate(db, user, input);
    if (ev.notFound) throw new ActionError('not_found', ev.notFound);
    if (!can(user.role, ev.perm)) throw new ActionError('unauthorized', `${ROLES[user.role].label} cannot ${ACTION_LABEL[pv.actionType].toLowerCase()}. Requires ${roleLabels(ev.perm)}.`);
    if (ev.siteId) { try { assertSite(user, db, ev.siteId); } catch (e) { throw new ActionError('unauthorized', (e as Error).message); } }
    const nowVersion = targetVersion(db, pv.target, pv.actionType);
    if (nowVersion !== pv.targetVersion) throw new ActionError('stale_snapshot', `The target changed after this preview (version ${pv.targetVersion} → ${nowVersion}). Refresh and preview again; nothing was changed.`);
    const failed = ev.checks.find((c) => !c.ok);
    if (failed) {
      const dup = /already|No matching open job|No open follow-up|No proposal|Not already|No equivalent|No existing enrollment|No deferral|No other draft|No active enrollment/.test(failed.label + (failed.detail ?? ''));
      if (failed.label.startsWith('You are the assigned technician')) throw new ActionError('unauthorized', `${failed.label}: ${failed.detail ?? 'not your job'}`);
      throw new ActionError(dup ? 'duplicate_action' : 'validation', `${failed.label}: ${failed.detail ?? 'check failed'}`);
    }
    if (db.demoFlags.failNextAction) {
      store.meta(user, via, (d) => { d.demoFlags.failNextAction = false; });
      throw new ActionError('connector_unavailable', 'Simulated service failure while saving (demo control). Nothing was changed; you can retry this preview safely.');
    }
    if (isWoAction(pv.actionType)) return executeWo(user, pv, via);
    if (isPlanAction(pv.actionType)) return executePlan(user, pv, via);
    if (isQualityAction(pv.actionType)) return executeQuality(user, pv, via);
    if (isInventoryAction(pv.actionType)) return executeInventory(user, pv, via);
    if (isCustomerAction(pv.actionType)) return executeCustomer(user, pv, via);
    if (isPortalAction(pv.actionType)) return executePortal(user, pv, via);
    if (isRentalAction(pv.actionType)) return executeRental(user, pv, via);
    if (isReportAction(pv.actionType)) return executeReport(user, pv, via);
    if (isKnowledgeAction(pv.actionType)) return executeKnowledge(user, pv, via);
    if (isIntelAction(pv.actionType)) return executeIntel(user, pv, via);
    if (isAutoAction(pv.actionType)) return executeAuto(user, pv, via);
    if (isPmAction(pv.actionType)) return executePm(user, pv, via);
    if (isIncidentAction(pv.actionType)) return executeIncident(user, pv, via);
    if (isEquipmentAction(pv.actionType)) return executeEquipment(user, pv, via);
    return execute(user, pv, ev, via);
  } catch (e) {
    const err = toActionError(e);
    recordFailure(user, pv, err, via, err.code === 'stale_snapshot' || err.code === 'expired');
    throw err;
  }
}

function execute(user: User, pv: ActionPreviewRecord, ev: ReturnType<typeof evaluate>, via: AuditEntry['via']): Receipt {
  const p = pv.params;
  const ids: ID[] = [];
  return store.transact(user, via, (d, audit0) => {
    const audit: typeof audit0 = (a) => { audit0({ outcome: 'success', ...a }); ids.push(`AUD-${String((d.counters.AUD ?? 0)).padStart(6, '0')}`); };
    let resultRef = '';
    let message = '';
    const ex = ev.ex;
    const bump = (key: string, patch: Partial<ExceptionState>) => {
      const st = exState(d, key);
      Object.assign(st, patch);
      st.version++;
    };
    switch (pv.actionType) {
      case 'acknowledge_exception': {
        const before = ex!.status;
        bump(ex!.key, { status: 'Acknowledged', acknowledgedBy: user.id, acknowledgedAt: nowISO() });
        audit({ action: 'Exception acknowledged', entity: 'exception', entityId: ex!.key, detail: ex!.title, before, after: 'Acknowledged' });
        resultRef = ex!.key;
        message = `Acknowledged. ${ex!.priority === 'Critical' ? 'It stays in the queue until resolved.' : ''}`.trim();
        break;
      }
      case 'assign_owner': {
        const before = userName(d, ex!.ownerUserId);
        bump(ex!.key, { ownerUserId: String(p.ownerUserId) });
        audit({ action: 'Exception owner assigned', entity: 'exception', entityId: ex!.key, detail: ex!.title, before, after: userName(d, String(p.ownerUserId)) });
        resultRef = ex!.key;
        message = `Owner set to ${userName(d, String(p.ownerUserId))}.`;
        break;
      }
      case 'dismiss_exception': {
        bump(ex!.key, { status: 'Dismissed', dismissedReason: String(p.reason) });
        audit({ action: 'Exception dismissed', entity: 'exception', entityId: ex!.key, detail: `${ex!.title}. Reason: ${p.reason}`, before: ex!.status, after: 'Dismissed' });
        resultRef = ex!.key;
        message = 'Dismissed with reason.';
        break;
      }
      case 'request_follow_up': {
        const ownerId = String(p.ownerUserId ?? ex!.ownerUserId);
        const owner = d.users.find((u) => u.id === ownerId)!;
        const fu: FollowUp = { id: nextId(d, 'FU'), exceptionKey: ex!.key, target: ex!.refs[0] ?? { kind: 'asset', id: ex!.assetId ?? '' }, ownerUserId: ownerId,
          note: String(p.note ?? ex!.nextAction), dueAt: new Date(nowMs() + Number(p.dueHours ?? 4) * HOUR).toISOString(), status: 'Open', createdBy: user.id, createdAt: nowISO() };
        d.followUps.push(fu);
        const dedupeKey = `followup:${ex!.key}:${ownerId}`;
        if (!d.notifications.some((n) => n.dedupeKey === dedupeKey)) {
          d.notifications.push({ id: nextId(d, 'N'), at: nowISO(), toRole: owner.role, toSiteId: ex!.siteId, title: `Follow-up requested: ${ex!.title}`, body: `${user.name}: ${fu.note}. Due ${fmtDuration(Number(p.dueHours ?? 4))}.`,
            severity: ex!.priority === 'Critical' ? 'critical' : 'warning', link: fu.target, read: false, dedupeKey });
        }
        bump(ex!.key, { status: 'Follow-up requested', actionTaken: `Follow-up ${fu.id} for ${owner.name}`, actionRef: { kind: 'followUp', id: fu.id } });
        audit({ action: 'Follow-up requested', entity: 'followUp', entityId: fu.id, detail: `${ex!.title} → ${owner.name}: ${fu.note}`, before: ex!.status, after: 'Follow-up requested' });
        resultRef = fu.id;
        message = `Follow-up ${fu.id} created for ${owner.name}; in-app notification sent.`;
        break;
      }
      case 'create_work_order_draft': {
        const spec = ex!.draft!;
        const wo = newDraft(d, user, spec);
        d.workOrders.push(wo);
        if (spec.faultId) { const f = d.faults.find((x) => x.id === spec.faultId); if (f) { f.status = 'Linked to work order'; f.workOrderId = wo.id; f.version++; } }
        if (spec.pmInstanceId) { const i = d.pmInstances.find((x) => x.id === spec.pmInstanceId); if (i) i.workOrderId = wo.id; }
        bump(ex!.key, { status: 'Action proposed', actionTaken: `Draft ${wo.id} created`, actionRef: { kind: 'workOrder', id: wo.id } });
        audit({ action: 'Work order draft created', entity: 'workOrder', entityId: wo.id, detail: `${wo.type} ${wo.priority} on ${wo.assetId}: ${wo.title}${spec.faultId ? ` (incident ${spec.faultId})` : ''}`, before: 'none', after: 'Draft' });
        resultRef = wo.id;
        message = `Draft ${wo.id} created and linked. It needs triage and assignment.`;
        break;
      }
      case 'submit_assignment_proposal': {
        const wo = ev.wo!;
        const tech = d.technicians.find((t) => t.id === p.technicianId)!;
        const ap: AssignmentProposal = { id: nextId(d, 'AP'), workOrderId: wo.id, technicianId: tech.id, proposedBy: user.id, createdAt: nowISO(), status: 'Awaiting approval',
          approverRoles: rolesWith('assignment.approve'), checks: ev.checks.filter((c) => c.ok).map((c) => c.label).concat(ev.warnings.map((w) => `Warning: ${w}`)) };
        d.proposals.push(ap);
        const approver = ownerFor(d, wo.siteId);
        d.notifications.push({ id: nextId(d, 'N'), at: nowISO(), toRole: approver.role, toSiteId: wo.siteId, title: `Assignment awaiting approval: ${wo.id}`, body: `${user.name} proposed ${tech.name} for ${wo.id} (${wo.assetId}).`,
          severity: 'info', link: { kind: 'proposal', id: ap.id }, read: false, dedupeKey: `proposal:${ap.id}` });
        const relatedKeys = relatedExceptionKeys(d, wo.id);
        for (const k of relatedKeys) bump(k, { status: 'Action proposed', actionTaken: `Proposal ${ap.id}`, actionRef: { kind: 'proposal', id: ap.id } });
        audit({ action: 'Assignment proposal submitted', entity: 'proposal', entityId: ap.id, detail: `${tech.name} for ${wo.id}; awaiting ${approver.name}`, before: 'Unassigned', after: 'Awaiting approval' });
        resultRef = ap.id;
        message = `Proposal ${ap.id} submitted. ${wo.id} stays unassigned until an authorized approver confirms.`;
        break;
      }
      case 'approve_assignment': {
        const ap = d.proposals.find((x) => x.id === pv.target.id)!;
        const wo = d.workOrders.find((w) => w.id === ap.workOrderId)!;
        const tech = d.technicians.find((t) => t.id === ap.technicianId)!;
        const before = wo.status;
        if (wo.status === 'Draft') wo.history.push({ at: nowISO(), from: 'Draft', to: 'Triaged', by: user.id, note: 'Triaged on assignment approval' });
        wo.history.push({ at: nowISO(), from: 'Triaged', to: 'Assigned', by: user.id, note: `Approved proposal ${ap.id}` });
        wo.status = 'Assigned';
        wo.assignedTechnicianId = tech.id;
        wo.scheduledStart = new Date(nowMs() + 30 * MIN).toISOString();
        bookSlot(d, wo, [tech.id], wo.scheduledStart, defaultSlot(d, wo, tech.id, wo.scheduledStart), user.id);
        wo.version++;
        ap.status = 'Approved'; ap.decidedBy = user.id; ap.decidedAt = nowISO();
        audit({ action: 'Assignment approved', entity: 'workOrder', entityId: wo.id, detail: `${tech.name} assigned via ${ap.id}`, before, after: 'Assigned' });
        resultRef = wo.id;
        message = `${wo.id} assigned to ${tech.name}.`;
        break;
      }
    }
    const x = d.previews.find((y) => y.id === pv.id)!;
    x.status = 'Executed';
    x.resultRef = resultRef;
    d.idempotency[`preview:${pv.id}`] = { at: nowISO(), resultRef };
    return { previewId: pv.id, actionType: pv.actionType, resultRef, message, auditIds: ids, replayed: false };
  });
}

function relatedExceptionKeys(d: DB, woId: ID): string[] {
  const keys: string[] = [];
  const wo = d.workOrders.find((w) => w.id === woId);
  if (!wo) return keys;
  if (wo.faultId) keys.push(`breakdown:${wo.faultId}`);
  if (wo.pmInstanceId) keys.push(`pm:${wo.pmInstanceId}`);
  keys.push(`sla:${wo.id}`);
  return keys.filter((k) => !!findException(d, k));
}

function newDraft(d: DB, user: User, spec: DraftSpec): WorkOrder {
  const asset = d.assets.find((a) => a.id === spec.assetId)!;
  const cust = d.customers.find((c) => c.id === asset.customerId);
  const sla = d.slaPolicies.find((x) => x.id === cust?.slaPolicyId);
  const now = nowMs();
  const pol = spec.woType === 'Preventive' ? d.pmPolicies.find((x) => x.typeId === asset.typeId) : undefined;
  return {
    id: nextId(d, 'WO'), title: spec.title, type: spec.woType, assetId: asset.id, siteId: asset.siteId, customerId: asset.customerId,
    faultId: spec.faultId, pmInstanceId: spec.pmInstanceId, priority: spec.priority, status: 'Draft', createdAt: nowISO(), createdBy: user.id,
    dueAt: new Date(now + ({ P1: 8, P2: 24, P3: 72, P4: 120 }[spec.priority]) * HOUR).toISOString(),
    slaDueAt: spec.woType !== 'Preventive' && sla ? new Date(now + sla.restoreHours[spec.priority] * HOUR).toISOString() : undefined,
    estimatedHours: pol?.estimatedHours ?? (spec.woType === 'Investigation' ? 4 : 3), loggedHours: 0,
    description: spec.description, version: 1, origin: 'AI draft (approved)',
    history: [{ at: nowISO(), from: null, to: 'Draft', by: user.id, note: 'Proposed by Operations Agent; confirmed by user in preview' }],
  };
}

/** AC19: technical release is never available from M01, whatever the role. */
export function attemptRelease(user: User, assetId: ID): never {
  const reason = user.role === 'quality'
    ? `Release of ${assetId} is done only in the controlled review workflow (M08 Inspection & Quality Control), with checks and evidence. The Command Center cannot release equipment.`
    : `${ROLES[user.role].label} cannot release equipment. Only an authorized quality reviewer can, in the M08 review workflow (KB-QA-003 rev 1).`;
  const err = new ActionError('unauthorized', reason);
  store.meta(user, 'UI', (_d, audit) => audit({ action: 'Release attempt rejected', entity: 'asset', entityId: assetId, detail: reason, outcome: 'rejected' }));
  throw err;
}

export function markNotificationsRead(user: User, ids: ID[]) {
  store.meta(user, 'UI', (d) => { for (const n of d.notifications) if (ids.includes(n.id)) n.read = true; });
}

// ---------------- Fleet events (simulated gateway; mapping UI in M17) ----------------
export interface FleetPayload {
  source: string;
  externalId: string;
  externalAssetRef: string;
  kind: 'fault' | 'heartbeat';
  code?: string;
  severity?: 'info' | 'warning' | 'critical';
  message: string;
  occurredAt: string;
}
export type IngestResult =
  | { outcome: 'recorded'; telemetryId: ID; assetId: ID; faultId?: ID; notificationId?: ID }
  | { outcome: 'duplicate'; existingId: ID }
  | { outcome: 'rejected'; reason: string };

const SYSTEM = { id: 'SYSTEM', role: 'admin' as const };

function requireDemo(user: User, perm: Permission) {
  if (!can(user.role, perm)) throw new ActionError('unauthorized', `${ROLES[user.role].label} cannot use this demo control. Requires ${roleLabels(perm)}.`);
}

export function ingestFleetEvent(user: User, p: FleetPayload): IngestResult {
  requireDemo(user, 'fleet.replay');
  const key = `${p.source}:${p.externalId}`;
  const db = store.get();
  const fleet = db.integrations.find((i) => i.id === 'INT-FLEET')!;
  const fail = (reason: string): IngestResult => {
    store.meta(SYSTEM, 'Integration', (d, audit) => {
      d.automationRuns.push({ id: nextId(d, 'RUN'), ruleId: 'AR-02', at: nowISO(), idempotencyKey: key, outcome: 'Failed', detail: reason });
      audit({ action: 'Fleet event rejected', entity: 'telemetry', entityId: p.externalId, detail: reason, outcome: 'failed' });
    });
    return { outcome: 'rejected', reason };
  };
  if (fleet.health === 'Down') return fail('Gateway unavailable (simulated outage). Event held as pending; no status was changed.');
  if (!p.source || !p.externalId || !p.externalAssetRef || !p.message || isNaN(Date.parse(p.occurredAt))) return fail('Schema validation failed: required field missing or invalid timestamp.');
  const asset = db.assets.find((a) => a.telemetrySourceId === p.externalAssetRef && a.lifecycle === 'Active');
  if (!asset) return fail(`No asset mapping for external reference ${p.externalAssetRef}. Held for mapping review (M17).`);
  const dup = db.telemetry.find((t) => t.source === p.source && t.externalId === p.externalId);
  if (dup) {
    store.meta(SYSTEM, 'Integration', (d, audit) => {
      d.automationRuns.push({ id: nextId(d, 'RUN'), ruleId: 'AR-03', at: nowISO(), idempotencyKey: key, outcome: 'Skipped (duplicate)', detail: `Already recorded as ${dup.id}. No new incident, job or notification.` });
      audit({ action: 'Duplicate fleet event ignored', entity: 'telemetry', entityId: dup.id, detail: key, outcome: 'success' });
    });
    return { outcome: 'duplicate', existingId: dup.id };
  }
  return store.transact(SYSTEM, 'Integration', (d, audit) => {
    const te: TelemetryEvent = { id: nextId(d, 'TE'), source: p.source, externalId: p.externalId, externalAssetRef: p.externalAssetRef, assetId: asset.id, kind: p.kind,
      code: p.code, severity: p.severity, message: p.message, occurredAt: p.occurredAt, receivedAt: nowISO(), synthetic: true };
    d.telemetry.push(te);
    const a = d.assets.find((x) => x.id === asset.id)!;
    a.meterReadAt = p.occurredAt;
    audit({ action: 'Fleet event recorded', entity: 'telemetry', entityId: te.id, detail: `${p.code ?? p.kind} on ${a.id}: ${p.message}`, outcome: 'success' });
    let faultId: ID | undefined;
    let notificationId: ID | undefined;
    if (p.kind === 'fault' && p.severity === 'critical') {
      const f: Fault = { id: nextId(d, 'F'), assetId: a.id, siteId: a.siteId, source: 'Fleet alert', sourceEventId: te.id, symptom: `${p.message} (fleet alert ${p.code ?? ''})`.replace(' )', ')'), severity: 'Critical', reportedAt: p.occurredAt, status: 'Open', version: 1 };
      d.faults.push(f);
      faultId = f.id;
      audit({ action: 'Incident opened from fleet alert', entity: 'fault', entityId: f.id, detail: `${a.id}: ${p.message}`, outcome: 'success' });
      if (a.availability === 'Available' || a.availability === 'In Use') {
        const from = a.availability;
        a.availability = 'Breakdown';
        a.availabilitySince = p.occurredAt;
        a.version++;
        d.downtime.push({ id: nextId(d, 'DT'), assetId: a.id, siteId: a.siteId, reason: 'Breakdown', planned: false, start: p.occurredAt, faultId: f.id });
        audit({ action: 'Availability changed', entity: 'asset', entityId: a.id, detail: `Critical fleet alert ${te.id}; downtime interval opened`, before: from, after: 'Breakdown', outcome: 'success' });
      }
      const nKey = `notify:${f.id}`;
      notificationId = nextId(d, 'N');
      d.notifications.push({ id: notificationId, at: nowISO(), toRole: 'supervisor', toSiteId: a.siteId, title: `Critical fleet alert: ${a.id}`, body: `${p.code ?? ''} ${p.message}. Asset set to Breakdown; incident ${f.id} opened.`.trim(), severity: 'critical', link: { kind: 'fault', id: f.id }, ruleId: 'AR-02', read: false, dedupeKey: nKey });
    }
    d.automationRuns.push({ id: nextId(d, 'RUN'), ruleId: 'AR-02', at: nowISO(), idempotencyKey: key, outcome: 'Executed', detail: `Recorded ${te.id} for ${a.id}${faultId ? `; incident ${faultId}, Breakdown, supervisor notified (${notificationId})` : ''}.` });
    const integ = d.integrations.find((x) => x.id === 'INT-FLEET')!;
    integ.lastSyncAt = nowISO();
    integ.freshnessHours = 0;
    return { outcome: 'recorded', telemetryId: te.id, assetId: a.id, faultId, notificationId };
  });
}

/** Scenario events. BTT-107 has two prior similar incidents, so a new alert creates a repeat pattern. */
export function demoFleetEvents(db: DB) {
  const btt = db.assets.find((a) => a.id === 'BTT-107')!;
  const at = new Date(nowMs() - 2 * MIN).toISOString();
  return {
    newAlert: { source: 'fleet-gateway-mock', externalId: 'flt-80301', externalAssetRef: btt.telemetrySourceId!, kind: 'fault', code: 'DRV-310', severity: 'critical', message: 'Drive system stops under load', occurredAt: at } as FleetPayload,
    unmapped: { source: 'fleet-gateway-mock', externalId: 'flt-80302', externalAssetRef: 'FGW-X-9999', kind: 'fault', code: 'EN-112', severity: 'warning', message: 'Engine temperature high', occurredAt: at } as FleetPayload,
  };
}

export function setGatewayOutage(user: User, down: boolean) {
  requireDemo(user, 'fleet.replay');
  store.transact(user, 'Integration', (d, audit) => {
    const c = d.integrations.find((x) => x.id === 'INT-FLEET')!;
    const before = c.health;
    c.health = down ? 'Down' : 'Healthy';
    if (!down) { c.lastSyncAt = nowISO(); c.freshnessHours = 0; }
    d.automationRuns.push({ id: nextId(d, 'RUN'), ruleId: 'AR-08', at: nowISO(), idempotencyKey: `gateway:${nowISO()}`, outcome: down ? 'Failed' : 'Executed',
      detail: down ? 'Simulated gateway outage: connection refused. Pending events held; no statuses changed.' : 'Simulated gateway restored; sync resumed.' });
    audit({ action: down ? 'Gateway outage simulated' : 'Gateway restored', entity: 'system', entityId: 'INT-FLEET', detail: 'Demo control', before, after: c.health, outcome: 'success' });
  });
}

export function advanceClock(user: User, hours: number) {
  requireDemo(user, 'demo.reset');
  store.transact(user, 'System', (d, audit) => {
    const before = new Date(d.clockMs).toISOString();
    d.clockMs += hours * HOUR;
    audit({ action: 'Demo clock advanced', entity: 'system', entityId: 'clock', detail: `+${hours} h (scenario event)`, before, after: new Date(d.clockMs).toISOString(), outcome: 'success' });
  });
}

export function setFailNext(user: User, on: boolean) {
  requireDemo(user, 'demo.reset');
  store.meta(user, 'System', (d, audit) => { d.demoFlags.failNextAction = on; audit({ action: on ? 'Failure injection armed' : 'Failure injection cleared', entity: 'system', entityId: 'demo', detail: 'Next confirmed action will fail (demo control)', outcome: 'success' }); });
}

/** AC14 helper: another user changes the preview's target, so its version no longer matches. */
export function simulateConcurrentChange(previewId: ID) {
  const db = store.get();
  const pv = db.previews.find((x) => x.id === previewId);
  if (!pv) throw new ActionError('not_found', `Preview ${previewId} not found.`);
  const other = db.users.find((u) => u.id === 'U-MM')!;
  store.transact(other, 'UI', (d, audit) => {
    if (pv.target.kind === 'exception') {
      const st = exState(d, pv.target.id);
      st.version++;
      st.actionTaken = `Note added by ${other.name} (concurrent change, demo)`;
    } else if (pv.target.kind === 'workOrder') {
      d.workOrders.find((w) => w.id === pv.target.id)!.version++;
    } else if (pv.target.kind === 'proposal') {
      const ap = d.proposals.find((x) => x.id === pv.target.id);
      const w = d.workOrders.find((x) => x.id === ap?.workOrderId);
      if (w) w.version++;
    } else if (pv.target.kind === 'fault') {
      const f = d.faults.find((x) => x.id === pv.target.id);
      if (f) f.version++;
    } else if (pv.target.kind === 'asset') {
      const a = d.assets.find((x) => x.id === pv.target.id);
      if (a) { a.version++; a.updatedAt = nowISO(); }
    } else if (pv.target.kind === 'transfer') {
      const t = d.transfers.find((x) => x.id === pv.target.id);
      const a = d.assets.find((x) => x.id === t?.assetId);
      if (a) a.version++;
    } else if (pv.target.kind === 'importBatch') {
      d.counters.CONCURRENT = (d.counters.CONCURRENT ?? 0) + 1; // dataVersion bump below invalidates the import preview
    }
    audit({ action: 'Record updated by another user', entity: pv.target.kind === 'exception' ? 'exception' : pv.target.kind === 'new' ? 'asset' : (pv.target.kind as RecordRef['kind']), entityId: pv.target.id, detail: 'Concurrent change (demo control)', outcome: 'success' });
  });
}

export function resetDemo(user: User) {
  requireDemo(user, 'demo.reset');
  store.reset();
}

export { PermissionError, ms };
