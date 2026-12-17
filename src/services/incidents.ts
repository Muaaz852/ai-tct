/**
 * M03 domain services: breakdown intake, fleet event correlation, triage,
 * incident ↔ work order coordination, escalation and communication drafts.
 *
 * Governed actions use the shared preview → confirm → audit flow (operations.ts
 * dispatches here). Direct services (report submission, event processing,
 * escalation check, notes, drafts) validate, are idempotent, and never change
 * availability, release equipment, dispatch, issue stock or send messages.
 */
import { HOUR, fmtDateTime, ms, nowISO, nowMs } from '../domain/clock';
import { assetVisible, isTelemetryStale } from '../domain/equipment';
import {
  closureBlockers, correlationCandidates, incCategory, incidentState, incidentVisible, incPriority, isActiveIncident, linkedJobs, openLinkedJobs, PRIORITIES, repeatGroups, TO_WO_PRIORITY,
} from '../domain/incidents';
import { ownerFor } from '../domain/metrics';
import { can, inScope, ROLES, rolesWith, type Permission } from '../domain/rbac';
import type {
  ActionPreviewRecord, ActionType, AuditEntry, DB, Fault, FaultReport, FleetIncidentEvent, ID, IncidentCategory, IncidentImpact, IncidentObservation, IncidentPriority, ReportChannel, User, WorkOrder,
} from '../domain/types';
import { isOpen } from '../domain/workflow';
import { nextId, store } from '../data/store';
import { categorize, eventFixtures } from '../data/seed-incidents';
import { ActionError } from './errors';
import { draftCustomerMessage, extractIntake, recoveryPlan, triageProposal } from '../ai/incident-agents';

export const INCIDENT_ACTIONS: ActionType[] = ['confirm_triage', 'acknowledge_incident', 'assign_incident_owner', 'request_incident_info', 'create_corrective_job', 'link_existing_job',
  'confirm_correlation', 'dispose_incident', 'record_incident_closure', 'acknowledge_escalation', 'approve_customer_update', 'draft_parts_inquiry'];
export const isIncidentAction = (t: ActionType) => INCIDENT_ACTIONS.includes(t);
export const INCIDENT_ACTION_LABEL: Record<string, string> = {
  confirm_triage: 'Confirm triage', acknowledge_incident: 'Acknowledge incident', assign_incident_owner: 'Assign incident owner', request_incident_info: 'Request information',
  create_corrective_job: 'Draft corrective job', link_existing_job: 'Link existing job', confirm_correlation: 'Resolve correlation review', dispose_incident: 'Close as duplicate or false alarm',
  record_incident_closure: 'Record incident closure', acknowledge_escalation: 'Acknowledge escalation', approve_customer_update: 'Approve customer update', draft_parts_inquiry: 'Draft parts inquiry for stores',
};
const PERM: Record<string, Permission> = {
  confirm_triage: 'incident.triage', acknowledge_incident: 'incident.acknowledge', assign_incident_owner: 'incident.assign', request_incident_info: 'incident.acknowledge',
  create_corrective_job: 'wo.createDraft', link_existing_job: 'wo.createDraft', confirm_correlation: 'incident.triage', dispose_incident: 'incident.triage',
  record_incident_closure: 'incident.close', acknowledge_escalation: 'incident.acknowledge', approve_customer_update: 'customer.communicate', draft_parts_inquiry: 'followup.request',
};

type Check = ActionPreviewRecord['checks'][number];
export interface IncidentEval { checks: Check[]; warnings: string[]; changes: string[]; perm: Permission; siteId?: ID; notFound?: string; ok: boolean; ex?: undefined; wo?: WorkOrder }

const siteName = (db: DB, id?: ID) => db.sites.find((s) => s.id === id)?.name ?? id ?? '—';
const userName = (db: DB, id?: ID) => db.users.find((u) => u.id === id)?.name ?? id ?? '—';
const roleLabels = (p: Permission) => rolesWith(p).map((r) => ROLES[r].label).join(', ');
const CATEGORIES: IncidentCategory[] = ['Electrical output', 'Drive / traction', 'Hydraulic', 'Conveyor', 'Structural / body', 'Cooling', 'Safety equipment', 'Engine', 'Other / unclassified'];
const IMPACTS: IncidentImpact[] = ['Unavailable', 'Reduced availability', 'Uncertain', 'No operational impact'];

export function incidentTargetVersion(db: DB, t: ActionPreviewRecord['target']): string {
  switch (t.kind) {
    case 'fault': {
      const f = db.faults.find((x) => x.id === t.id);
      const a = db.assets.find((x) => x.id === f?.assetId);
      return `inc${f?.version ?? 'missing'}|as${a?.version}|${linkedJobs(db, f ?? ({} as Fault)).map((w) => `${w.id}v${w.version}`).join(',')}`;
    }
    case 'correlation': return `cor:${db.correlations.find((c) => c.id === t.id)?.status}`;
    case 'escalation': return `esc:${db.escalations.find((e) => e.id === t.id)?.acknowledgedAt ?? 'open'}`;
    case 'customerUpdate': return `cu:${db.customerUpdates.find((c) => c.id === t.id)?.status}`;
    default: return 'n/a';
  }
}

/** Is there an equivalent open non-preventive job on this asset already? (AC19) */
export function equivalentJob(db: DB, f: Fault): WorkOrder | undefined {
  return openLinkedJobs(db, f)[0] ?? db.workOrders.find((w) => w.assetId === f.assetId && isOpen(w.status) && w.type !== 'Preventive');
}

