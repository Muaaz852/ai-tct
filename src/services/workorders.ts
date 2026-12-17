/**
 * M05 work order services. Governed actions use the shared preview → confirm →
 * audit flow (operations.ts dispatches here); record-keeping actions by the
 * assigned technician (labor, task outcome, evidence) are direct, validated and
 * audited. Every lifecycle change goes through canTransition. Nothing here
 * releases equipment, closes downtime, decrements stock on a requirement, or
 * sends an external message.
 */
import { HOUR, MIN, ms, nowISO, nowMs } from '../domain/clock';
import { incidentState } from '../domain/incidents';
import { candidatesFor } from '../domain/metrics';
import { can, inScope, ROLES, rolesWith, type Permission } from '../domain/rbac';
import type { ActionPreviewRecord, ActionType, Asset, AuditEntry, DB, HoldReason, ID, Priority, User, WOEvidence, WOStatus, WOType, WorkOrder } from '../domain/types';
import { canTransition, isOpen } from '../domain/workflow';
import {
  closureGaps, evidenceOf, existingJobFor, isOverdue, latestSubmission, laborMinutes, laborProblems, openHold, partsOf, reviewOf, submissionGaps, tasksOf, templateOf, templatesFor,
} from '../domain/workorders';
import { nextId, store } from '../data/store';
import { tasksFromTemplate } from '../data/seed-workorders';
import { ActionError } from './errors';
import type { Receipt } from './operations';
import { recordVerifiedCompletion } from './pm';
import { bookSlot, defaultSlot } from './planning';
import { liveSlots, overlaps } from '../domain/planning';
import { inspectionFor, inspectionGaps, templateFor } from '../domain/quality';

export const WO_ACTIONS: ActionType[] = ['wo_create_draft', 'wo_triage', 'wo_assign', 'wo_start', 'wo_hold', 'wo_resume', 'wo_part_request', 'wo_fulfil_part', 'wo_submit', 'wo_request_correction', 'wo_close', 'wo_cancel'];
export const isWoAction = (t: ActionType) => WO_ACTIONS.includes(t);
export const WO_ACTION_LABEL: Record<string, string> = {
  wo_create_draft: 'Create work order draft', wo_triage: 'Triage work order', wo_assign: 'Assign technician', wo_start: 'Accept and start work', wo_hold: 'Put job on hold', wo_resume: 'Resume work',
  wo_part_request: 'Draft part request for stores', wo_fulfil_part: 'Record stores response (M09 fixture)', wo_submit: 'Submit for review', wo_request_correction: 'Request correction',
  wo_close: 'Close work order (administrative)', wo_cancel: 'Cancel work order',
};
const PERM: Record<string, Permission> = {
  wo_create_draft: 'wo.createDraft', wo_triage: 'wo.triage', wo_assign: 'wo.assign', wo_start: 'wo.execute', wo_hold: 'wo.hold', wo_resume: 'wo.execute', wo_part_request: 'wo.parts.request', wo_fulfil_part: 'wo.parts.fulfil',
  wo_submit: 'wo.execute', wo_request_correction: 'wo.review.correct', wo_close: 'wo.close', wo_cancel: 'wo.cancel',
};
export const WO_TYPES: WOType[] = ['Corrective', 'Preventive', 'Inspection', 'Investigation'];
export const HOLD_REASONS: HoldReason[] = ['Parts Unavailable', 'Access', 'Awaiting customer', 'Other'];
const PRIORITIES: Priority[] = ['P1', 'P2', 'P3', 'P4'];
const AUTOMATION: User = { id: 'SYSTEM', name: 'Automation Coordinator', role: 'maint_manager', siteScope: 'all', title: 'Automation (AR-33)' };
type Check = ActionPreviewRecord['checks'][number];
const roleLabels = (p: Permission) => rolesWith(p).map((r) => ROLES[r].label).join(', ');
const techName = (db: DB, id?: ID) => db.technicians.find((t) => t.id === id)?.name ?? id ?? '—';
const avail = (db: DB, siteId: ID, partId: ID) => { const s = db.stock.find((x) => x.siteId === siteId && x.partId === partId); return s ? s.onHand - s.reserved : 0; };
/** Technicians act only on jobs assigned to them; other execution roles are scope-checked. */
export const ownsJob = (user: User, w: WorkOrder) => user.role !== 'technician' || (!!user.technicianId && w.assignedTechnicianId === user.technicianId);
const ACTIVE_ON_ASSET: WOStatus[] = ['Assigned', 'In Progress', 'On Hold', 'Correction Required'];

export function woTargetVersion(db: DB, t: ActionPreviewRecord['target']): string {
  if (t.kind === 'partRequest') { const p = db.partRequests.find((x) => x.id === t.id); return `pr:${p?.status}|wo${db.workOrders.find((w) => w.id === p?.workOrderId)?.version}`; }
  if (t.kind === 'new') return `wo-new:${db.workOrders.length}`;
  const w = db.workOrders.find((x) => x.id === t.id);
  return `wo${w?.version ?? 'missing'}|${w?.status}`;
}

export interface WoEval { checks: Check[]; warnings: string[]; changes: string[]; perm: Permission; siteId?: ID; notFound?: string; ok: boolean; wo?: WorkOrder }
type EvalInput = { actionType: ActionType; target: ActionPreviewRecord['target']; params?: Record<string, unknown> };
const str = (v: unknown) => String(v ?? '').trim();

export function evaluateWo(db: DB, user: User, input: EvalInput): WoEval {
  const p = input.params ?? {};
  const checks: Check[] = [];
  const warnings: string[] = [];
  const changes: string[] = [];
  let perm = PERM[input.actionType];
  let siteId: ID | undefined;
  let notFound: string | undefined;
  let wo: WorkOrder | undefined;
  const tr = (to: WOStatus) => { const r = canTransition(wo!.status, to, user.role); checks.push({ label: `Allowed transition ${wo!.status} → ${to}`, ok: r.ok, detail: r.reason }); return r.ok; };

  if (input.actionType === 'wo_create_draft') {
    const asset = db.assets.find((a) => a.id === str(p.assetId));
    if (!asset) notFound = `Asset ${str(p.assetId) || '(none)'} does not exist.`;
    siteId = asset?.siteId;
    const type = str(p.type) as WOType;
    if (type === 'Preventive') perm = can(user.role, 'wo.createDraft') ? 'wo.createDraft' : 'wo.createPmDraft';
    if (asset) {
      checks.push({ label: 'Asset is active', ok: asset.lifecycle === 'Active', detail: `${asset.id} ${asset.lifecycle}` });
      checks.push({ label: 'Job type is supported', ok: WO_TYPES.includes(type), detail: type || 'Choose a type' });
      checks.push({ label: 'Title and scope recorded', ok: str(p.title).length >= 5 && str(p.scope).length >= 10, detail: 'Title 5+ and scope 10+ characters' });
      checks.push({ label: 'Priority set', ok: PRIORITIES.includes(p.priority as Priority), detail: String(p.priority ?? 'missing') });
      const est = Number(p.estimatedHours ?? 2);
      checks.push({ label: 'Planning estimate is plausible', ok: est >= 0.5 && est <= 24, detail: `${est} h (0.5–24 h)` });
      const src = str(p.source) || 'Manual request';
      if (src === 'Incident') {
        const f = db.faults.find((x) => x.id === str(p.faultId));
        const st = f ? incidentState(db, f) : undefined;
        checks.push({ label: 'Linked incident is open on this asset', ok: !!f && f.assetId === asset.id && st !== 'Resolved' && st !== 'Cancelled / Duplicate', detail: f ? `${f.id} on ${f.assetId}: ${st}` : 'Select a validated incident' });
      }
      if (src === 'PM occurrence') {
        const i = db.pmInstances.find((x) => x.id === str(p.pmInstanceId));
        checks.push({ label: 'PM occurrence is open on this asset', ok: !!i && i.assetId === asset.id && i.status === 'Scheduled', detail: i ? `${i.id} ${i.status}` : 'Select a due occurrence' });
        checks.push({ label: 'Preventive type for a PM occurrence', ok: type === 'Preventive' });
      }
      if (src === 'Service request') {
        const r = db.serviceRequests.find((x) => x.id === str(p.serviceRequestId));
        checks.push({ label: 'Service request is on this asset', ok: !!r && r.assetId === asset.id, detail: r ? `${r.id}` : 'Select a request' });
      }
      if (src === 'Follow-up') {
        const prev = db.workOrders.find((x) => x.id === str(p.reworkOf));
        checks.push({ label: 'Previous job is closed on this asset', ok: !!prev && prev.assetId === asset.id && prev.status === 'Closed', detail: prev ? `${prev.id} ${prev.status}` : 'Select the job being followed up' });
      }
      const tpl = p.templateId ? templateOf(db, str(p.templateId)) : undefined;
      if (p.templateId) checks.push({ label: 'Template is approved and applicable', ok: !!tpl && templatesFor(db, asset.typeId, type).some((t) => t.id === tpl.id), detail: tpl ? `${tpl.id} ${tpl.state}` : 'Unknown template' });
      else warnings.push('No template bound yet. A template is required at triage.');
      const dup = existingJobFor(db, { assetId: asset.id, faultId: src === 'Incident' ? str(p.faultId) : undefined, pmInstanceId: src === 'PM occurrence' ? str(p.pmInstanceId) : undefined, serviceRequestId: src === 'Service request' ? str(p.serviceRequestId) : undefined });
      const justified = !!dup && src === 'Incident' && str(p.distinctScopeReason).length >= 10;
      checks.push({ label: 'No matching open job', ok: !dup || justified, detail: dup ? (justified ? `${dup.id} exists; distinct scope justified: "${str(p.distinctScopeReason)}"` : `${dup.id} (${dup.status}) already covers this source. Open it instead${src === 'Incident' ? ', or record a distinct-scope reason' : ''}.`) : 'Checked incident, PM occurrence and service request links' });
      changes.push(`Create ${type} job (Draft, ${p.priority}) on ${asset.id}: "${str(p.title)}"`);
      if (tpl) changes.push(`Bind template ${tpl.id}: ${tpl.tasks.length} task(s), ${tpl.tasks.filter((t) => t.evidence).length} needing evidence`);
      if (src !== 'Manual request') changes.push(`Link source: ${src} ${str(p.faultId || p.pmInstanceId || p.serviceRequestId || p.reworkOf)}`);
      changes.push('Open work orders +1. Equipment status, due targets and stock unchanged.');
    }
  } else if (input.actionType === 'wo_fulfil_part') {
    const pr = db.partRequests.find((x) => x.id === input.target.id);
    if (!pr) notFound = `Part request ${input.target.id} does not exist.`;
    wo = db.workOrders.find((w) => w.id === pr?.workOrderId);
    siteId = pr?.siteId;
    if (pr) {
      const mode = str(p.mode) || 'reserve';
      checks.push({ label: 'Request is waiting for stores', ok: ['Requested', 'Short'].includes(pr.status), detail: pr.status });
      if (mode === 'reserve') checks.push({ label: 'Stock available at the job site', ok: avail(db, pr.siteId, pr.partId) >= pr.qty, detail: `${avail(db, pr.siteId, pr.partId)} available, ${pr.qty} needed` });
      if (mode === 'transfer') {
        const from = str(p.fromSiteId);
        checks.push({ label: 'Source site is inside your scope', ok: !!from && inScope(user, db, from), detail: from || 'Choose a source site' });
        checks.push({ label: 'Source site differs and has stock', ok: !!from && from !== pr.siteId && avail(db, from, pr.partId) >= pr.qty, detail: from ? `${avail(db, from, pr.partId)} available at ${db.sites.find((s) => s.id === from)?.name}` : 'Choose a source site' });
      }
      changes.push(mode === 'short' ? `${pr.id}: ${pr.status} → Short (no stock change; the job blocker stays)` : mode === 'transfer' ? `Synthetic inter-site transfer of ${pr.qty} from ${p.fromSiteId} to ${pr.siteId}, then reserve. Total stock unchanged; nothing goes negative.` : `Reserve ${pr.qty} at ${pr.siteId}. On-hand unchanged; reserved +${pr.qty}.`);
      warnings.push('Labeled M09 fixture: full stock issue, return and procurement are delivered in M09.');
    }
  } else {
    wo = db.workOrders.find((w) => w.id === input.target.id);
    if (!wo) notFound = `Work order ${input.target.id} does not exist.`;
    siteId = wo?.siteId;
  }

  if (wo && !notFound) {
    const w = wo;
    const asset = db.assets.find((a) => a.id === w.assetId)!;
    switch (input.actionType) {
      case 'wo_triage': {
        tr('Triaged');
        const tplId = str(p.templateId) || w.templateId;
        const tpl = templateOf(db, tplId);
        checks.push({ label: 'Approved template applies to this asset and job type', ok: !!tpl && templatesFor(db, asset.typeId, w.type).some((t) => t.id === tpl.id), detail: tpl ? `${tpl.id} ${tpl.state}` : 'Choose a template' });
        const pri = (p.priority ?? w.priority) as Priority;
        checks.push({ label: 'Priority confirmed', ok: PRIORITIES.includes(pri), detail: pri });
        checks.push({ label: 'Scope recorded', ok: (w.scope ?? w.description).length >= 10 });
        if (w.faultId) { const f = db.faults.find((x) => x.id === w.faultId); const st = f ? incidentState(db, f) : 'missing'; checks.push({ label: 'Linked incident still open', ok: !!f && st !== 'Resolved' && st !== 'Cancelled / Duplicate', detail: `${w.faultId}: ${st}` }); }
        if (w.pmInstanceId) { const i = db.pmInstances.find((x) => x.id === w.pmInstanceId); checks.push({ label: 'Linked PM occurrence still open', ok: i?.status === 'Scheduled', detail: `${w.pmInstanceId}: ${i?.status ?? 'missing'}` }); }
        changes.push(`${w.id}: Draft → Triaged, priority ${w.priority}${pri !== w.priority ? ` → ${pri}` : ''}`);
        if (tpl && tpl.id !== w.templateId) changes.push(`Bind ${tpl.id} (${tpl.tasks.length} tasks)`);
        changes.push('Planner and supervisor notified to assign. No dispatch yet.');
        break;
      }
      case 'wo_assign': {
        const tech = db.technicians.find((t) => t.id === p.technicianId);
        const reassign = w.status === 'Assigned';
        checks.push({ label: 'Job is ready for (re)assignment', ok: ['Triaged', 'Assigned'].includes(w.status), detail: w.status });
        if (w.status === 'Triaged') tr('Assigned');
        checks.push({ label: 'Template bound', ok: !!w.templateId, detail: w.templateId ?? 'Triage binds a template first' });
        if (!tech) checks.push({ label: 'Technician selected', ok: false, detail: 'Choose a technician' });
        else {
          const c = candidatesFor(db, w).find((x) => x.tech.id === tech.id)!;
          checks.push({ label: 'Eligible: site, skill, shift, certification', ok: c.eligible, detail: c.eligible ? `${tech.name}, ${tech.grade}` : c.reasons.join('; ') });
          warnings.push(...c.warnings);
          const st = p.slotStart ? ms(String(p.slotStart)) : nowMs() + 30 * MIN;
          const clash = liveSlots(db).find((s) => s.workOrderId !== w.id && s.technicianIds.includes(tech.id) && overlaps([ms(s.start), ms(s.end)], [st, ms(defaultSlot(db, w, tech.id, new Date(st).toISOString()))]));
          if (clash) warnings.push(`${tech.name} already has a planned slot for ${clash.workOrderId} at this time. It will show in Planning conflicts; use Planning to pick a free slot.`);
          if (reassign) {
            checks.push({ label: 'Different technician', ok: tech.id !== w.assignedTechnicianId, detail: `Currently ${techName(db, w.assignedTechnicianId)}` });
            checks.push({ label: 'Reassignment reason recorded', ok: str(p.reason).length >= 5, detail: str(p.reason) || 'Reason required (5+ characters)' });
          }
          changes.push(reassign ? `Reassign ${w.id}: ${techName(db, w.assignedTechnicianId)} → ${tech.name}. Previous work, labor and evidence are kept.` : `${w.id}: Triaged → Assigned to ${tech.name}`);
          changes.push(`In-app notification to ${tech.name}. Slot ${p.slotStart ? String(p.slotStart) : 'start in 30 min'}; due target unchanged.`);
        }
        break;
      }
      case 'wo_start': {
        tr('In Progress');
        checks.push({ label: 'You are the assigned technician (or supervisor)', ok: ownsJob(user, w), detail: `Assigned to ${techName(db, w.assignedTechnicianId)}` });
        changes.push(`${w.id}: ${w.status} → In Progress; work start recorded`);
        changes.push(asset.availability === 'Breakdown' ? `${asset.id}: Breakdown → Maintenance (authorized work commencement). Downtime interval stays open.` : `${asset.id} stays ${asset.availability}`);
        break;
      }
      case 'wo_hold': {
        tr('On Hold');
        checks.push({ label: 'You are the assigned technician (or supervisor)', ok: ownsJob(user, w) });
        const reason = str(p.reason) as HoldReason;
        checks.push({ label: 'Hold reason recorded', ok: HOLD_REASONS.includes(reason) && str(p.note).length >= 5, detail: `${reason || 'reason missing'}; note 5+ characters` });
        const owner = db.users.find((u) => u.id === str(p.ownerUserId));
        checks.push({ label: 'Blocker owner is an internal user', ok: !!owner && owner.role !== 'customer', detail: owner ? `${owner.name}, ${ROLES[owner.role].label}` : 'Choose an owner' });
        if (reason === 'Parts Unavailable') { const open = partsOf(db, w.id).filter((x) => ['Requested', 'Short'].includes(x.status)); checks.push({ label: 'A part request documents the shortage', ok: open.length > 0, detail: open.length ? open.map((x) => x.id).join(', ') : 'Draft a part request first' }); }
        changes.push(`${w.id}: ${w.status} → On Hold (${reason}). Assignment kept.`);
        changes.push(`${reason === 'Parts Unavailable' ? 'Stores' : owner?.name ?? 'Owner'} notified; blocker visible in Command Center${w.faultId ? `, incident ${w.faultId} shows Blocked` : ''}${w.pmInstanceId ? ` and PM ${w.pmInstanceId}` : ''}.`);
        break;
      }
      case 'wo_resume': {
        tr('In Progress');
        checks.push({ label: 'You are the assigned technician (or supervisor)', ok: ownsJob(user, w) });
        const h = openHold(db, w.id);
        checks.push({ label: 'Open hold on record', ok: !!h, detail: h ? `${h.id} ${h.reason}` : 'No open hold' });
        if (h?.reason === 'Parts Unavailable') {
          const short = partsOf(db, w.id).filter((x) => ['Requested', 'Short', 'Purchase requested'].includes(x.status));
          checks.push({ label: 'Every required part is reserved or issued', ok: short.length === 0, detail: short.length ? `${short.map((x) => `${x.id} ${x.status}`).join(', ')}. Stores must confirm first; resume is blocked.` : 'Stores confirmed' });
        } else checks.push({ label: 'Resolution recorded', ok: str(p.resolution).length >= 5, detail: str(p.resolution) || 'Describe how the blocker was resolved' });
        changes.push(`${w.id}: On Hold → In Progress; hold ${h?.id ?? ''} closed with its interval kept`);
        break;
      }
      case 'wo_part_request': {
        checks.push({ label: 'Job accepts part requests', ok: ['Triaged', 'Assigned', 'In Progress', 'On Hold', 'Correction Required'].includes(w.status), detail: w.status });
        checks.push({ label: 'You are the assigned technician (or planner/supervisor)', ok: ownsJob(user, w) });
        const part = db.parts.find((x) => x.id === str(p.partId));
        const qty = Number(p.qty ?? 1);
        checks.push({ label: 'Catalog part selected', ok: !!part, detail: part ? `${part.partNumber} ${part.name}` : 'Choose a catalog part' });
        checks.push({ label: 'Quantity 1–10', ok: Number.isInteger(qty) && qty >= 1 && qty <= 10, detail: String(qty) });
        if (part) {
          checks.push({ label: 'Catalog compatibility with the asset type', ok: part.compatibleTypes.includes(asset.typeId), detail: `${part.compatibleTypes.join(', ')} vs ${asset.typeId}` });
          const dup = partsOf(db, w.id).find((x) => x.partId === part.id && ['Requested', 'Short', 'Reserved'].includes(x.status));
          checks.push({ label: 'No open request for the same part', ok: !dup, detail: dup ? `${dup.id} already ${dup.status}` : undefined });
          changes.push(`Create request: ${part.name} × ${qty} for ${w.id} (status Requested, routed to stores)`);
          changes.push(`Read-only stock at ${db.sites.find((s) => s.id === w.siteId)?.name}: ${avail(db, w.siteId, part.id)} available. Stock is NOT changed by this request.`);
        }
        break;
      }
      case 'wo_submit': {
        tr('Completed by Technician');
        checks.push({ label: 'You are the assigned technician', ok: ownsJob(user, w) });
        const gaps = submissionGaps(db, w);
        checks.push({ label: 'Record complete: required tasks, evidence, labor, parts', ok: gaps.length === 0, detail: gaps.length ? gaps.join('; ') : `${tasksOf(db, w.id).length} tasks, ${evidenceOf(db, w.id).length} evidence, ${(laborMinutes(db, w.id) / 60).toFixed(1)} h labor` });
        const ins = inspectionFor(db, w.id);
        const ig = ins ? inspectionGaps(db, ins) : [templateFor(db, asset) ? `Inspection checklist (${templateFor(db, asset)!.id} rev ${templateFor(db, asset)!.revision}) not started` : `No approved inspection template applies to ${asset.typeId}. Owner: Quality; an approved template is required before submission`];
        checks.push({ label: 'Inspection checklist complete (M08)', ok: ig.length === 0, detail: ig.join('; ') || `${ins!.templateId} rev ${ins!.templateRevision}: ${ins!.results.length} items recorded` });
        const v = (latestSubmission(db, w.id)?.version ?? 0) + 1;
        const others = db.workOrders.filter((x) => x.id !== w.id && x.assetId === w.assetId && ACTIVE_ON_ASSET.includes(x.status));
        changes.push(`Freeze submission v${v} with its inspection checklist; ${w.id}: ${w.status} → Awaiting Review; review queued for quality`);
        changes.push(asset.availability === 'Maintenance' && !others.length ? `${asset.id}: Maintenance → Awaiting Authorized Release. Not Available until an authorized M08 release.` : `${asset.id} stays ${asset.availability}${others.length ? ` (other active job ${others.map((x) => x.id).join(', ')})` : ''}`);
        break;
      }
      case 'wo_request_correction': {
        tr('Correction Required');
        const sub = latestSubmission(db, w.id);
        checks.push({ label: 'Latest submission is pending review', ok: sub?.outcome === 'Pending', detail: sub ? `v${sub.version} ${sub.outcome}` : 'No submission' });
        checks.push({ label: 'Specific reason recorded', ok: str(p.reason).length >= 10, detail: str(p.reason) || 'Reason required (10+ characters)' });
        const ids = (Array.isArray(p.taskIds) ? p.taskIds : []).map(String);
        const valid = ids.filter((id) => tasksOf(db, w.id).some((t) => t.id === id));
        checks.push({ label: 'Affected tasks selected', ok: valid.length > 0 && valid.length === ids.length, detail: valid.length ? valid.join(', ') : 'Select at least one task to reopen' });
        changes.push(`Submission v${sub?.version}: Pending → Correction requested (kept on record)`);
        changes.push(`Reopen ${valid.length} task(s); ${w.id} → Correction Required; technician notified`);
        if (asset.availability === 'Awaiting Authorized Release') changes.push(`${asset.id}: Awaiting Authorized Release → Maintenance`);
        break;
      }
      case 'wo_close': {
        tr('Closed');
        const gaps = closureGaps(db, w);
        checks.push({ label: 'Closure prerequisites verified', ok: gaps.length === 0, detail: gaps.join('; ') || `Review ${reviewOf(db, w.id)?.id} approved; ${latestSubmission(db, w.id)?.verificationRef}` });
        changes.push(`${w.id}: Awaiting Review → Closed (administrative). History, evidence and report kept.`);
        if (w.pmInstanceId) changes.push(`Propagate one verified completion to PM ${w.pmInstanceId} (M04 derives the next due once).`);
        if (w.faultId) changes.push(`Incident ${w.faultId} derives Awaiting Verification until equipment is released (M03 resolves).`);
        changes.push(`${asset.id} stays ${asset.availability}; downtime stays open until an authorized release.`);
        const reserved = partsOf(db, w.id).filter((x) => x.status === 'Reserved');
        if (reserved.length) warnings.push(`${reserved.map((x) => x.id).join(', ')} still reserved, not issued. Stores reconciles in M09.`);
        break;
      }
      case 'wo_cancel': {
        tr('Cancelled');
        checks.push({ label: 'Cancellation reason recorded', ok: str(p.reason).length >= 10, detail: str(p.reason) || 'Reason required (10+ characters)' });
        const issued = partsOf(db, w.id).filter((x) => x.status === 'Issued');
        checks.push({ label: 'No issued parts outstanding', ok: issued.length === 0, detail: issued.length ? `${issued.map((x) => x.id).join(', ')} issued; return through stores (M09) first` : undefined });
        const reserved = partsOf(db, w.id).filter((x) => ['Reserved', 'Requested', 'Short'].includes(x.status));
        changes.push(`${w.id}: ${w.status} → Cancelled. History, labor (${(laborMinutes(db, w.id) / 60).toFixed(1)} h) and evidence kept.`);
        if (reserved.length) changes.push(`Release ${reserved.map((x) => x.id).join(', ')} (reservations returned to available stock; nothing lost)`);
        if (w.pmInstanceId) changes.push(`PM ${w.pmInstanceId} stays due with its original target (no job).`);
        if (w.faultId) changes.push(`Incident ${w.faultId} unlinked; it needs another job or disposition.`);
        changes.push(`${asset.id} stays ${asset.availability}. Cancellation never releases equipment.`);
        break;
      }
    }
  }

  const permitted = can(user.role, perm);
  const scoped = !siteId || inScope(user, db, siteId);
  checks.unshift(
    { label: 'Your role is authorized', ok: permitted, detail: permitted ? ROLES[user.role].label : `Requires ${roleLabels(perm)}` },
    { label: 'Target is inside your site scope', ok: scoped, detail: siteId ? db.sites.find((x) => x.id === siteId)?.name : 'Not site-specific' },
  );
  if (notFound) checks.push({ label: 'Target exists', ok: false, detail: notFound });
  return { checks, warnings, changes, perm, siteId, notFound, wo, ok: checks.every((c) => c.ok) };
}