export function evaluateIncident(db: DB, user: User, input: { actionType: ActionType; target: ActionPreviewRecord['target']; params?: Record<string, unknown> }): IncidentEval {
  const p = input.params ?? {};
  const checks: Check[] = [];
  const warnings: string[] = [];
  const changes: string[] = [];
  const perm = PERM[input.actionType];
  let siteId: ID | undefined;
  let notFound: string | undefined;
  let f: Fault | undefined;
  if (input.target.kind === 'fault') {
    f = db.faults.find((x) => x.id === input.target.id);
    if (!f) notFound = `Incident ${input.target.id} does not exist.`;
    else if (!incidentVisible(db, user, f)) notFound = `Incident ${input.target.id} is outside your authorized scope.`;
    siteId = f?.siteId;
  }
  const a = f ? db.assets.find((x) => x.id === f!.assetId) : undefined;
  const activeCheck = () => checks.push({ label: 'Incident is active', ok: !!f && isActiveIncident(f), detail: f ? incidentState(db, f) : undefined });
  const reason = String(p.reason ?? '').trim();

  if (!notFound) switch (input.actionType) {
    case 'acknowledge_incident': {
      activeCheck();
      checks.push({ label: 'Not already acknowledged', ok: !f!.acknowledgedAt, detail: f!.acknowledgedAt ? `By ${userName(db, f!.acknowledgedBy)} at ${fmtDateTime(f!.acknowledgedAt)}` : undefined });
      changes.push(`${f!.id}: acknowledged by ${user.name}`);
      changes.push('No change to priority, state, equipment status or work orders. The incident stays in the queue until resolved.');
      break;
    }
    case 'assign_incident_owner': {
      activeCheck();
      const owner = db.users.find((u) => u.id === p.ownerUserId);
      checks.push({ label: 'Owner is an internal user covering the site', ok: !!owner && owner.role !== 'customer' && (owner.siteScope === 'all' || owner.siteScope.includes(f!.siteId)), detail: owner ? `${owner.name}, ${ROLES[owner.role].label}` : 'Choose an owner' });
      checks.push({ label: 'Owner changes', ok: !!owner && owner.id !== f!.ownerUserId, detail: owner?.id === f!.ownerUserId ? 'Already the owner' : undefined });
      changes.push(`Incident owner: ${userName(db, f!.ownerUserId)} → ${owner?.name ?? '—'}`);
      changes.push('In-app notification to the new owner');
      break;
    }
    case 'request_incident_info': {
      activeCheck();
      const items = (Array.isArray(p.items) ? p.items : String(p.items ?? '').split(',')).map((x) => String(x).trim()).filter(Boolean);
      checks.push({ label: 'Missing facts listed', ok: items.length > 0, detail: items.join(', ') || 'List what is missing' });
      changes.push(`${f!.id}: state → Awaiting Information (${items.join(', ')})`);
      changes.push('Reporter is asked in-app; nothing else changes');
      break;
    }
    case 'confirm_triage': {
      activeCheck();
      const pr = p.priority as IncidentPriority;
      const cat = p.category as IncidentCategory;
      const imp = p.impact as IncidentImpact;
      checks.push({ label: 'Priority, category and impact chosen', ok: PRIORITIES.includes(pr) && CATEGORIES.includes(cat) && IMPACTS.includes(imp), detail: `${pr ?? '—'} · ${cat ?? '—'} · ${imp ?? '—'}` });
      const proposal = triageProposal(db, user, f!);
      const changedFromAi = pr !== proposal.priority;
      const changedFromPrev = !!f!.triagedAt && pr !== incPriority(f!);
      checks.push({ label: 'Reason recorded', ok: reason.length >= 5, detail: reason || `Required${changedFromAi ? ` (differs from AI proposal ${proposal.priority})` : ''}` });
      if (f!.triagedAt) changes.push(`Re-triage: priority ${incPriority(f!)} → ${pr}; previous decision kept in history`);
      else changes.push(`${f!.id}: Reported → Triaged as ${pr} · ${cat} · impact ${imp}`);
      if (changedFromAi) warnings.push(`You chose ${pr}; the Triage Agent proposed ${proposal.priority}. Your reason is recorded with both values.`);
      if (changedFromPrev) changes.push('Escalation timers follow the new priority');
      if (imp === 'Unavailable' && a) {
        const openDt = db.downtime.find((d) => d.assetId === a.id && !d.end && !d.planned);
        if (a.availability === 'Available' || a.availability === 'In Use') {
          checks.push({ label: 'No open unplanned downtime on the asset', ok: !openDt, detail: openDt ? `${openDt.id} already open` : 'Checked' });
          changes.push(`${a.id}: ${a.availability} → Breakdown (validated by ${user.name}); downtime interval opens at ${fmtDateTime(f!.reportedAt)} (reported time)`);
          changes.push('Readiness and the Command Center update from the shared store');
          if (a.availability === 'In Use') warnings.push('The asset is in use. Taking it out of service is handled by qualified operations staff; this records the validated status only.');
        } else changes.push(`${a.id} is already ${a.availability}: no status change and no second downtime interval; incident linked`);
      } else if (a && (a.availability === 'Available' || a.availability === 'In Use')) changes.push(`${a.id} stays ${a.availability}: impact is ${imp.toLowerCase()}`);
      break;
    }
    case 'create_corrective_job': {
      activeCheck();
      checks.push({ label: 'Incident triaged', ok: !!f!.triagedAt, detail: f!.triagedAt ? `${incPriority(f!)} · ${incCategory(f!)}` : 'Confirm triage first' });
      const ex = equivalentJob(db, f!);
      checks.push({ label: 'No matching open job', ok: !ex, detail: ex ? `${ex.id} (${ex.type}, ${ex.status}) already covers ${f!.assetId}. Link it instead.` : 'Checked linked jobs and open corrective work on the asset' });
      const rep = repeatGroups(db, user).find((g) => g.asset.id === f!.assetId && g.category === incCategory(f!) && g.incidents.length >= 3);
      const type = rep ? 'Investigation' : 'Corrective';
      changes.push(`Create ${type} work order (Draft, ${TO_WO_PRIORITY[incPriority(f!)]}) on ${f!.assetId}: "${f!.symptom.split('(')[0].trim()}"`);
      changes.push(`Link incident ${f!.id}; open work orders +1; notify the site planner in-app`);
      changes.push('No assignment, dispatch or status change. Execution is managed in M05.');
      break;
    }
    case 'link_existing_job': {
      activeCheck();
      const w = db.workOrders.find((x) => x.id === p.workOrderId);
      checks.push({ label: 'Job exists on the same asset and is open', ok: !!w && w.assetId === f!.assetId && isOpen(w.status), detail: w ? `${w.id} ${w.status}` : 'Choose a job' });
      checks.push({ label: 'Not already linked', ok: !!w && !(w.faultId === f!.id || f!.workOrderId === w.id), detail: w && (w.faultId === f!.id || f!.workOrderId === w.id) ? `${w.id} already linked` : undefined });
      checks.push({ label: 'Job not linked to another incident', ok: !w?.faultId || w.faultId === f!.id, detail: w?.faultId && w.faultId !== f!.id ? `${w.id} belongs to ${w.faultId}` : undefined });
      changes.push(`Link ${f!.id} to ${w?.id ?? '—'}; no new job is created`);
      break;
    }
    case 'confirm_correlation': {
      const c = db.correlations.find((x) => x.id === input.target.id);
      const cand = db.faults.find((x) => x.id === c?.candidateIncidentId);
      if (!c || !cand) { notFound = `Correlation ${input.target.id} not found.`; break; }
      siteId = cand.siteId;
      const decision = String(p.decision ?? '');
      checks.push({ label: 'Review still open', ok: c.status === 'Review required', detail: c.status });
      checks.push({ label: 'Decision chosen', ok: ['Link as observation', 'New incident', 'Reject', 'Hold'].includes(decision), detail: decision || 'Choose' });
      checks.push({ label: 'Reason recorded', ok: reason.length >= 5, detail: reason || 'Required' });
      if (decision === 'Link as observation') { checks.push({ label: 'Candidate incident still active', ok: isActiveIncident(cand), detail: incidentState(db, cand) }); changes.push(`Add the ${c.eventId ? 'event' : 'report'} to ${cand.id} as an unverified observation. No new incident, job, downtime or notification.`); }
      if (decision === 'New incident') { changes.push(`Open a separate incident on ${cand.assetId} awaiting triage. ${cand.id} is unchanged.`); warnings.push('Only choose this when the issue is distinct; the reason is audited.'); }
      if (decision === 'Reject') changes.push('Mark as not relevant; original record kept for audit');
      if (decision === 'Hold') changes.push('Keep on hold for more information');
      break;
    }
    case 'dispose_incident': {
      activeCheck();
      const kind = String(p.kind ?? '');
      checks.push({ label: 'Disposition chosen', ok: ['Duplicate', 'False alarm', 'Cancelled'].includes(kind), detail: kind || 'Choose' });
      checks.push({ label: 'Reason recorded', ok: reason.length >= 5, detail: reason || 'Required' });
      if (kind === 'Duplicate') {
        const s = db.faults.find((x) => x.id === p.survivingId);
        checks.push({ label: 'Surviving incident is active on the same asset', ok: !!s && s.id !== f!.id && s.assetId === f!.assetId && isActiveIncident(s), detail: s ? `${s.id} ${incidentState(db, s)}` : 'Choose the surviving incident' });
      }
      const active = openLinkedJobs(db, f!).filter((w) => !['Draft', 'Triaged'].includes(w.status));
      checks.push({ label: 'No linked job in execution', ok: !active.length, detail: active.length ? `${active.map((w) => `${w.id} ${w.status}`).join(', ')}: cancel or reassign through M05 first` : 'Checked' });
      changes.push(`${f!.id}: ${incidentState(db, f!)} → ${kind === 'Duplicate' ? `Duplicate of ${p.survivingId}` : kind}`);
      if (kind === 'Duplicate') changes.push(`Observations stay visible; ${p.survivingId} carries the case`);
      if (a && !['Available', 'In Use'].includes(a.availability)) warnings.push(`${a.id} stays ${a.availability}. Any hold or downtime is resolved only through the authorized workflow (M05/M08), not by this disposition.`);
      break;
    }
    case 'record_incident_closure': {
      activeCheck();
      const blockers = closureBlockers(db, f!);
      checks.push({ label: 'Linked work closed and equipment released through review', ok: !blockers.length, detail: blockers.join('; ') || 'All downstream facts confirmed' });
      checks.push({ label: 'Closure note recorded', ok: String(p.note ?? '').trim().length >= 5, detail: String(p.note ?? '') || 'Required' });
      changes.push(`${f!.id}: → Resolved. Work orders and equipment status are not changed by this step.`);
      break;
    }
    case 'acknowledge_escalation': {
      const e = db.escalations.find((x) => x.id === input.target.id);
      const inc = db.faults.find((x) => x.id === e?.incidentId);
      if (!e || !inc) { notFound = `Escalation ${input.target.id} not found.`; break; }
      siteId = inc.siteId;
      checks.push({ label: 'Not already acknowledged', ok: !e.acknowledgedAt, detail: e.acknowledgedAt ? `By ${userName(db, e.acknowledgedBy)}` : undefined });
      changes.push(`${e.id}: acknowledged by ${user.name}`);
      changes.push(`${inc.id} stays visible and ${incPriority(inc)} until the underlying condition is resolved`);
      break;
    }
    case 'approve_customer_update': {
      const cu = db.customerUpdates.find((x) => x.id === input.target.id);
      const inc = db.faults.find((x) => x.id === cu?.incidentId);
      if (!cu || !inc) { notFound = `Draft ${input.target.id} not found.`; break; }
      siteId = inc.siteId;
      checks.push({ label: 'Draft awaiting approval', ok: cu.status === 'Draft', detail: cu.status });
      checks.push({ label: 'Recipient is the incident customer', ok: !!inc.customerId, detail: db.customers.find((c) => c.id === inc.customerId)?.name ?? 'No customer on this incident' });
      checks.push({ label: 'Approver did not draft it', ok: cu.createdBy !== user.id, detail: `Drafted by ${userName(db, cu.createdBy)}` });
      changes.push(`${cu.id}: Draft → Approved for simulated ${cu.channel} preview`);
      changes.push('Nothing is sent: external channels are not configured in this prototype');
      break;
    }
    case 'draft_parts_inquiry': {
      activeCheck();
      const part = db.parts.find((x) => x.id === p.partId);
      const a2 = a!;
      checks.push({ label: 'Part is compatible with the equipment category', ok: !!part && part.compatibleTypes.includes(a2.typeId), detail: part ? `${part.name} · ${part.compatibleTypes.join(', ')}` : 'Choose a part' });
      const dup = db.partsInquiries.find((x) => x.incidentId === f!.id && x.partId === p.partId);
      checks.push({ label: 'No inquiry already drafted for this part', ok: !dup, detail: dup ? `${dup.id} already drafted` : undefined });
      const st = db.stock.filter((s) => s.partId === p.partId).map((s) => `${siteName(db, s.siteId)} ${s.onHand - s.reserved} free`).join(', ');
      changes.push(`Draft inquiry to stores for ${part?.name ?? '—'} (stock: ${st || 'n/a'})`);
      changes.push('No reservation, issue, transfer or purchase. Stores decide in M09.');
      break;
    }
  }
  const permitted = !!perm && can(user.role, perm);
  const scoped = !siteId || inScope(user, db, siteId);
  checks.unshift(
    { label: 'Your role is authorized', ok: permitted, detail: permitted ? ROLES[user.role].label : `Requires ${roleLabels(perm)}` },
    { label: 'Target is inside your site scope', ok: scoped, detail: siteId ? siteName(db, siteId) : 'Not site-specific' },
  );
  if (notFound) checks.push({ label: 'Target exists', ok: false, detail: notFound });
  return { checks, warnings, changes, perm, siteId, notFound, ok: checks.every((c) => c.ok) };
}

// ---------------- commit ----------------
export function executeIncident(user: User, pv: ActionPreviewRecord, via: AuditEntry['via']) {
  const p = pv.params;
  const ids: ID[] = [];
  return store.transact(user, via, (d, audit0) => {
    const audit: typeof audit0 = (x) => { audit0({ outcome: 'success', ...x }); ids.push(`AUD-${String(d.counters.AUD ?? 0).padStart(6, '0')}`); };
    let resultRef = '';
    let message = '';
    const f = pv.target.kind === 'fault' ? d.faults.find((x) => x.id === pv.target.id) : undefined;
    const touch = (x: Fault) => { x.version++; };
    const notify = (toRole: User['role'], siteId: ID | undefined, title: string, body: string, link: { kind: 'fault' | 'workOrder'; id: ID }, key: string, severity: 'info' | 'warning' | 'critical' = 'warning', ruleId?: string) => {
      if (d.notifications.some((n) => n.dedupeKey === key)) return undefined;
      const id = nextId(d, 'N');
      d.notifications.push({ id, at: nowISO(), toRole, toSiteId: siteId, title, body, severity, link, ruleId, read: false, dedupeKey: key });
      return id;
    };
    const observe = (o: Omit<IncidentObservation, 'id'>) => { const id = nextId(d, 'IO'); d.incidentObs.push({ id, ...o }); return id; };
    switch (pv.actionType) {
      case 'acknowledge_incident': {
        f!.acknowledgedAt = nowISO(); f!.acknowledgedBy = user.id; touch(f!);
        audit({ action: 'Incident acknowledged', entity: 'fault', entityId: f!.id, detail: f!.symptom, before: 'Unacknowledged', after: 'Acknowledged' });
        resultRef = f!.id; message = `${f!.id} acknowledged. It stays in the queue until resolved.`;
        break;
      }
      case 'assign_incident_owner': {
        const before = userName(d, f!.ownerUserId);
        f!.ownerUserId = String(p.ownerUserId); touch(f!);
        const owner = d.users.find((u) => u.id === f!.ownerUserId)!;
        notify(owner.role, f!.siteId, `Incident owner: ${f!.id}`, `${user.name} made ${owner.name} owner of ${f!.id} (${f!.assetId}).`, { kind: 'fault', id: f!.id }, `owner:${f!.id}:${owner.id}`, 'info');
        audit({ action: 'Incident owner assigned', entity: 'fault', entityId: f!.id, detail: f!.symptom, before, after: owner.name });
        resultRef = f!.id; message = `Owner set to ${owner.name}.`;
        break;
      }
      case 'request_incident_info': {
        const items = (Array.isArray(p.items) ? p.items : String(p.items ?? '').split(',')).map((x) => String(x).trim()).filter(Boolean);
        f!.awaitingInfo = items; touch(f!);
        observe({ incidentId: f!.id, observedAt: nowISO(), receivedAt: nowISO(), authorUserId: user.id, source: user.name, kind: 'System', text: `Information requested: ${items.join(', ')}.`, verified: true, visibility: 'internal' });
        audit({ action: 'Incident information requested', entity: 'fault', entityId: f!.id, detail: items.join(', '), after: 'Awaiting Information' });
        resultRef = f!.id; message = `${f!.id} is Awaiting Information.`;
        break;
      }
      case 'confirm_triage': {
        const a = d.assets.find((x) => x.id === f!.assetId)!;
        const prev = f!.triagedAt ? incPriority(f!) : undefined;
        const proposal = triageProposal(d, user, f!);
        const imp = p.impact as IncidentImpact;
        let availabilityChange: string | undefined;
        if (imp === 'Unavailable' && (a.availability === 'Available' || a.availability === 'In Use')) {
          const from = a.availability;
          a.availability = 'Breakdown'; a.availabilitySince = f!.reportedAt; a.version++;
          const dt = nextId(d, 'DT');
          d.downtime.push({ id: dt, assetId: a.id, siteId: a.siteId, reason: 'Breakdown', planned: false, start: f!.reportedAt, faultId: f!.id });
          f!.validatedUnavailableAt = nowISO();
          availabilityChange = `${from} → Breakdown; ${dt} opened`;
          audit({ action: 'Availability changed', entity: 'asset', entityId: a.id, detail: `Validated unavailable by ${user.name} for ${f!.id} (AR-18); downtime ${dt} from reported time`, before: from, after: 'Breakdown' });
          d.automationRuns.push({ id: nextId(d, 'RUN'), ruleId: 'AR-18', at: nowISO(), idempotencyKey: `unavail:${f!.id}`, outcome: 'Executed', detail: `${a.id} set to Breakdown; ${dt} opened.` });
        }
        f!.priority = p.priority as IncidentPriority; f!.category = p.category as IncidentCategory; f!.impact = imp;
        f!.severity = f!.priority === 'Critical' ? 'Critical' : f!.priority === 'High' ? 'Major' : 'Minor';
        f!.triagedAt = nowISO(); f!.triagedBy = user.id; f!.awaitingInfo = undefined;
        if (!f!.acknowledgedAt) { f!.acknowledgedAt = nowISO(); f!.acknowledgedBy = user.id; }
        if (!f!.ownerUserId) f!.ownerUserId = user.id;
        touch(f!);
        const id = nextId(d, 'TRG');
        d.triage.push({ id, incidentId: f!.id, at: nowISO(), by: user.id, previousPriority: prev, priority: f!.priority, category: f!.category, impact: imp, reason: String(p.reason),
          policy: proposal.policy.join(', '), availabilityChange, aiProposal: { priority: proposal.priority, category: proposal.category, impact: proposal.impact, reasons: proposal.reasons.map((r) => r.text), policy: proposal.policy } });
        audit({ action: prev ? 'Incident re-triaged' : 'Incident triaged', entity: 'fault', entityId: f!.id, detail: `${f!.priority} · ${f!.category} · ${imp}. Reason: ${p.reason}. AI proposed ${proposal.priority}.`, before: prev ?? 'Reported', after: f!.priority });
        resultRef = f!.id; message = `${f!.id} triaged as ${f!.priority} (${id}).${availabilityChange ? ` ${a.id}: ${availabilityChange}.` : ''}`;
        break;
      }
      case 'create_corrective_job': {
        const a = d.assets.find((x) => x.id === f!.assetId)!;
        const rep = repeatGroups(d, user).find((g) => g.asset.id === a.id && g.category === incCategory(f!) && g.incidents.length >= 3);
        const cust = d.customers.find((c) => c.id === a.customerId);
        const sla = d.slaPolicies.find((x) => x.id === cust?.slaPolicyId);
        const pr = TO_WO_PRIORITY[incPriority(f!)];
        const wo: WorkOrder = {
          id: nextId(d, 'WO'), title: `${rep ? 'Repeat-fault investigation: ' : ''}${f!.symptom.split('(')[0].trim()}`, type: rep ? 'Investigation' : 'Corrective', assetId: a.id, siteId: a.siteId, customerId: a.customerId,
          faultId: f!.id, priority: pr, status: 'Draft', createdAt: nowISO(), createdBy: user.id, dueAt: new Date(nowMs() + ({ P1: 8, P2: 24, P3: 72, P4: 120 }[pr]) * HOUR).toISOString(),
          slaDueAt: sla ? new Date(ms(f!.reportedAt) + sla.restoreHours[pr] * HOUR).toISOString() : undefined, estimatedHours: rep ? 4 : 3, loggedHours: 0,
          description: `From incident ${f!.id} (${f!.channel ?? f!.source}). Reported: "${f!.symptom}". Category ${incCategory(f!)} (routing only, not a diagnosis). References: ${rep ? 'KB-MNT-010 rev 1, ' : ''}KB-INC-003 rev 2.`,
          version: 1, origin: 'AI draft (approved)', history: [{ at: nowISO(), from: null, to: 'Draft', by: user.id, note: `Drafted from ${f!.id} in M03 preview (AR-19)` }],
        };
        d.workOrders.push(wo);
        f!.status = 'Linked to work order'; f!.workOrderId = wo.id; touch(f!);
        const planner = d.users.find((u) => u.role === 'planner');
        notify('planner', a.siteId, `New corrective draft: ${wo.id}`, `${wo.id} on ${a.id} from ${f!.id}, ${pr}. Needs triage and assignment.`, { kind: 'workOrder', id: wo.id }, `incjob:${f!.id}`, 'info', 'AR-19');
        d.automationRuns.push({ id: nextId(d, 'RUN'), ruleId: 'AR-19', at: nowISO(), idempotencyKey: `incjob:${f!.id}`, outcome: 'Executed', detail: `${wo.id} drafted for ${f!.id}; ${planner?.name ?? 'planner'} notified.` });
        audit({ action: 'Corrective job drafted', entity: 'workOrder', entityId: wo.id, detail: `${wo.type} ${pr} for ${f!.id} on ${a.id}`, after: 'Draft' });
        resultRef = wo.id; message = `${wo.id} created as Draft and linked to ${f!.id}. Planner notified.`;
        break;
      }
      case 'link_existing_job': {
        const w = d.workOrders.find((x) => x.id === p.workOrderId)!;
        if (!w.faultId) { w.faultId = f!.id; w.version++; }
        f!.workOrderId = f!.workOrderId ?? w.id; f!.status = 'Linked to work order'; touch(f!);
        audit({ action: 'Incident linked to existing job', entity: 'fault', entityId: f!.id, detail: `${w.id} (${w.status})` });
        resultRef = w.id; message = `${f!.id} linked to ${w.id}. No new job was created.`;
        break;
      }
      case 'confirm_correlation': {
        const c = d.correlations.find((x) => x.id === pv.target.id)!;
        const cand = d.faults.find((x) => x.id === c.candidateIncidentId)!;
        const ev = d.fleetEvents.find((x) => x.id === c.eventId);
        const rp = d.reports.find((x) => x.id === c.reportId);
        const decision = String(p.decision);
        c.decidedBy = user.id; c.decidedAt = nowISO(); c.reason = String(p.reason);
        if (decision === 'Link as observation') {
          c.status = 'Linked as observation';
          observe({ incidentId: cand.id, observedAt: ev?.observedAt ?? rp?.observedAt ?? nowISO(), receivedAt: ev?.receivedAt ?? rp?.receivedAt ?? nowISO(), authorUserId: rp?.reporterUserId,
            source: ev ? `${ev.source} ${ev.externalId}` : `${rp?.reporterName} (${rp?.channel})`, kind: ev ? 'Fleet event' : rp?.transcript ? 'Voice note' : 'Report', text: ev ? `${ev.code} ${ev.message}` : rp!.symptom,
            verified: false, visibility: 'internal', ref: ev ? { kind: 'fleetEvent', id: ev.id } : { kind: 'report', id: rp!.id } });
          if (ev) { ev.result = 'Linked as observation'; ev.incidentId = cand.id; }
          if (rp) { rp.incidentId = cand.id; cand.reportIds = [...(cand.reportIds ?? []), rp.id]; }
          touch(cand);
          resultRef = cand.id; message = `Added to ${cand.id} as an observation. No new incident, job or downtime.`;
        } else if (decision === 'New incident') {
          c.status = 'New incident';
          const nf = openIncident(d, user, { assetId: cand.assetId, symptom: ev ? `${ev.message} (fleet ${ev.code})` : rp!.symptom, reportedAt: ev?.observedAt ?? rp!.observedAt, channel: ev ? 'Fleet event' : rp!.channel,
            source: ev ? 'Fleet alert' : 'Operator report', code: ev?.code, impact: rp?.impact ?? 'Uncertain', reportId: rp?.id, eventId: ev?.id });
          c.resultIncidentId = nf.id;
          if (ev) { ev.result = 'New incident'; ev.incidentId = nf.id; }
          if (rp) rp.incidentId = nf.id;
          audit({ action: 'Incident opened after correlation review', entity: 'fault', entityId: nf.id, detail: `Distinct from ${cand.id}: ${p.reason}` });
          resultRef = nf.id; message = `${nf.id} opened as a separate incident awaiting triage.`;
        } else {
          c.status = decision === 'Reject' ? 'Rejected' : 'Held';
          if (ev) ev.result = decision === 'Reject' ? 'Rejected' : 'Held';
          resultRef = c.id; message = `Correlation ${c.status.toLowerCase()}.`;
        }
        audit({ action: 'Correlation review decided', entity: 'correlation', entityId: c.id, detail: `${decision}: ${p.reason}`, before: 'Review required', after: c.status });
        break;
      }
      case 'dispose_incident': {
        const kind = String(p.kind) as 'Duplicate' | 'False alarm' | 'Cancelled';
        const before = incidentState(d, f!);
        f!.disposition = { kind, reason: String(p.reason), survivingId: kind === 'Duplicate' ? String(p.survivingId) : undefined, by: user.id, at: nowISO() };
        f!.status = kind === 'Duplicate' ? 'Duplicate' : 'Cancelled'; touch(f!);
        if (kind === 'Duplicate') {
          const s = d.faults.find((x) => x.id === p.survivingId)!;
          for (const rid of f!.reportIds ?? []) if (!s.reportIds?.includes(rid)) s.reportIds = [...(s.reportIds ?? []), rid];
          observe({ incidentId: s.id, observedAt: f!.reportedAt, receivedAt: nowISO(), authorUserId: user.id, source: user.name, kind: 'System', text: `${f!.id} closed as a duplicate of this incident: ${p.reason}`, verified: true, visibility: 'internal', ref: { kind: 'fault', id: f!.id } });
          touch(s);
        }
        for (const w of openLinkedJobs(d, f!)) if (['Draft', 'Triaged'].includes(w.status) && kind === 'Duplicate') { w.faultId = String(p.survivingId); w.version++; }
        audit({ action: `Incident closed as ${kind.toLowerCase()}`, entity: 'fault', entityId: f!.id, detail: `${p.reason}${kind === 'Duplicate' ? `; surviving ${p.survivingId}` : ''}`, before, after: 'Cancelled / Duplicate' });
        resultRef = kind === 'Duplicate' ? String(p.survivingId) : f!.id;
        message = kind === 'Duplicate' ? `${f!.id} closed as a duplicate of ${p.survivingId}.` : `${f!.id} closed as ${kind.toLowerCase()}. Equipment status unchanged.`;
        break;
      }
      case 'record_incident_closure': {
        f!.closure = { by: user.id, at: nowISO(), note: String(p.note) }; f!.status = 'Resolved'; f!.resolvedAt = nowISO(); touch(f!);
        audit({ action: 'Incident closure recorded', entity: 'fault', entityId: f!.id, detail: String(p.note), after: 'Resolved' });
        resultRef = f!.id; message = `${f!.id} resolved.`;
        break;
      }
      case 'acknowledge_escalation': {
        const e = d.escalations.find((x) => x.id === pv.target.id)!;
        e.acknowledgedAt = nowISO(); e.acknowledgedBy = user.id;
        audit({ action: 'Escalation acknowledged', entity: 'escalation', entityId: e.id, detail: `${e.incidentId}: ${e.reason}`, after: 'Acknowledged' });
        resultRef = e.incidentId; message = `${e.id} acknowledged. ${e.incidentId} stays visible until resolved.`;
        break;
      }
      case 'approve_customer_update': {
        const cu = d.customerUpdates.find((x) => x.id === pv.target.id)!;
        cu.status = 'Approved for simulated preview'; cu.approvedBy = user.id; cu.approvedAt = nowISO();
        observe({ incidentId: cu.incidentId, observedAt: nowISO(), receivedAt: nowISO(), authorUserId: user.id, source: user.name, kind: 'Customer update', text: `${cu.id} approved (${cu.channel}, preview only, not sent).`, verified: true, visibility: 'internal', ref: { kind: 'customerUpdate', id: cu.id } });
        audit({ action: 'Customer update approved (simulated)', entity: 'customerUpdate', entityId: cu.id, detail: `${cu.channel}; not sent`, before: 'Draft', after: cu.status });
        resultRef = cu.incidentId; message = `${cu.id} approved. Simulated preview only; nothing was sent.`;
        break;
      }
      case 'draft_parts_inquiry': {
        const job = openLinkedJobs(d, f!)[0];
        const id = nextId(d, 'PI');
        d.partsInquiries.push({ id, incidentId: f!.id, workOrderId: job?.id, partId: String(p.partId), siteId: f!.siteId, note: String(p.note ?? ''), status: 'Draft for stores', createdBy: user.id, createdAt: nowISO() });
        const part = d.parts.find((x) => x.id === p.partId)!;
        notify('storekeeper', undefined, `Parts inquiry ${id}: ${part.name}`, `${user.name} asks about ${part.name} for ${f!.id}${job ? ` / ${job.id}` : ''}. Draft only; no reservation or purchase.`, { kind: 'fault', id: f!.id }, `pi:${id}`, 'info');
        audit({ action: 'Parts inquiry drafted', entity: 'partsInquiry', entityId: id, detail: `${part.name} for ${f!.id}` });
        resultRef = f!.id; message = `${id} drafted for stores. No stock was reserved or purchased.`;
        break;
      }
    }
    const pd = d.previews.find((x) => x.id === pv.id)!;
    pd.status = 'Executed';
    d.idempotency[`preview:${pv.id}`] = { at: nowISO(), resultRef };
    return { previewId: pv.id, actionType: pv.actionType, resultRef, message, auditIds: ids, replayed: false };
  });
}