// ---------- helpers used inside transactions ----------
type AuditFn = (a: Omit<AuditEntry, 'id' | 'at' | 'actorUserId' | 'actorRole' | 'via'>) => void;
function move(x: WorkOrder, to: WOStatus, by: ID, note?: string) { x.history.push({ at: nowISO(), from: x.status, to, by, note }); x.status = to; x.version++; }
function setAvail(a: Asset, to: Asset['availability'], audit: AuditFn, why: string) {
  if (a.availability === to) return;
  const from = a.availability; a.availability = to; a.availabilitySince = nowISO(); a.version++;
  audit({ action: 'Availability changed', entity: 'asset', entityId: a.id, detail: why, before: from, after: to, outcome: 'success' });
}
function notify(d: DB, toRole: User['role'], siteId: ID | undefined, title: string, body: string, woId: ID, key: string, ruleId: string, severity: 'info' | 'warning' | 'critical' = 'info') {
  if (d.notifications.some((n) => n.dedupeKey === key)) return;
  d.notifications.push({ id: nextId(d, 'N'), at: nowISO(), toRole, toSiteId: siteId, title, body, severity, link: { kind: 'workOrder', id: woId }, ruleId, read: false, dedupeKey: key });
}
const run = (d: DB, ruleId: string, key: string, detail: string, outcome: 'Executed' | 'Skipped (duplicate)' | 'Failed' = 'Executed') => d.automationRuns.push({ id: nextId(d, 'RUN'), ruleId, at: nowISO(), idempotencyKey: key, outcome, detail });