/** Internal helper: open a new incident record from a validated report or event (no availability change). */
function openIncident(d: DB, user: User, x: { assetId: ID; symptom: string; reportedAt: string; channel: ReportChannel; source: Fault['source']; code?: string; impact: IncidentImpact; reportId?: ID; eventId?: ID; category?: IncidentCategory; awaitingInfo?: string[] }): Fault {
  const a = d.assets.find((y) => y.id === x.assetId)!;
  const cat = x.category ?? categorize(`${x.symptom} ${x.code ?? ''}`);
  const f: Fault = {
    id: nextId(d, 'F'), assetId: a.id, siteId: a.siteId, source: x.source, sourceEventId: x.eventId, symptom: x.symptom, severity: 'Major', reportedAt: x.reportedAt, status: 'Open', version: 1,
    channel: x.channel, reportIds: x.reportId ? [x.reportId] : [], code: x.code, category: cat, impact: x.impact, customerId: a.customerId, zone: a.zone, awaitingInfo: x.awaitingInfo?.length ? x.awaitingInfo : undefined,
  };
  f.priority = triageProposal(d, user, f).priority;
  f.severity = f.priority === 'Critical' ? 'Critical' : f.priority === 'High' ? 'Major' : 'Minor';
  d.faults.push(f);
  d.incidentObs.push({ id: nextId(d, 'IO'), incidentId: f.id, observedAt: x.reportedAt, receivedAt: nowISO(), authorUserId: user.id === 'SYSTEM' ? undefined : user.id, source: x.channel, kind: x.eventId ? 'Fleet event' : 'Report',
    text: x.symptom, verified: false, visibility: 'internal', ref: x.eventId ? { kind: 'fleetEvent', id: x.eventId } : x.reportId ? { kind: 'report', id: x.reportId } : undefined });
  return f;
}

// ---------------- S02 intake ----------------
export interface ReportInput {
  channel: ReportChannel; assetText?: string; location?: string; observedAt?: string; symptom: string; category?: IncidentCategory; impact: IncidentImpact;
  statusAsReported?: string; contactPreference?: FaultReport['contactPreference']; attachments?: FaultReport['attachments']; transcript?: string; transcriptSimulated?: boolean;
  aiAccepted?: boolean; requestedAction?: string; relatedRef?: string; submitKey: string;
}
const ALLOWED_TYPES = ['image/jpeg', 'image/png', 'application/pdf', 'audio/mpeg', 'audio/webm', 'audio/mp4'];
export function previewReportIntake(db: DB, user: User, r: ReportInput) {
  const errors: Record<string, string> = {};
  const code = r.assetText?.trim().toUpperCase().replace(/\s+/g, '-');
  const asset = code ? db.assets.find((a) => a.id === code || a.qrToken === r.assetText?.trim()) : undefined;
  const visible = asset && asset.lifecycle === 'Active' && assetVisible(db, user, asset) ? asset : undefined;
  if (!can(user.role, 'incident.report')) errors.form = `${ROLES[user.role].label} cannot submit fault reports.`;
  if (code && !visible) errors.asset = user.role === 'customer' ? 'This equipment is not in your account. Leave it blank if you are unsure; we will contact you.' : `No active asset ${code} in your authorized scope. Leave blank to report unidentified equipment.`;
  if (r.symptom.trim().length < 10) errors.symptom = 'Describe what was observed (10+ characters).';
  if (r.observedAt && (isNaN(Date.parse(r.observedAt)) || ms(r.observedAt) > nowMs() + 5 * 60_000)) errors.observedAt = 'Observed time is invalid or in the future.';
  for (const f of r.attachments ?? []) {
    if (!ALLOWED_TYPES.includes(f.type)) errors.attachments = `${f.name}: type ${f.type || 'unknown'} not accepted (photos, PDF, audio).`;
    else if (f.sizeKb > 10_240) errors.attachments = `${f.name} is larger than 10 MB.`;
  }
  const missing: string[] = [];
  if (!visible) missing.push('Equipment ID');
  if (!r.location?.trim()) missing.push('Location');
  if (r.impact === 'Uncertain') missing.push('Operational impact');
  const cands = visible ? correlationCandidates(db, visible.id, r.category ?? categorize(r.symptom), r.observedAt ?? nowISO()) : [];
  const match = cands.find((c) => c.inWindow && c.sameCat) ?? cands.find((c) => c.inWindow);
  const route = !visible ? 'Awaiting Information: the coordinator identifies the equipment. No incident or job is created yet.'
    : match ? `Possible existing incident ${match.f.id} (${incidentState(db, match.f)}): queued for supervisor comparison, not merged automatically.`
    : missing.length ? `New incident on ${visible.id} awaiting information (${missing.join(', ')}).` : `New incident on ${visible.id} awaiting supervisor triage.`;
  const dup = db.reports.find((x) => x.idempotencyKey === r.submitKey);
  return { errors, ok: !Object.keys(errors).length, asset: visible, missing, match: match?.f, route, duplicateSubmit: dup,
    note: 'Submitting does not change equipment status or create a work order.' };
}

export function submitFaultReport(user: User, r: ReportInput, via: AuditEntry['via'] = 'UI') {
  const db = store.get();
  const pre = previewReportIntake(db, user, r);
  if (pre.duplicateSubmit) return { report: pre.duplicateSubmit, replayed: true, incidentId: pre.duplicateSubmit.incidentId, correlationId: db.correlations.find((c) => c.reportId === pre.duplicateSubmit!.id)?.id, routing: 'Already received. No duplicate was created.' };
  if (!pre.ok) {
    store.meta(user, via, (_d, audit) => audit({ action: 'Fault report rejected', entity: 'report', entityId: '—', detail: Object.values(pre.errors).join(' '), outcome: 'rejected' }));
    throw new ActionError(pre.errors.form ? 'unauthorized' : 'validation', Object.values(pre.errors).join(' '));
  }
  return store.transact(user, via, (d, audit) => writeReport(d, user, r, pre, audit));
}