export function executeWo(user: User, pv: ActionPreviewRecord, via: AuditEntry['via']): Receipt {
  const p = pv.params;
  const ids: ID[] = [];
  let propagatePm: { occurrenceId: ID; verification: string; woId: ID } | undefined;
  const receipt = store.transact(user, via, (d, audit0): Receipt => {
    const audit: AuditFn = (a) => { audit0({ outcome: 'success', ...a }); ids.push(`AUD-${String(d.counters.AUD ?? 0).padStart(6, '0')}`); };
    let resultRef = '';
    let message = '';
    const w = d.workOrders.find((x) => x.id === (pv.actionType === 'wo_fulfil_part' ? d.partRequests.find((r) => r.id === pv.target.id)?.workOrderId : pv.target.id));
    const asset = w ? d.assets.find((a) => a.id === w.assetId)! : undefined;
    switch (pv.actionType) {
      case 'wo_create_draft': {
        const a = d.assets.find((x) => x.id === String(p.assetId))!;
        const src = (str(p.source) || 'Manual request') as WorkOrder['source'];
        const pri = p.priority as Priority;
        const cust = d.customers.find((c) => c.id === a.customerId);
        const sla = d.slaPolicies.find((x) => x.id === cust?.slaPolicyId);
        const inst = src === 'PM occurrence' ? d.pmInstances.find((i) => i.id === str(p.pmInstanceId)) : undefined;
        const x: WorkOrder = {
          id: nextId(d, 'WO'), title: str(p.title), type: p.type as WOType, assetId: a.id, siteId: a.siteId, customerId: a.customerId, priority: pri, status: 'Draft', createdAt: nowISO(), createdBy: user.id,
          faultId: src === 'Incident' ? str(p.faultId) : undefined, pmInstanceId: inst?.id, serviceRequestId: src === 'Service request' ? str(p.serviceRequestId) : undefined, reworkOf: src === 'Follow-up' ? str(p.reworkOf) : undefined,
          dueAt: inst ? inst.dueAt : new Date(nowMs() + ({ P1: 8, P2: 24, P3: 72, P4: 120 }[pri]) * HOUR).toISOString(),
          slaDueAt: p.type === 'Corrective' && sla ? new Date(nowMs() + sla.restoreHours[pri] * HOUR).toISOString() : undefined,
          estimatedHours: Number(p.estimatedHours ?? 2), loggedHours: 0, description: str(p.scope), scope: str(p.scope), originalReport: str(p.originalReport) || str(p.title), source: src,
          templateId: p.templateId ? str(p.templateId) : undefined, distinctScopeReason: str(p.distinctScopeReason) || undefined,
          version: 1, origin: p.aiDrafted ? 'AI draft (approved)' : 'Manual',
          history: [{ at: nowISO(), from: null, to: 'Draft', by: user.id, note: `${src}${p.aiDrafted ? '; AI-proposed fields reviewed in preview' : ''}` }],
        };
        d.workOrders.push(x);
        if (x.templateId) d.woTasks.push(...tasksFromTemplate(d, x.id, x.templateId));
        if (x.faultId) { const f = d.faults.find((y) => y.id === x.faultId)!; if (!f.workOrderId) { f.workOrderId = x.id; f.status = 'Linked to work order'; } f.version++; }
        if (inst) { inst.workOrderId = x.id; inst.version = (inst.version ?? 1) + 1; }
        if (x.serviceRequestId) { const r = d.serviceRequests.find((y) => y.id === x.serviceRequestId)!; r.workOrderId ??= x.id; r.status = 'Linked to work order'; }
        notify(d, 'supervisor', x.siteId, `New draft ${x.id}`, `${x.type} ${x.priority} on ${x.assetId}: ${x.title}. Needs triage.`, x.id, `wo-draft:${x.id}`, 'AR-28');
        run(d, 'AR-28', `wo-draft:${src}:${x.faultId ?? x.pmInstanceId ?? x.serviceRequestId ?? x.reworkOf ?? x.id}`, `${x.id} drafted from ${src}; supervisor notified.`);
        audit({ action: 'Work order draft created', entity: 'workOrder', entityId: x.id, detail: `${x.type} ${x.priority} on ${x.assetId}: ${x.title} (${src})`, before: 'none', after: 'Draft' });
        resultRef = x.id; message = `Draft ${x.id} created. It needs triage before assignment.`;
        break;
      }
      case 'wo_triage': {
        const x = w!;
        const tplId = str(p.templateId) || x.templateId!;
        if (tplId !== x.templateId) {
          const kept = d.woTasks.filter((t) => t.workOrderId === x.id && t.status === 'Done').length;
          if (!kept) { d.woTasks = d.woTasks.filter((t) => t.workOrderId !== x.id); d.woTasks.push(...tasksFromTemplate(d, x.id, tplId)); }
          x.templateId = tplId;
        }
        if (!d.woTasks.some((t) => t.workOrderId === x.id)) d.woTasks.push(...tasksFromTemplate(d, x.id, tplId));
        const before = x.priority;
        if (p.priority) x.priority = p.priority as Priority;
        move(x, 'Triaged', user.id, `Priority ${x.priority}${before !== x.priority ? ` (was ${before})` : ''}; template ${tplId}`);
        notify(d, 'planner', x.siteId, `Ready to assign: ${x.id}`, `${x.id} triaged (${x.priority}). Propose an eligible technician.`, x.id, `wo-triaged:${x.id}`, 'AR-28');
        audit({ action: 'Work order triaged', entity: 'workOrder', entityId: x.id, detail: `Priority ${x.priority}; template ${tplId}`, before: 'Draft', after: 'Triaged' });
        resultRef = x.id; message = `${x.id} triaged. Assign an eligible technician next.`;
        break;
      }
      case 'wo_assign': {
        const x = w!;
        const tech = d.technicians.find((t) => t.id === p.technicianId)!;
        const prev = x.assignedTechnicianId;
        const slot = p.slotStart ? String(p.slotStart) : new Date(nowMs() + 30 * MIN).toISOString();
        if (x.status === 'Triaged') move(x, 'Assigned', user.id, `Assigned to ${tech.name}`);
        else { x.history.push({ at: nowISO(), from: x.status, to: x.status, by: user.id, note: `Reassigned ${techName(d, prev)} → ${tech.name}: ${str(p.reason)}` }); x.version++; }
        x.assignedTechnicianId = tech.id; x.scheduledStart = slot;
        bookSlot(d, x, [tech.id], slot, defaultSlot(d, x, tech.id, slot), user.id);
        (x.assignmentHistory ??= []).push({ at: nowISO(), technicianId: tech.id, by: user.id, reason: str(p.reason) || undefined, slotStart: slot });
        for (const ap of d.proposals.filter((y) => y.workOrderId === x.id && y.status === 'Awaiting approval')) { ap.status = 'Rejected'; ap.decidedBy = user.id; ap.decidedAt = nowISO(); }
        notify(d, 'technician', x.siteId, `Job assigned: ${x.id}`, `${tech.name}: ${x.title} on ${x.assetId}.`, x.id, `wo-assign:${x.id}:${tech.id}`, 'AR-29');
        run(d, 'AR-29', `wo-assign:${x.id}:${tech.id}`, `${x.id} → ${tech.name}; in-app notification.`);
        audit({ action: prev ? 'Work order reassigned' : 'Work order assigned', entity: 'workOrder', entityId: x.id, detail: `${tech.name}${prev ? ` (was ${techName(d, prev)}): ${str(p.reason)}` : ''}`, before: prev ? techName(d, prev) : 'Triaged', after: tech.name });
        resultRef = x.id; message = `${x.id} assigned to ${tech.name}.`;
        break;
      }
      case 'wo_start': {
        const x = w!;
        const from = x.status;
        move(x, 'In Progress', user.id, from === 'Correction Required' ? 'Correction work started' : 'Assignment accepted; work started');
        x.repairStartedAt ??= nowISO();
        if (asset!.availability === 'Breakdown') setAvail(asset!, 'Maintenance', audit, `Authorized work started on ${x.id}; downtime interval stays open`);
        audit({ action: 'Work started', entity: 'workOrder', entityId: x.id, detail: `${user.name}`, before: from, after: 'In Progress' });
        resultRef = x.id; message = `${x.id} is in progress.`;
        break;
      }
      case 'wo_hold': {
        const x = w!;
        const reason = p.reason as HoldReason;
        const from = x.status;
        move(x, 'On Hold', user.id, `Hold reason: ${reason}`);
        x.holdReason = reason; x.holdNote = str(p.note);
        const h = { id: nextId(d, 'HLD'), workOrderId: x.id, reason, note: str(p.note), ownerUserId: str(p.ownerUserId), openedAt: nowISO(), nextReviewAt: new Date(nowMs() + Number(p.nextReviewHours ?? 24) * HOUR).toISOString() };
        d.woHolds.push(h);
        for (const r of d.partRequests.filter((y) => y.workOrderId === x.id && y.status === 'Requested' && reason === 'Parts Unavailable')) r.status = 'Short';
        const owner = d.users.find((u) => u.id === h.ownerUserId)!;
        notify(d, reason === 'Parts Unavailable' ? 'storekeeper' : owner.role, x.siteId, `Blocked: ${x.id}`, `${reason}: ${h.note}`, x.id, `wo-hold:${h.id}`, 'AR-30', 'warning');
        run(d, 'AR-30', `wo-hold:${h.id}`, `${x.id} on hold (${reason}); ${owner.name} owns the blocker.`);
        audit({ action: 'Work order put on hold', entity: 'workOrder', entityId: x.id, detail: `${reason}: ${h.note} (owner ${owner.name})`, before: from, after: 'On Hold' });
        resultRef = h.id; message = `${x.id} on hold (${reason}). Blocker ${h.id} owned by ${owner.name}.`;
        break;
      }
      case 'wo_resume': {
        const x = w!;
        const h = d.woHolds.find((y) => y.workOrderId === x.id && !y.resolvedAt)!;
        h.resolvedAt = nowISO(); h.resolution = h.reason === 'Parts Unavailable' ? `Stores confirmed: ${d.partRequests.filter((r) => r.workOrderId === x.id).map((r) => `${r.id} ${r.status}`).join(', ')}` : str(p.resolution);
        move(x, 'In Progress', user.id, `Resumed: ${h.resolution}`);
        x.holdReason = undefined; x.holdNote = undefined;
        audit({ action: 'Work resumed', entity: 'workOrder', entityId: x.id, detail: `${h.id} closed after ${Math.round((ms(h.resolvedAt) - ms(h.openedAt)) / MIN)} min: ${h.resolution}`, before: 'On Hold', after: 'In Progress' });
        resultRef = x.id; message = `${x.id} resumed. Hold ${h.id} closed.`;
        break;
      }
      case 'wo_part_request': {
        const x = w!;
        const id = `PR-${String(600 + d.partRequests.length).padStart(3, '0')}`;
        d.partRequests.push({ id, workOrderId: x.id, partId: str(p.partId), siteId: x.siteId, qty: Number(p.qty ?? 1), status: 'Requested', requestedAt: nowISO(), requestedBy: user.id, reason: str(p.reason) || undefined });
        x.version++;
        notify(d, 'storekeeper', x.siteId, `Part request ${id}`, `${x.id}: ${d.parts.find((y) => y.id === p.partId)?.name} × ${p.qty ?? 1}.`, x.id, `wo-part:${id}`, 'AR-30');
        audit({ action: 'Part request drafted', entity: 'partRequest', entityId: id, detail: `${x.id}: ${p.partId} × ${p.qty ?? 1}. No stock change.`, before: 'none', after: 'Requested' });
        resultRef = id; message = `${id} sent to stores. Stock is unchanged until stores acts.`;
        break;
      }
      case 'wo_fulfil_part': {
        const r = d.partRequests.find((y) => y.id === pv.target.id)!;
        const mode = str(p.mode) || 'reserve';
        const before = r.status;
        const st = (site: ID) => d.stock.find((s) => s.siteId === site && s.partId === r.partId)!;
        if (mode === 'transfer') { const from = st(str(p.fromSiteId)); from.onHand -= r.qty; const to = st(r.siteId); to.onHand += r.qty; }
        if (mode !== 'short') { st(r.siteId).reserved += r.qty; r.status = 'Reserved'; } else r.status = 'Short';
        r.fixtureNote = mode === 'short' ? 'Stores confirmed shortage (M09 fixture)' : mode === 'transfer' ? `Synthetic inter-site transfer receipt from ${p.fromSiteId} (M09 fixture)` : 'Reserved at site (M09 fixture)';
        if (w) w.version++;
        if (mode !== 'short' && w) notify(d, 'technician', w.siteId, `Part ready: ${r.id}`, `${w.id} can resume once all parts are confirmed.`, w.id, `wo-part-ready:${r.id}`, 'AR-30');
        audit({ action: 'Stores response recorded (M09 fixture)', entity: 'partRequest', entityId: r.id, detail: r.fixtureNote, before, after: r.status });
        resultRef = r.id; message = `${r.id} ${r.status}. ${r.fixtureNote}.`;
        break;
      }
      case 'wo_submit': {
        const x = w!;
        const prev = latestSubmission(d, x.id);
        const v = (prev?.version ?? 0) + 1;
        move(x, 'Completed by Technician', user.id, 'Technician completed work');
        x.technicianCompletedAt = nowISO();
        move(x, 'Awaiting Review', 'SYSTEM', `Submission v${v} routed to review (AR-31)`);
        const tasks = d.woTasks.filter((t) => t.workOrderId === x.id);
        const sub = { id: nextId(d, 'SUB'), workOrderId: x.id, version: v, submittedAt: nowISO(), submittedBy: user.id, tasksDone: tasks.filter((t) => t.status === 'Done').length, tasksRequired: tasks.filter((t) => t.required).length,
          evidenceIds: d.woEvidence.filter((e) => e.workOrderId === x.id).map((e) => e.id), laborMinutes: laborMinutes(d, x.id), outcome: 'Pending' as const };
        const ins = d.inspections.find((i) => i.id === inspectionFor(d, x.id)?.id);
        if (ins) { ins.state = 'Submitted'; ins.forSubmission = v; ins.submittedAt = nowISO(); ins.submittedBy = user.id; ins.version++; Object.assign(sub, { inspectionRef: `${ins.id} · ${ins.templateId} rev ${ins.templateRevision}`, inspectionSnapshot: ins.results.map((r) => ({ ...r })) }); }
        d.woSubmissions.push(sub);
        const rv = reviewOf(d, x.id);
        // One review per job; a resubmission opens a new revision on it (the old version stays on the submission record).
        if (rv && rv.status !== 'Approved') { rv.status = 'Pending'; rv.submittedAt = nowISO(); rv.missingItems = []; rv.revision = v; }
        else d.reviews.push({ id: nextId(d, 'QR'), workOrderId: x.id, assetId: x.assetId, submittedAt: nowISO(), reviewerRole: 'quality', status: 'Pending', missingItems: [], revision: v });
        const others = d.workOrders.filter((y) => y.id !== x.id && y.assetId === x.assetId && ACTIVE_ON_ASSET.includes(y.status));
        if (asset!.availability === 'Maintenance' && !others.length) setAvail(asset!, 'Awaiting Authorized Release', audit, `Work submitted on ${x.id}; awaiting authorized release (M08). Downtime stays open.`);
        notify(d, 'quality', x.siteId, `Review needed: ${x.id} v${v}`, `${x.assetId}: submission v${v}. Release only through M08.`, x.id, `wo-submit:${x.id}:v${v}`, 'AR-31');
        run(d, 'AR-31', `wo-submit:${x.id}:v${v}`, `${x.id} v${v} frozen and routed to quality; no release.`);
        audit({ action: 'Work submitted for review', entity: 'workOrder', entityId: x.id, detail: `Submission ${sub.id} v${v}: ${sub.tasksDone} tasks, ${sub.evidenceIds.length} evidence, ${(sub.laborMinutes / 60).toFixed(1)} h`, before: 'In Progress', after: 'Awaiting Review' });
        resultRef = sub.id; message = `${x.id} submitted (v${v}). Awaiting review; ${x.assetId} is ${asset!.availability}.`;
        break;
      }
      case 'wo_request_correction': {
        const x = w!;
        const sub = d.woSubmissions.find((s) => s.id === latestSubmission(d, x.id)!.id)!;
        const taskIds = (p.taskIds as string[]).map(String);
        sub.outcome = 'Correction requested'; sub.decidedBy = user.id; sub.decidedAt = nowISO(); sub.reason = str(p.reason); sub.reopenedTaskIds = taskIds;
        for (const t of d.woTasks.filter((y) => taskIds.includes(y.id))) { t.status = 'Reopened'; t.completedAt = undefined; }
        const rv = reviewOf(d, x.id); if (rv) { rv.status = 'Correction requested'; rv.missingItems = [str(p.reason)]; rv.decidedBy = user.id; rv.decidedAt = nowISO(); }
        const owner = d.users.find((u) => u.technicianId && u.technicianId === x.assignedTechnicianId)?.id ?? user.id;
        const fid = nextId(d, 'QF');
        d.qFindings.push({ id: fid, reviewId: rv?.id ?? '', workOrderId: x.id, submissionVersion: sub.version, itemRef: str(p.itemRef) || taskIds.join(', '), type: p.type === 'Deviation' ? 'Deviation' : p.type === 'Administrative gap' ? 'Administrative gap' : 'Evidence gap', severity: p.severity === 'Major' ? 'Major' : 'Minor', description: str(p.reason), correction: str(p.correction) || `Re-record ${taskIds.join(', ')} and resubmit`, owner, status: 'Open', createdBy: user.id, at: nowISO() });
        d.qDecisions.push({ id: nextId(d, 'QD'), reviewId: rv?.id ?? '', workOrderId: x.id, submissionVersion: sub.version, outcome: 'Correction requested', by: user.id, note: `${fid}: ${str(p.reason)}`, at: nowISO() });
        const ins = d.inspections.find((i) => i.id === inspectionFor(d, x.id)?.id); if (ins) { ins.state = 'In Progress'; ins.version++; }
        move(x, 'Correction Required', user.id, `Correction: ${str(p.reason)}`);
        if (asset!.availability === 'Awaiting Authorized Release') setAvail(asset!, 'Maintenance', audit, `Correction requested on ${x.id}`);
        notify(d, 'technician', x.siteId, `Correction requested: ${x.id}`, str(p.reason), x.id, `wo-correct:${x.id}:v${sub.version}`, 'AR-32', 'warning');
        run(d, 'AR-32', `wo-correct:${x.id}:v${sub.version}`, `${taskIds.length} task(s) reopened; technician notified; v${sub.version} kept.`);
        audit({ action: 'Correction requested', entity: 'workOrder', entityId: x.id, detail: `v${sub.version}: ${str(p.reason)} (reopened ${taskIds.join(', ')})`, before: 'Awaiting Review', after: 'Correction Required' });
        resultRef = x.id; message = `Correction requested on ${x.id}. Submission v${sub.version} kept; ${taskIds.length} task(s) reopened.`;
        break;
      }
      case 'wo_close': {
        const x = w!;
        const sub = latestSubmission(d, x.id)!;
        move(x, 'Closed', user.id, `Administrative closure; review ${sub.verificationRef}`);
        x.closedAt = nowISO();
        x.closure = { at: nowISO(), by: user.id, reviewRef: sub.verificationRef!, note: str(p.note) || 'Closure prerequisites verified' };
        if (x.pmInstanceId) propagatePm = { occurrenceId: x.pmInstanceId, verification: sub.verificationRef!, woId: x.id };
        run(d, 'AR-33', `wo-close:${x.id}`, `${x.id} closed with ${sub.verificationRef}; ${x.assetId} stays ${asset!.availability}${x.pmInstanceId ? '; PM completion queued once' : ''}.`);
        audit({ action: 'Work order closed (administrative)', entity: 'workOrder', entityId: x.id, detail: `Review ${sub.verificationRef}; asset ${x.assetId} ${asset!.availability}, downtime unchanged`, before: 'Awaiting Review', after: 'Closed' });
        resultRef = x.id; message = `${x.id} closed. ${x.assetId} stays ${asset!.availability} until an authorized release.`;
        break;
      }
      case 'wo_cancel': {
        const x = w!;
        const from = x.status;
        for (const r of d.partRequests.filter((y) => y.workOrderId === x.id && ['Reserved', 'Requested', 'Short'].includes(y.status))) {
          if (r.status === 'Reserved') { const s = d.stock.find((y) => y.siteId === r.siteId && y.partId === r.partId); if (s) s.reserved = Math.max(0, s.reserved - r.qty); }
          r.status = 'Released';
        }
        const h = d.woHolds.find((y) => y.workOrderId === x.id && !y.resolvedAt); if (h) { h.resolvedAt = nowISO(); h.resolution = 'Job cancelled'; }
        move(x, 'Cancelled', user.id, `Cancelled: ${str(p.reason)}`);
        x.cancelReason = str(p.reason); x.closedAt = nowISO();
        if (x.faultId) { const f = d.faults.find((y) => y.id === x.faultId); if (f && f.workOrderId === x.id) { f.workOrderId = undefined; f.status = 'Open'; f.version++; } }
        if (x.pmInstanceId) { const i = d.pmInstances.find((y) => y.id === x.pmInstanceId); if (i && i.workOrderId === x.id) { i.workOrderId = undefined; i.version = (i.version ?? 1) + 1; } }
        audit({ action: 'Work order cancelled', entity: 'workOrder', entityId: x.id, detail: str(p.reason), before: from, after: 'Cancelled' });
        resultRef = x.id; message = `${x.id} cancelled. History kept; equipment status unchanged.`;
        break;
      }
    }
    const pr = d.previews.find((y) => y.id === pv.id)!;
    pr.status = 'Executed'; pr.resultRef = resultRef;
    d.idempotency[`preview:${pv.id}`] = { at: nowISO(), resultRef };
    return { previewId: pv.id, actionType: pv.actionType, resultRef, message, auditIds: ids, replayed: false };
  });
  // Closure propagation (AR-33): M04 records the verified completion once; failures are visible, never silent.
  if (propagatePm) {
    try {
      const r = recordVerifiedCompletion(AUTOMATION, { occurrenceId: propagatePm.occurrenceId, verification: propagatePm.verification, eventId: `wo-close:${propagatePm.woId}` }, 'Automation');
      receipt.message += r.replayed ? ` PM ${propagatePm.occurrenceId} was already complete (no duplicate).` : ` PM ${propagatePm.occurrenceId} completed ${r.onTime ? 'on time' : `${r.lateDays} d late`}; next ${r.nextOccurrenceId ?? 'not created'}.`;
    } catch (e) {
      store.meta(AUTOMATION, 'Automation', (d) => run(d, 'AR-33', `wo-close-pm:${propagatePm!.woId}`, `PM propagation failed: ${(e as Error).message}. Manual follow-up required.`, 'Failed'));
      receipt.message += ` PM propagation needs manual follow-up: ${(e as Error).message}`;
    }
  }
  return receipt;
}

// ======================= direct, validated record-keeping =======================
function guardJob(user: User, woId: ID, states: WOStatus[], what: string): WorkOrder {
  const db = store.get();
  const w = db.workOrders.find((x) => x.id === woId);
  const reject = (code: 'unauthorized' | 'validation' | 'not_found', msg: string): never => {
    store.meta(user, 'UI', (_d, audit) => audit({ action: `${what} rejected`, entity: 'workOrder', entityId: woId, detail: msg, outcome: 'rejected' }));
    throw new ActionError(code, msg);
  };
  if (!w) return reject('not_found', `Work order ${woId} not found.`);
  if (!inScope(user, db, w.siteId)) reject('unauthorized', `${woId} is outside your site scope.`);
  if (!ownsJob(user, w)) reject('unauthorized', `${woId} is not assigned to you.`);
  if (!states.includes(w.status)) reject('validation', `${what} is not allowed while ${woId} is ${w.status}.`);
  return w;
}

export function logLabor(user: User, woId: ID, e: { start: string; end: string; category: WOLaborCategory; note?: string; technicianId?: ID }) {
  if (!can(user.role, 'wo.execute')) throw new ActionError('unauthorized', `${ROLES[user.role].label} cannot record labor. Requires ${roleLabels('wo.execute')}.`);
  const w = guardJob(user, woId, ['In Progress', 'On Hold', 'Correction Required'], 'Labor entry');
  const tech = user.role === 'technician' ? user.technicianId! : (e.technicianId ?? w.assignedTechnicianId);
  if (!tech || !(w.assignmentHistory ?? []).some((a) => a.technicianId === tech) && w.assignedTechnicianId !== tech) throw new ActionError('validation', `${techName(store.get(), tech)} has no assignment on ${woId}.`);
  const probs = laborProblems(store.get(), tech, e.start, e.end);
  if (ms(e.start) < ms(w.createdAt)) probs.push('Start is before the job was created');
  if (probs.length) {
    store.meta(user, 'UI', (_d, audit) => audit({ action: 'Labor entry rejected', entity: 'workOrder', entityId: woId, detail: probs.join('; '), outcome: 'rejected' }));
    throw new ActionError('validation', probs.join('; '));
  }
  return store.transact(user, 'UI', (d, audit) => {
    const id = nextId(d, 'LAB');
    const minutes = Math.round((ms(e.end) - ms(e.start)) / MIN);
    d.woLabor.push({ id, workOrderId: woId, technicianId: tech, start: e.start, end: e.end, minutes, category: e.category, source: user.role === 'technician' ? 'Technician entry' : 'Supervisor entry', note: e.note, status: 'Valid', createdBy: user.id, createdAt: nowISO() });
    const x = d.workOrders.find((y) => y.id === woId)!;
    x.loggedHours = Math.round((laborMinutes(d, woId) / 60) * 100) / 100; x.version++;
    audit({ action: 'Labor recorded', entity: 'workOrder', entityId: woId, detail: `${id}: ${minutes} min ${e.category} by ${techName(d, tech)}`, outcome: 'success' });
    return id;
  });
}
export type WOLaborCategory = 'Repair' | 'Diagnosis' | 'Travel' | 'Waiting';