/** Persist one intake report inside an existing transaction (shared by M03 intake and the M11 portal). */
export function writeReport(d: DB, user: User, r: ReportInput, pre: ReturnType<typeof previewReportIntake>, audit: (a: Omit<AuditEntry, 'id' | 'at' | 'actorUserId' | 'actorRole' | 'via'>) => void) {
    const a = pre.asset;
    const rp: FaultReport = {
      id: nextId(d, 'RPT'), channel: r.channel, reporterUserId: user.id, reporterName: user.name, contactPreference: r.contactPreference, assetId: a?.id, assetText: r.assetText, siteId: a?.siteId,
      customerId: user.customerScope ?? a?.customerId, observedAt: r.observedAt ?? nowISO(), receivedAt: nowISO(), location: r.location, statusAsReported: r.statusAsReported, symptom: r.symptom.trim(),
      category: r.category, impact: r.impact, attachments: r.attachments ?? [], transcript: r.transcript, transcriptSimulated: r.transcriptSimulated, requestedAction: r.requestedAction, relatedRef: r.relatedRef,
      validation: a ? 'Valid' : 'Needs information', missing: pre.missing, idempotencyKey: r.submitKey,
    };
    if (r.aiAccepted != null) { const s = extractIntake(r.transcript ?? r.symptom, r.assetText); rp.aiSuggestion = { title: s.title, category: s.category, missing: s.missing, urgencyHint: s.urgencyHint, accepted: r.aiAccepted }; }
    d.reports.push(rp);
    let incidentId: ID | undefined;
    let correlationId: ID | undefined;
    let routing: string;
    if (!a) {
      routing = 'Awaiting Information. A coordinator will identify the equipment; no incident or job was created.';
      const sup = r.channel === 'Customer portal' ? undefined : undefined;
      void sup;
    } else if (pre.match) {
      correlationId = nextId(d, 'COR');
      d.correlations.push({ id: correlationId, reportId: rp.id, candidateIncidentId: pre.match.id, confidence: 'Possible', status: 'Review required',
        rationale: [`Same asset ${a.id}`, `${pre.match.id} is active (${incidentState(d, pre.match)})`, `Reported within ${Math.round(Math.abs(ms(rp.observedAt) - ms(pre.match.reportedAt)) / HOUR)} h`, ...(incCategory(pre.match) === (r.category ?? categorize(r.symptom)) ? ['Same category'] : [])],
        differences: [...(incCategory(pre.match) !== (r.category ?? categorize(r.symptom)) ? [`Category differs (${r.category ?? categorize(r.symptom)} vs ${incCategory(pre.match)})`] : []), `Channel ${r.channel} vs ${pre.match.channel ?? pre.match.source}`] });
      routing = `Possible existing incident ${pre.match.id}. A supervisor compares and decides; nothing was merged.`;
    } else {
      const f = openIncident(d, user, { assetId: a.id, symptom: rp.symptom, reportedAt: rp.observedAt, channel: r.channel, source: r.channel === 'Customer portal' ? 'Customer request' : r.channel === 'Technician mobile' ? 'Technician' : 'Operator report',
        impact: r.impact, reportId: rp.id, category: r.category, awaitingInfo: pre.missing.filter((m) => m !== 'Equipment ID') });
      rp.incidentId = f.id; incidentId = f.id;
      routing = `Incident ${f.id} opened${f.awaitingInfo ? ' (awaiting information)' : ''}, routed to ${siteName(d, a.siteId)} for triage. Equipment status unchanged.`;
    }
    const sup = a ? ownerFor(d, a.siteId) : d.users.find((u) => u.role === 'maint_manager')!;
    const key = `report:${rp.id}`;
    d.notifications.push({ id: nextId(d, 'N'), at: nowISO(), toRole: sup.role, toSiteId: a?.siteId, title: `New fault report ${rp.id}${a ? `: ${a.id}` : ' (equipment not identified)'}`, body: routing, severity: 'info', link: incidentId ? { kind: 'fault', id: incidentId } : undefined, ruleId: 'AR-16', read: false, dedupeKey: key });
    d.automationRuns.push({ id: nextId(d, 'RUN'), ruleId: 'AR-16', at: nowISO(), idempotencyKey: key, outcome: 'Executed', detail: `${rp.id}: ${routing}` });
    audit({ action: 'Fault report received', entity: 'report', entityId: rp.id, detail: `${r.channel}; ${a?.id ?? 'unidentified'}; ${routing}`, outcome: 'success' });
    return { report: rp, replayed: false, incidentId, correlationId, routing: user.role === 'customer' ? `Thank you. Report ${rp.id} was received and routed to the maintenance team.` : routing };
}

/** Coordinator identifies the equipment for a report that was Awaiting Information. */
export function identifyReportAsset(user: User, reportId: ID, assetId: ID) {
  const db = store.get();
  if (!can(user.role, 'incident.acknowledge')) throw new ActionError('unauthorized', `${ROLES[user.role].label} cannot route reports.`);
  const rp = db.reports.find((x) => x.id === reportId);
  const a = db.assets.find((x) => x.id === assetId);
  if (!rp) throw new ActionError('not_found', `Report ${reportId} not found.`);
  if (rp.incidentId) throw new ActionError('duplicate_action', `${reportId} is already linked to ${rp.incidentId}.`);
  if (!a || a.lifecycle !== 'Active' || !inScope(user, db, a.siteId)) throw new ActionError('validation', `Asset ${assetId} is not an active asset in your scope.`);
  return store.transact(user, 'UI', (d, audit) => {
    const r = d.reports.find((x) => x.id === reportId)!;
    r.assetId = a.id; r.siteId = a.siteId; r.validation = 'Valid'; r.missing = r.missing.filter((m) => m !== 'Equipment ID');
    const cands = correlationCandidates(d, a.id, r.category ?? categorize(r.symptom), r.observedAt).filter((c) => c.inWindow);
    if (cands.length) {
      const id = nextId(d, 'COR');
      d.correlations.push({ id, reportId: r.id, candidateIncidentId: cands[0].f.id, confidence: 'Possible', status: 'Review required', rationale: [`Same asset ${a.id}`, `${cands[0].f.id} active`], differences: [] });
      audit({ action: 'Report identified; correlation queued', entity: 'report', entityId: r.id, detail: `${a.id}; candidate ${cands[0].f.id}` });
      return { correlationId: id };
    }
    const f = openIncident(d, user, { assetId: a.id, symptom: r.symptom, reportedAt: r.observedAt, channel: r.channel, source: 'Operator report', impact: r.impact, reportId: r.id, category: r.category, awaitingInfo: r.missing });
    r.incidentId = f.id;
    audit({ action: 'Report identified; incident opened', entity: 'fault', entityId: f.id, detail: `${r.id} → ${a.id}` });
    return { incidentId: f.id };
  });
}

// ---------------- S03 fleet events ----------------
export function processFleetEvent(user: User, fixtureKey: string) {
  if (!can(user.role, 'fleet.replay')) throw new ActionError('unauthorized', `${ROLES[user.role].label} cannot replay simulated fleet events.`);
  const db = store.get();
  const fx = eventFixtures(db).find((x) => x.key === fixtureKey);
  if (!fx) throw new ActionError('not_found', `Fixture ${fixtureKey} not found.`);
  return processFleetPayload(user, fx.payload);
}
/** M03 intake of one fleet fault payload (also used by the M17 source pipeline after mapping and normalization). */
export function processFleetPayload(user: User, p: ReturnType<typeof eventFixtures>[number]['payload']) {
  const db = store.get();
  const key = `${p.source}:${p.externalId}`;
  const prior = db.fleetEvents.find((e) => e.source === p.source && e.externalId === p.externalId);
  if (prior) {
    store.meta(user, 'Integration', (d, audit) => {
      d.automationRuns.push({ id: nextId(d, 'RUN'), ruleId: 'AR-03', at: nowISO(), idempotencyKey: key, outcome: 'Skipped (duplicate)', detail: `Already processed as ${prior.id} (${prior.result}). No new incident, job, downtime or notification.` });
      audit({ action: 'Duplicate fleet event ignored', entity: 'fleetEvent', entityId: prior.id, detail: key, outcome: 'success' });
    });
    return { outcome: 'Duplicate (no-op)' as const, event: prior, message: `Duplicate of ${prior.id}: no new incident, job, downtime or notification.` };
  }
  const fleet = db.integrations.find((i) => i.id === 'INT-FLEET')!;
  return store.transact(user, 'Integration', (d, audit) => {
    const ev: FleetIncidentEvent = { id: nextId(d, 'EV'), source: p.source, externalId: p.externalId, externalAssetRef: p.externalAssetRef, code: p.code, severity: p.severity, message: p.message,
      observedAt: p.observedAt, receivedAt: nowISO(), payloadRef: `demo://fleet/${p.externalId}.json`, quality: 'Fresh', result: 'Held' };
    d.fleetEvents.push(ev);
    const done = (result: FleetIncidentEvent['result'], reason: string, outcome: 'Executed' | 'Failed' = 'Executed') => {
      ev.result = result; ev.reason = reason;
      d.automationRuns.push({ id: nextId(d, 'RUN'), ruleId: 'AR-17', at: nowISO(), idempotencyKey: key, outcome, detail: `${ev.id}: ${reason}` });
      audit({ action: `Fleet event ${result.toLowerCase()}`, entity: 'fleetEvent', entityId: ev.id, detail: `${p.code} ${p.message}: ${reason}`, outcome: outcome === 'Failed' ? 'failed' : 'success' });
      return { outcome: result, event: ev, message: reason };
    };
    if (fleet.health === 'Down') { ev.quality = 'Invalid'; return done('Held', 'Gateway unavailable (simulated outage). Event held; nothing changed.', 'Failed'); }
    if (isNaN(Date.parse(p.observedAt))) { ev.quality = 'Invalid'; return done('Rejected', 'Schema validation failed: observed time missing or invalid. Nothing changed.', 'Failed'); }
    const a = d.assets.find((x) => x.telemetrySourceId === p.externalAssetRef && x.lifecycle === 'Active');
    if (!a) return done('Unmapped', `No asset mapping for ${p.externalAssetRef}. Held for mapping review (M02 Import & mapping / M17). No incident or state change.`);
    ev.assetId = a.id;
    const ageH = (nowMs() - ms(p.observedAt)) / HOUR;
    if (ageH > 24) { ev.quality = 'Stale'; return done('Held', `Observed ${Math.round(ageH)} h ago, beyond the 24 h freshness limit. Kept for audit; no incident or availability change.`); }
    const cat = categorize(`${p.message} ${p.code}`);
    const cands = correlationCandidates(d, a.id, cat, p.observedAt);
    const newestKnown = [...d.fleetEvents.filter((x) => x.assetId === a.id && x.id !== ev.id).map((x) => x.observedAt), ...d.telemetry.filter((t) => t.assetId === a.id && t.kind === 'fault').map((t) => t.occurredAt)].sort().at(-1);
    if (newestKnown && ms(p.observedAt) < ms(newestKnown) && cands[0]) {
      ev.quality = 'Out of order';
      const f = d.faults.find((x) => x.id === cands[0].f.id)!;
      d.incidentObs.push({ id: nextId(d, 'IO'), incidentId: f.id, observedAt: p.observedAt, receivedAt: nowISO(), source: `${p.source} ${p.externalId}`, kind: 'Fleet event', text: `${p.code} ${p.message} (out of order: observed before ${fmtDateTime(newestKnown)})`, verified: false, visibility: 'internal', ref: { kind: 'fleetEvent', id: ev.id } });
      ev.incidentId = f.id;
      return done('Linked as observation', `Out of order (observed before ${fmtDateTime(newestKnown)}). Added to ${f.id} as an observation; newer records not overwritten.`);
    }
    const similar = cands.find((c) => c.inWindow && c.sameCat);
    if (similar) {
      const id = nextId(d, 'COR');
      d.correlations.push({ id, eventId: ev.id, candidateIncidentId: similar.f.id, confidence: 'Possible', status: 'Review required',
        rationale: [`Same asset ${a.id}`, `Same category (${cat})`, `${similar.f.id} active, reported ${Math.round(similar.hours)} h earlier`, `Code ${p.code}${similar.f.code === p.code ? ' matches' : ''}`],
        differences: [`New event ID ${p.externalId}`, ...(similar.f.code && similar.f.code !== p.code ? [`Code differs (${similar.f.code})`] : [])] });
      ev.correlationId = id;
      return done('Correlation review', `Possible repeat of ${similar.f.id}. Queued as ${id} for supervisor review; not merged.`);
    }
    const f = openIncident(d, SYSTEM_USER, { assetId: a.id, symptom: `${p.message} (fleet ${p.code})`, reportedAt: p.observedAt, channel: 'Fleet event', source: 'Fleet alert', code: p.code,
      impact: p.severity === 'info' ? 'Uncertain' : 'Uncertain', eventId: ev.id, category: cat });
    ev.incidentId = f.id;
    const other = cands.find((c) => c.inWindow && !c.sameCat);
    const sup = ownerFor(d, a.siteId);
    d.notifications.push({ id: nextId(d, 'N'), at: nowISO(), toRole: 'supervisor', toSiteId: a.siteId, title: `Fleet fault on ${a.id}: ${f.id} awaiting triage`, body: `${p.code} ${p.message}. Impact not validated; equipment status unchanged.`, severity: f.priority === 'Critical' ? 'critical' : 'warning', link: { kind: 'fault', id: f.id }, ruleId: 'AR-17', read: false, dedupeKey: `fleetinc:${f.id}` });
    return done('New incident', `${f.id} opened on ${a.id} awaiting triage (${sup.name}).${other ? ` Different issue from ${other.f.id}; not merged.` : ''} Availability unchanged until a supervisor validates impact.`);
  });
}
const SYSTEM_USER = { id: 'SYSTEM', role: 'admin', name: 'Automation', siteScope: 'all' } as User;

// ---------------- S07 escalations ----------------
export function dueEscalations(db: DB, at = nowMs()) {
  const out: { f: Fault; ruleId: string; toRole: User['role']; reason: string; key: string }[] = [];
  for (const f of db.faults.filter(isActiveIncident)) {
    const pr = incPriority(f);
    const age = (at - ms(f.reportedAt)) / HOUR;
    const st = incidentState(db, f);
    for (const r of db.escalationRules.filter((x) => x.enabled && x.priorities.includes(pr))) {
      const key = `esc:${f.id}:${r.id}`;
      if (db.escalations.some((e) => e.key === key)) continue;
      let hit: string | undefined;
      if (r.metric === 'acknowledge' && !f.acknowledgedAt && age > r.thresholdHours) hit = `${pr} incident not acknowledged within ${r.thresholdHours * 60} min.`;
      if (r.metric === 'triage' && !f.triagedAt && age > r.thresholdHours) hit = `${pr} incident not triaged within ${r.thresholdHours} h of receipt.`;
      if (r.metric === 'owner' && !f.ownerUserId && age > r.thresholdHours) hit = `${pr} incident without an owner after ${r.thresholdHours} h.`;
      if (r.metric === 'job_overdue') { const w = openLinkedJobs(db, f).find((x) => ms(x.dueAt) < at && !['Completed by Technician', 'Awaiting Review'].includes(x.status)); if (w) hit = `Linked job ${w.id} passed its due time (${fmtDateTime(w.dueAt)}).`; }
      if (r.metric === 'review_overdue' && st === 'Awaiting Verification') { const w = openLinkedJobs(db, f).find((x) => x.status === 'Awaiting Review'); const since = w ? ms(w.history.at(-1)!.at) : at; if (w && (at - since) / HOUR > r.thresholdHours) hit = `${w.id} waiting for verification more than ${r.thresholdHours} h.`; }
      if (r.metric === 'stale_data') { const a = db.assets.find((x) => x.id === f.assetId); if (a && isTelemetryStale(db, a, at)) hit = `Fleet data for ${a.id} is stale while ${f.id} is open.`; }
      if (r.metric === 'repeat') { const g = repeatGroups(db, { id: 'SYSTEM', role: 'admin', siteScope: 'all' } as User, 60, at).find((x) => x.asset.id === f.assetId && x.category === incCategory(f) && x.incidents.length >= 3 && x.incidents.some((y) => y.id === f.id)); if (g) hit = `Repeat fault: ${g.incidents.length} ${g.category.toLowerCase()} incidents in 60 days.`; }
      if (r.metric === 'no_staff' && f.triagedAt && (at - ms(f.triagedAt)) / HOUR > r.thresholdHours) { const plan = recoveryPlan(db, f); if (plan.noStaff && !plan.job?.assignedTechnicianId) hit = `No eligible technician at ${siteName(db, f.siteId)} for ${f.assetId}.`; }
      if (r.metric === 'awaiting_info' && f.awaitingInfo?.length && age > r.thresholdHours) hit = `Waiting for information (${f.awaitingInfo.join(', ')}) more than ${r.thresholdHours} h.`;
      if (hit) out.push({ f, ruleId: r.id, toRole: r.toRole, reason: hit, key });
    }
  }
  return out;
}
/** AR-22: one notification per incident and rule (no spam). */
export function runEscalations(user: User) {
  const due = dueEscalations(store.get());
  if (!due.length) return { created: [] as string[] };
  return store.transact(user, 'Automation', (d, audit) => {
    const created: string[] = [];
    for (const x of dueEscalations(d)) {
      const nid = nextId(d, 'N');
      d.notifications.push({ id: nid, at: nowISO(), toRole: x.toRole, toSiteId: x.f.siteId, title: `Escalation: ${x.f.id} (${x.f.assetId})`, body: `${x.reason} (${d.escalationRules.find((r) => r.id === x.ruleId)?.policy})`, severity: incPriority(x.f) === 'Critical' ? 'critical' : 'warning', link: { kind: 'fault', id: x.f.id }, ruleId: 'AR-22', read: false, dedupeKey: x.key });
      const id = nextId(d, 'ESC');
      d.escalations.push({ id, incidentId: x.f.id, ruleId: x.ruleId, key: x.key, triggeredAt: nowISO(), toRole: x.toRole, reason: x.reason, notificationId: nid });
      d.automationRuns.push({ id: nextId(d, 'RUN'), ruleId: 'AR-22', at: nowISO(), idempotencyKey: x.key, outcome: 'Executed', detail: `${id}: ${x.reason} → ${ROLES[x.toRole].label}` });
      audit({ action: 'Incident escalated', entity: 'escalation', entityId: id, detail: `${x.f.id}: ${x.reason}`, outcome: 'success' });
      created.push(id);
    }
    return { created };
  });
}