export function correctLabor(user: User, entryId: ID, e: { start: string; end: string; reason: string }) {
  const db = store.get();
  const old = db.woLabor.find((l) => l.id === entryId && l.status === 'Valid');
  if (!old) throw new ActionError('not_found', `Labor entry ${entryId} not found or already superseded.`);
  guardJob(user, old.workOrderId, ['In Progress', 'On Hold', 'Correction Required'], 'Labor correction');
  if (str(e.reason).length < 5) throw new ActionError('validation', 'A correction reason (5+ characters) is required.');
  const probs = laborProblems(db, old.technicianId, e.start, e.end, old.id);
  if (probs.length) throw new ActionError('validation', probs.join('; '));
  return store.transact(user, 'UI', (d, audit) => {
    const o = d.woLabor.find((l) => l.id === entryId)!;
    o.status = 'Superseded';
    const id = nextId(d, 'LAB');
    const minutes = Math.round((ms(e.end) - ms(e.start)) / MIN);
    d.woLabor.push({ ...o, id, start: e.start, end: e.end, minutes, status: 'Valid', correctionOf: o.id, correctionReason: e.reason, createdBy: user.id, createdAt: nowISO() });
    const x = d.workOrders.find((y) => y.id === o.workOrderId)!;
    x.loggedHours = Math.round((laborMinutes(d, x.id) / 60) * 100) / 100; x.version++;
    audit({ action: 'Labor corrected', entity: 'workOrder', entityId: x.id, detail: `${o.id} (${o.minutes} min) superseded by ${id} (${minutes} min): ${e.reason}`, before: `${o.minutes} min`, after: `${minutes} min`, outcome: 'success' });
    return id;
  });
}