// ---------------- notes, communication, demo controls ----------------
export function addIncidentNote(user: User, incidentId: ID, text: string, kind: IncidentObservation['kind'] = 'Note') {
  const db = store.get();
  const f = db.faults.find((x) => x.id === incidentId);
  if (!f || !incidentVisible(db, user, f)) throw new ActionError('not_found', `Incident ${incidentId} not found in your scope.`);
  if (!can(user.role, 'incident.note')) throw new ActionError('unauthorized', `${ROLES[user.role].label} cannot add incident notes.`);
  if (text.trim().length < 5) throw new ActionError('validation', 'Note is too short.');
  return store.transact(user, 'UI', (d, audit) => {
    const id = nextId(d, 'IO');
    const verified = ['supervisor', 'maint_manager'].includes(user.role);
    d.incidentObs.push({ id, incidentId, observedAt: nowISO(), receivedAt: nowISO(), authorUserId: user.id, source: `${user.name} (${ROLES[user.role].label})`, kind, text: text.trim(), verified, visibility: 'internal' });
    audit({ action: 'Incident note added', entity: 'fault', entityId: incidentId, detail: `${id} (${verified ? 'approved note' : 'unverified observation'})`, outcome: 'success' });
    return id;
  });
}

export function draftCustomerUpdate(user: User, incidentId: ID, channel: 'Email (simulated)' | 'WhatsApp (simulated)' | 'SMS (simulated)' | 'Portal') {
  const db = store.get();
  const f = db.faults.find((x) => x.id === incidentId);
  if (!f || !incidentVisible(db, user, f)) throw new ActionError('not_found', `Incident ${incidentId} not found in your scope.`);
  if (!can(user.role, 'customer.communicate')) throw new ActionError('unauthorized', `${ROLES[user.role].label} cannot draft customer updates.`);
  if (!f.customerId) throw new ActionError('validation', `${f.id} has no assigned customer; there is no recipient for an update.`);
  const m = draftCustomerMessage(db, f, channel);
  return store.transact(user, 'UI', (d, audit) => {
    const id = nextId(d, 'CU');
    d.customerUpdates.push({ id, incidentId, channel, body: m.body, facts: m.facts, excluded: m.excluded, status: 'Draft', createdBy: user.id, createdAt: nowISO() });
    d.automationRuns.push({ id: nextId(d, 'RUN'), ruleId: 'AR-23', at: nowISO(), idempotencyKey: `cu:${incidentId}:${id}`, outcome: 'Awaiting approval', detail: `${id} drafted by Communication Agent; approval required; never sent.` });
    audit({ action: 'Customer update drafted', entity: 'customerUpdate', entityId: id, detail: `${channel} for ${incidentId}`, outcome: 'success' });
    return id;
  });
}

/** Demo control: simulate a linked-job event that M05/M07 will own (hold for parts, technician submission). Uses the shared work-order lifecycle. */
export function simulateLinkedJobEvent(user: User, workOrderId: ID, ev: 'parts_hold' | 'submit') {
  if (!can(user.role, 'demo.reset')) throw new ActionError('unauthorized', 'Only demo controllers can simulate linked job events.');
  const db = store.get();
  const w = db.workOrders.find((x) => x.id === workOrderId);
  if (!w) throw new ActionError('not_found', `${workOrderId} not found.`);
  if (ev === 'parts_hold' && !['Triaged', 'Assigned', 'In Progress'].includes(w.status)) throw new ActionError('validation', `${w.id} is ${w.status}; a parts hold applies to Triaged, Assigned or In Progress jobs.`);
  if (ev === 'submit' && !['Assigned', 'In Progress'].includes(w.status)) throw new ActionError('validation', `${w.id} is ${w.status}; only assigned or in-progress work can be submitted.`);
  return store.transact(user, 'Automation', (d, audit) => {
    const x = d.workOrders.find((y) => y.id === workOrderId)!;
    const push = (to: WorkOrder['status'], note: string) => { x.history.push({ at: nowISO(), from: x.status, to, by: 'SYSTEM', note }); x.status = to; x.version++; };
    const a = d.assets.find((y) => y.id === x.assetId)!;
    if (ev === 'parts_hold') {
      push('On Hold', 'Simulated M05 event (demo control): parts unavailable');
      x.holdReason = 'Parts Unavailable'; x.holdNote = 'Conveyor drive motor P-120 not in stock at this site (synthetic).';
      const pid = `PR-${510 + d.partRequests.length}`;
      d.partRequests.push({ id: pid, workOrderId: x.id, partId: 'P-120', siteId: x.siteId, qty: 1, status: 'Short', requestedAt: nowISO() });
      d.notifications.push({ id: nextId(d, 'N'), at: nowISO(), toRole: 'storekeeper', title: `Parts shortage: ${x.id}`, body: `Conveyor drive motor P-120 not in stock at ${siteName(d, x.siteId)}. Linked incident ${x.faultId ?? '—'} is Blocked.`, severity: 'warning', link: { kind: 'workOrder', id: x.id }, ruleId: 'AR-20', read: false, dedupeKey: `inchold:${x.id}` });
      d.automationRuns.push({ id: nextId(d, 'RUN'), ruleId: 'AR-20', at: nowISO(), idempotencyKey: `inchold:${x.id}`, outcome: 'Executed', detail: `${x.id} on hold for parts; incident ${x.faultId} shown as Blocked; stores notified.` });
      audit({ action: 'Linked job put on hold (simulated M05 event)', entity: 'workOrder', entityId: x.id, detail: `Parts Unavailable; ${pid}`, before: x.history.at(-1)!.from ?? '', after: 'On Hold', outcome: 'success' });
    } else {
      if (x.status === 'Assigned') { push('In Progress', 'Simulated M07 event: work started'); x.repairStartedAt = nowISO(); if (a.availability === 'Breakdown') { a.availability = 'Maintenance'; a.version++; } }
      push('Completed by Technician', 'Simulated M07 event: technician completed'); x.technicianCompletedAt = nowISO(); x.loggedHours = Math.max(x.loggedHours, x.estimatedHours);
      push('Awaiting Review', 'Simulated M07 event: submitted for review');
      if (a.availability !== 'Awaiting Authorized Release') { const from = a.availability; a.availability = 'Awaiting Authorized Release'; a.version++; audit({ action: 'Availability changed', entity: 'asset', entityId: a.id, detail: `Work submitted on ${x.id}; awaiting authorized release (M08). Downtime stays open.`, before: from, after: 'Awaiting Authorized Release', outcome: 'success' }); }
      const qr = `QR-${803 + d.reviews.length - 2}`;
      d.reviews.push({ id: qr, workOrderId: x.id, assetId: a.id, submittedAt: nowISO(), reviewerRole: 'quality', status: 'Pending', missingItems: [] });
      d.notifications.push({ id: nextId(d, 'N'), at: nowISO(), toRole: 'quality', title: `Verification needed: ${x.id}`, body: `${a.id} work submitted for incident ${x.faultId ?? '—'}. Release only through M08.`, severity: 'info', link: { kind: 'workOrder', id: x.id }, ruleId: 'AR-21', read: false, dedupeKey: `increview:${x.id}` });
      d.automationRuns.push({ id: nextId(d, 'RUN'), ruleId: 'AR-21', at: nowISO(), idempotencyKey: `increview:${x.id}`, outcome: 'Executed', detail: `${x.id} awaiting verification (${qr}); quality notified; no release.` });
      audit({ action: 'Linked job submitted (simulated M07 event)', entity: 'workOrder', entityId: x.id, detail: `${qr} queued for quality review`, after: 'Awaiting Review', outcome: 'success' });
    }
    return x.id;
  });
}