export function recordEvidence(user: User, woId: ID, e: { kind: WOEvidence['kind']; label: string; text?: string; taskId?: ID }) {
  if (!can(user.role, 'wo.execute')) throw new ActionError('unauthorized', `${ROLES[user.role].label} cannot add job evidence.`);
  guardJob(user, woId, ['In Progress', 'On Hold', 'Correction Required'], 'Evidence');
  if (str(e.label).length < 3) throw new ActionError('validation', 'Give the evidence a label (3+ characters).');
  if (e.kind !== 'Photo (synthetic demo)' && str(e.text).length < 3) throw new ActionError('validation', 'Enter the note, measurement or transcript text. Nothing is generated for you.');
  if (e.taskId && !store.get().woTasks.some((t) => t.id === e.taskId && t.workOrderId === woId)) throw new ActionError('validation', `Task ${e.taskId} is not on ${woId}.`);
  return store.transact(user, 'UI', (d, audit) => {
    const id = nextId(d, 'EVD');
    d.woEvidence.push({ id, workOrderId: woId, taskId: e.taskId, kind: e.kind, label: str(e.label), text: e.text ? str(e.text) : undefined, authorId: user.id, at: nowISO(), synthetic: true });
    d.workOrders.find((y) => y.id === woId)!.version++;
    audit({ action: 'Evidence attached', entity: 'workOrder', entityId: woId, detail: `${id} ${e.kind}: ${str(e.label)}${e.taskId ? ` (task ${e.taskId})` : ''}`, outcome: 'success' });
    return id;
  });
}

export function completeTask(user: User, woId: ID, taskId: ID, outcome: 'Done' | 'Not applicable', note?: string) {
  if (!can(user.role, 'wo.execute')) throw new ActionError('unauthorized', `${ROLES[user.role].label} cannot record task outcomes.`);
  guardJob(user, woId, ['In Progress', 'Correction Required'], 'Task outcome');
  const db = store.get();
  const t = db.woTasks.find((x) => x.id === taskId && x.workOrderId === woId);
  if (!t) throw new ActionError('not_found', `Task ${taskId} not found on ${woId}.`);
  if (t.status === 'Done' || t.status === 'Not applicable') throw new ActionError('validation', `${t.label} is already ${t.status}.`);
  if (outcome === 'Not applicable' && t.required && (user.role !== 'supervisor' || str(note).length < 10)) throw new ActionError('validation', 'A required task can be marked not applicable only by a supervisor, with a recorded exception (10+ characters).');
  if (outcome === 'Done' && t.evidenceRequired && !evidenceOf(db, woId).some((e) => e.taskId === taskId)) throw new ActionError('validation', `Attach evidence to "${t.label}" first. Required by ${t.templateId}.`);
  return store.transact(user, 'UI', (d, audit) => {
    const x = d.woTasks.find((y) => y.id === taskId)!;
    const before = x.status;
    x.status = outcome; x.note = note ? str(note) : x.note; x.completedBy = user.id; x.completedAt = nowISO();
    d.workOrders.find((y) => y.id === woId)!.version++;
    audit({ action: 'Task outcome recorded', entity: 'workOrder', entityId: woId, detail: `${taskId} ${x.label}: ${outcome}${note ? ` (${str(note)})` : ''}`, before, after: outcome, outcome: 'success' });
    return taskId;
  });
}

/** AR-34: one in-app escalation per overdue open job. The due target never moves. */
export function runWoEscalations(user: User) {
  if (!can(user.role, 'notify.escalate')) throw new ActionError('unauthorized', `${ROLES[user.role].label} cannot run escalations.`);
  return store.transact(user, 'Automation', (d, audit) => {
    let sent = 0, skipped = 0;
    for (const w of d.workOrders.filter((x) => isOverdue(x) && inScope(user, d, x.siteId))) {
      const key = `wo-overdue:${w.id}`;
      if (d.notifications.some((n) => n.dedupeKey === key)) { skipped++; continue; }
      notify(d, 'supervisor', w.siteId, `Overdue job: ${w.id}`, `${w.id} (${w.status}) passed its due target. Target unchanged; review priority or blocker.`, w.id, key, 'AR-34', 'warning');
      run(d, 'AR-34', key, `${w.id} escalated once to the site supervisor.`); sent++;
    }
    audit({ action: 'Work order overdue check', entity: 'system', entityId: 'AR-34', detail: `${sent} escalation(s), ${skipped} already notified (no duplicates)`, outcome: 'success' });
    return { sent, skipped };
  });
}

export { isOpen };
