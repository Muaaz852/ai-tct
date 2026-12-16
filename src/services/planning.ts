/**
 * M06 planning services. Every slot change, plan publish, roster exception and
 * acknowledgement goes through the shared preview → confirm → audit flow
 * (operations.ts dispatches here). Hard constraints come from domain/planning and
 * are recomputed at commit. Publishing writes the shared M05 assignment once; it
 * never starts work, logs labor, moves a due target, releases an asset or issues stock.
 */
import { MIN, ms, nowISO } from '../domain/clock';
import { evaluateSlot, liveSlots, overlaps, reqFor, slotEnd, slotOf, techOf } from '../domain/planning';
import { inScope, type Permission } from '../domain/rbac';
import type { ActionPreviewRecord, ActionType, AuditEntry, DB, ID, PlanChange, PlanSlot, User, WorkOrder } from '../domain/types';
import { nextId, store } from '../data/store';
import type { Receipt } from './operations';

export const PLAN_ACTIONS: ActionType[] = ['plan_slot_change', 'plan_propose', 'plan_publish', 'plan_reject', 'roster_exception_request', 'roster_exception_decide', 'schedule_ack'];
export const isPlanAction = (t: ActionType) => PLAN_ACTIONS.includes(t);
export const PLAN_ACTION_LABEL: Record<string, string> = {
  plan_slot_change: 'Approve schedule change', plan_propose: 'Submit plan for approval', plan_publish: 'Approve and publish plan', plan_reject: 'Reject plan',
  roster_exception_request: 'Request roster exception', roster_exception_decide: 'Decide roster exception', schedule_ack: 'Acknowledge schedule',
};
const PERM: Record<string, Permission> = {
  plan_slot_change: 'plan.publish', plan_propose: 'plan.propose', plan_publish: 'plan.publish', plan_reject: 'plan.publish',
  roster_exception_request: 'roster.request', roster_exception_decide: 'roster.approve', schedule_ack: 'schedule.ack',
};
type Check = ActionPreviewRecord['checks'][number];
type EvalInput = { actionType: ActionType; target: ActionPreviewRecord['target']; params?: Record<string, unknown> };
const str = (v: unknown) => String(v ?? '').trim();
const tname = (db: DB, id?: ID) => techOf(db, id)?.name ?? id ?? '—';
const t = (iso?: string) => (iso ? new Date(iso).toLocaleString('en-GB', { timeZone: 'Asia/Riyadh', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false }) : '—');
export const techIdsOf = (v: unknown): ID[] => (Array.isArray(v) ? v.map(String) : str(v).split(',').map((x) => x.trim())).filter(Boolean);

/** Parse and normalise one change: end defaults to the effort-based end inside the first technician's roster. */
export function changeFrom(db: DB, w: WorkOrder, p: Record<string, unknown>): PlanChange {
  const techIds = techIdsOf(p.technicianIds ?? p.technicianId);
  const start = str(p.start);
  const end = str(p.end) || (start && techIds[0] ? new Date(slotEnd(db, techIds[0], ms(start), reqFor(db, w).minutes) ?? ms(start) + reqFor(db, w).minutes * MIN).toISOString() : '');
  return { workOrderId: w.id, kind: slotOf(db, w.id) ? 'move' : 'assign', technicianIds: techIds, start, end, resourceId: str(p.resourceId) || undefined, beforeSlotId: slotOf(db, w.id)?.id, reason: str(p.reason) || undefined };
}

/** Evaluate a list of changes in order; later changes see earlier ones as provisional bookings. */
export function evaluateChanges(db: DB, user: User, changes: PlanChange[]) {
  const checks: Check[] = [];
  const warnings: string[] = [];
  const lines: string[] = [];
  const prov: Pick<PlanSlot, 'technicianIds' | 'start' | 'end' | 'workOrderId' | 'resourceId'>[] = [];
  const seen = new Set<ID>();
  for (const c of changes) {
    const w = db.workOrders.find((x) => x.id === c.workOrderId);
    if (!w) { checks.push({ label: `${c.workOrderId} exists`, ok: false }); continue; }
    checks.push({ label: `${w.id}: inside your site scope`, ok: inScope(user, db, w.siteId), detail: w.siteId });
    checks.push({ label: `${w.id}: appears once in this plan`, ok: !seen.has(w.id) }); seen.add(w.id);
    if (!c.start || !c.end || !c.technicianIds.length) { checks.push({ label: `${w.id}: technician and slot selected`, ok: false, detail: 'Choose a technician and start time' }); continue; }
    // the job's own current slot is replaced, so it must not count against itself
    const db2: DB = { ...db, planSlots: db.planSlots.filter((s) => s.workOrderId !== w.id) };
    const ev = evaluateSlot(db2, w, c.technicianIds, ms(c.start), ms(c.end), c.resourceId, prov);
    checks.push(...ev.checks.map((x) => ({ ...x, label: `${w.id}: ${x.label}` })));
    warnings.push(...ev.warnings.map((x) => `${w.id}: ${x}`));
    const before = slotOf(db, w.id);
    lines.push(`${w.id}: ${before ? `${before.technicianIds.map((x) => tname(db, x)).join(' + ')} ${t(before.start)}–${t(before.end)} → ` : ''}${c.technicianIds.map((x) => tname(db, x)).join(' + ')} ${t(c.start)}–${t(c.end)}${c.resourceId ? ` in ${db.planResources.find((r) => r.id === c.resourceId)?.name}` : ''}`);
    prov.push({ workOrderId: w.id, technicianIds: c.technicianIds, start: c.start, end: c.end, resourceId: c.resourceId });
  }
  return { checks, warnings, lines };
}

export function planTargetVersion(db: DB, tg: ActionPreviewRecord['target']): string {
  const stamp = `sl${db.counters.SL ?? 0}|live${liveSlots(db).length}|rx${db.rosterExceptions.filter((x) => x.status === 'Approved').length}`;
  if (tg.kind === 'plan') { const pl = db.plans.find((x) => x.id === tg.id); return `pl:${pl?.status}|${pl?.changes.map((c) => db.workOrders.find((w) => w.id === c.workOrderId)?.version).join(',')}|${stamp}`; }
  if (tg.kind === 'workOrder') return `wo${db.workOrders.find((w) => w.id === tg.id)?.version}|${stamp}`;
  if (tg.kind === 'rosterException') return `rx:${db.rosterExceptions.find((x) => x.id === tg.id)?.status}|${stamp}`;
  if (tg.kind === 'planSlot') { const s = db.planSlots.find((x) => x.id === tg.id); return `sl:${s?.status}|${s?.version}|acks${db.scheduleAcks.length}`; }
  if (tg.kind === 'technician') return `t:${db.rosterExceptions.length}`;
  return `new:${db.plans.length}|${stamp}`;
}

export interface PlanEval { checks: Check[]; warnings: string[]; changes: string[]; perm: Permission; siteId?: ID; notFound?: string; ok: boolean }

export function evaluatePlan(db: DB, user: User, input: EvalInput): PlanEval {
  const p = input.params ?? {};
  const checks: Check[] = [];
  const warnings: string[] = [];
  const changes: string[] = [];
  const perm = PERM[input.actionType];
  let siteId: ID | undefined;
  let notFound: string | undefined;
  const tg = input.target;
  switch (input.actionType) {
    case 'plan_slot_change': {
      const w = db.workOrders.find((x) => x.id === tg.id);
      if (!w) { notFound = `${tg.id} does not exist.`; break; }
      siteId = w.siteId;
      const c = changeFrom(db, w, p);
      const before = slotOf(db, w.id);
      if (before && w.assignedTechnicianId && !c.technicianIds.includes(w.assignedTechnicianId)) checks.push({ label: 'Reassignment reason recorded', ok: str(p.reason).length >= 5, detail: str(p.reason) || 'Reason required (5+ characters)' });
      const ev = evaluateChanges(db, user, [c]);
      checks.push(...ev.checks); warnings.push(...ev.warnings);
      changes.push(...ev.lines, `M05 ${w.id}: ${w.status === 'Triaged' ? 'Triaged → Assigned' : 'assignment and slot updated'}; due target ${t(w.dueAt)} unchanged.`, 'In-app notification to the technician. Work start, labor, asset status and stock unchanged.');
      break;
    }
    case 'plan_propose': {
      const list = (p.changes as PlanChange[] | undefined) ?? [];
      checks.push({ label: 'At least one change', ok: list.length > 0, detail: `${list.length} change(s)` });
      const ev = evaluateChanges(db, user, list);
      checks.push(...ev.checks); warnings.push(...ev.warnings);
      const skipped = (p.skipped as { workOrderId: ID; reason: string }[] | undefined) ?? [];
      changes.push(`Save plan version (Pending approval) with ${list.length} change(s)${skipped.length ? ` and ${skipped.length} unallocated job(s) listed` : ''}.`, ...ev.lines, 'No assignment changes until a supervisor approves.');
      break;
    }
    case 'plan_publish':
    case 'plan_reject': {
      const pl = db.plans.find((x) => x.id === tg.id);
      if (!pl) { notFound = `Plan ${tg.id} does not exist.`; break; }
      checks.push({ label: 'Plan is pending approval', ok: pl.status === 'Pending approval', detail: pl.status });
      checks.push({ label: 'Plan sites inside your scope', ok: pl.siteIds.every((s) => inScope(user, db, s)), detail: pl.siteIds.join(', ') });
      siteId = pl.siteIds[0];
      if (input.actionType === 'plan_reject') {
        checks.push({ label: 'Reason recorded', ok: str(p.note).length >= 5, detail: str(p.note) || 'Reason required (5+ characters)' });
        changes.push(`${pl.id} → Rejected. Current published plan unchanged.`);
        break;
      }
      checks.push({ label: 'Approver is not the proposer', ok: pl.createdBy !== user.id || user.role === 'maint_manager', detail: `Proposed by ${db.users.find((u) => u.id === pl.createdBy)?.name}` });
      const ev = evaluateChanges(db, user, pl.changes);
      checks.push(...ev.checks.map((c) => ({ ...c, label: `Revalidated: ${c.label}` }))); warnings.push(...ev.warnings);
      changes.push(`Publish ${pl.id}: ${pl.changes.length} slot(s), applied atomically through the shared M05 assignment.`, ...ev.lines, 'One in-app notification per technician (AR-38). Due targets, labor, asset status and stock unchanged.');
      break;
    }
    case 'roster_exception_request': {
      const tech = techOf(db, tg.id);
      if (!tech) { notFound = `Technician ${tg.id} does not exist.`; break; }
      siteId = tech.siteId;
      checks.push({ label: 'You are the assigned technician or a planner/supervisor', ok: user.role !== 'technician' || user.technicianId === tech.id, detail: user.role === 'technician' ? 'Technicians request exceptions for themselves only' : undefined });
      const s = ms(str(p.start)), e = ms(str(p.end));
      checks.push({ label: 'Valid window', ok: Number.isFinite(s) && Number.isFinite(e) && e > s, detail: `${t(str(p.start))} – ${t(str(p.end))}` });
      checks.push({ label: 'Reason recorded', ok: str(p.reason).length >= 5, detail: str(p.reason) || 'Reason required' });
      const hit = Number.isFinite(s) && e > s ? liveSlots(db).filter((x) => x.technicianIds.includes(tech.id) && overlaps([ms(x.start), ms(x.end)], [s, e])) : [];
      if (hit.length) warnings.push(`Overlaps published slot(s) ${hit.map((x) => x.workOrderId).join(', ')}. If approved they are flagged, not reassigned automatically.`);
      changes.push(`Exception request for ${tech.name} (${str(p.kind) || 'Absence'}), status Requested. Eligibility is not changed until a supervisor approves.`);
      break;
    }
    case 'roster_exception_decide': {
      const rx = db.rosterExceptions.find((x) => x.id === tg.id);
      if (!rx) { notFound = `Roster exception ${tg.id} does not exist.`; break; }
      siteId = techOf(db, rx.technicianId)?.siteId;
      checks.push({ label: 'Exception is awaiting a decision', ok: rx.status === 'Requested', detail: rx.status });
      checks.push({ label: 'Decision chosen', ok: ['Approved', 'Rejected'].includes(str(p.decision)), detail: str(p.decision) || 'Approve or reject' });
      const hit = liveSlots(db).filter((x) => x.technicianIds.includes(rx.technicianId) && overlaps([ms(x.start), ms(x.end)], [ms(rx.start), ms(rx.end)]));
      changes.push(`${rx.id} → ${str(p.decision) || '?'}.`);
      if (str(p.decision) === 'Approved' && hit.length) changes.push(`Flags ${hit.map((x) => x.workOrderId).join(', ')} as conflicts and notifies the planner (AR-36). No automatic reassignment.`);
      break;
    }
    case 'schedule_ack': {
      const s = db.planSlots.find((x) => x.id === tg.id);
      if (!s) { notFound = `Slot ${tg.id} does not exist.`; break; }
      siteId = db.workOrders.find((w) => w.id === s.workOrderId)?.siteId;
      checks.push({ label: 'You are the assigned technician on this slot', ok: !!user.technicianId && s.technicianIds.includes(user.technicianId), detail: s.technicianIds.map((x) => tname(db, x)).join(', ') });
      checks.push({ label: 'Slot is published', ok: s.status === 'Published', detail: s.status });
      const kind = str(p.kind) || 'Acknowledged';
      if (kind === 'Conflict reported') checks.push({ label: 'Conflict described', ok: str(p.note).length >= 5, detail: str(p.note) || 'Describe the conflict' });
      changes.push(kind === 'Conflict reported' ? `Conflict report on ${s.workOrderId} sent to the planner. The slot stays as published until a planner changes it.` : `Acknowledge ${s.workOrderId} slot ${t(s.start)}–${t(s.end)}. No job status change.`);
      break;
    }
  }
  return { checks, warnings, changes, perm, siteId, notFound, ok: checks.every((c) => c.ok) };
}

type AuditFn = (a: Omit<AuditEntry, 'id' | 'at' | 'actorUserId' | 'actorRole' | 'via'>) => void;

/** The one place a slot is written. M05 assignment and M01 approvals call this too, so slots never fork. */
export function bookSlot(d: DB, w: WorkOrder, techIds: ID[], start: string, end: string, by: ID, planId = 'MANUAL', resourceId?: ID): PlanSlot {
  for (const s of d.planSlots.filter((x) => x.workOrderId === w.id && x.status === 'Published')) { s.status = 'Superseded'; s.version++; }
  const s: PlanSlot = { id: nextId(d, 'SL'), workOrderId: w.id, technicianIds: techIds, start, end, resourceId, status: 'Published', planId, createdAt: nowISO(), createdBy: by, version: 1 };
  d.planSlots.push(s);
  return s;
}
/** Default slot for an assignment made outside planning: next 30 minutes for the job's effort inside the roster. */
export function defaultSlot(d: DB, w: WorkOrder, techId: ID, startIso: string) {
  const s = ms(startIso);
  return new Date(slotEnd(d, techId, s, reqFor(d, w).minutes) ?? s + reqFor(d, w).minutes * MIN).toISOString();
}

function applyChange(d: DB, user: User, c: PlanChange, planId: ID, audit: AuditFn) {
  const w = d.workOrders.find((x) => x.id === c.workOrderId)!;
  const prev = w.assignedTechnicianId;
  const slot = bookSlot(d, w, c.technicianIds, c.start!, c.end!, user.id, planId, c.resourceId);
  const lead = c.technicianIds[0];
  if (w.status === 'Triaged') { w.history.push({ at: nowISO(), from: 'Triaged', to: 'Assigned', by: user.id, note: `Planned in ${planId} (${slot.id})` }); w.status = 'Assigned'; }
  else w.history.push({ at: nowISO(), from: w.status, to: w.status, by: user.id, note: `Rescheduled in ${planId}: ${slot.id}${prev !== lead ? ` (${tname(d, prev)} → ${tname(d, lead)})` : ''}${c.reason ? `: ${c.reason}` : ''}` });
  w.assignedTechnicianId = lead; w.scheduledStart = c.start; w.version++;
  (w.assignmentHistory ??= []).push({ at: nowISO(), technicianId: lead, by: user.id, reason: c.reason, slotStart: c.start });
  for (const ap of d.proposals.filter((y) => y.workOrderId === w.id && y.status === 'Awaiting approval')) { ap.status = 'Rejected'; ap.decidedBy = user.id; ap.decidedAt = nowISO(); ap.decisionNote = `Superseded by ${planId}`; }
  for (const tid of c.technicianIds) {
    const key = `slot:${slot.id}:${tid}`;
    if (!d.notifications.some((n) => n.dedupeKey === key)) d.notifications.push({ id: nextId(d, 'N'), at: nowISO(), toRole: 'technician', toSiteId: w.siteId, title: `Schedule: ${w.id} ${t(c.start)}`, body: `${tname(d, tid)}: ${w.title} on ${w.assetId}, ${t(c.start)}–${t(c.end)}.`, severity: 'info', link: { kind: 'workOrder', id: w.id }, ruleId: 'AR-38', read: false, dedupeKey: key });
  }
  audit({ action: prev ? 'Schedule changed' : 'Job scheduled', entity: 'workOrder', entityId: w.id, detail: `${slot.id}: ${c.technicianIds.map((x) => tname(d, x)).join(' + ')} ${t(c.start)}–${t(c.end)} (${planId})`, before: prev ? tname(d, prev) : 'Triaged', after: tname(d, lead), outcome: 'success' });
  return slot;
}

export function executePlan(user: User, pv: ActionPreviewRecord, via: AuditEntry['via']): Receipt {
  const p = pv.params;
  const ids: ID[] = [];
  return store.transact(user, via, (d, audit0): Receipt => {
    const audit: AuditFn = (a) => { audit0({ ...a }); ids.push(`AUD-${String(d.counters.AUD ?? 0).padStart(6, '0')}`); };
    let resultRef = '';
    let message = '';
    const run = (ruleId: string, key: string, detail: string) => d.automationRuns.push({ id: nextId(d, 'RUN'), ruleId, at: nowISO(), idempotencyKey: key, outcome: 'Executed', detail });
    switch (pv.actionType) {
      case 'plan_slot_change': {
        const w = d.workOrders.find((x) => x.id === pv.target.id)!;
        const c = changeFrom(d, w, p);
        const pl = { id: nextId(d, 'PLN'), title: `Schedule change ${w.id}`, siteIds: [w.siteId], horizonStart: c.start!, horizonEnd: c.end!, status: 'Published' as const, mode: 'Manual' as const, createdBy: user.id, createdAt: nowISO(), changes: [c], skipped: [], decidedBy: user.id, decidedAt: nowISO(), slotIds: [] as ID[] };
        const s = applyChange(d, user, c, pl.id, audit);
        pl.slotIds.push(s.id); d.plans.push(pl);
        run('AR-38', `plan-publish:${pl.id}`, `${w.id} → ${s.id}`);
        resultRef = w.id; message = `${w.id} scheduled ${t(c.start)}–${t(c.end)} with ${c.technicianIds.map((x) => tname(d, x)).join(' + ')} (${s.id}).`;
        break;
      }
      case 'plan_propose': {
        const list = p.changes as PlanChange[];
        const pl = { id: nextId(d, 'PLN'), title: str(p.title) || `Plan proposal ${t(nowISO())}`, siteIds: [...new Set(list.map((c) => d.workOrders.find((w) => w.id === c.workOrderId)!.siteId))], horizonStart: str(p.horizonStart) || list[0].start!, horizonEnd: str(p.horizonEnd) || list.at(-1)!.end!,
          status: 'Pending approval' as const, mode: (str(p.mode) || 'Manual') as 'Manual', createdBy: user.id, createdAt: nowISO(), changes: structuredClone(list), skipped: (p.skipped as { workOrderId: ID; reason: string }[]) ?? [] };
        d.plans.push(pl);
        for (const sid of pl.siteIds) { const key = `plan-pending:${pl.id}:${sid}`; d.notifications.push({ id: nextId(d, 'N'), at: nowISO(), toRole: 'supervisor', toSiteId: sid, title: `Plan awaiting approval: ${pl.id}`, body: `${user.name} proposed ${list.length} change(s).`, severity: 'info', link: { kind: 'plan', id: pl.id }, read: false, dedupeKey: key }); }
        audit({ action: 'Plan submitted for approval', entity: 'plan', entityId: pl.id, detail: `${list.length} change(s), ${pl.skipped.length} unallocated`, before: '—', after: 'Pending approval', outcome: 'success' });
        resultRef = pl.id; message = `${pl.id} submitted for approval. No assignment changed yet.`;
        break;
      }
      case 'plan_publish': {
        const pl = d.plans.find((x) => x.id === pv.target.id)!;
        pl.slotIds = pl.changes.map((c) => applyChange(d, user, c, pl.id, audit).id);
        pl.status = 'Published'; pl.decidedBy = user.id; pl.decidedAt = nowISO();
        run('AR-38', `plan-publish:${pl.id}`, `${pl.slotIds.length} slot(s) published`);
        audit({ action: 'Plan published', entity: 'plan', entityId: pl.id, detail: `${pl.slotIds.length} slot(s)`, before: 'Pending approval', after: 'Published', outcome: 'success' });
        resultRef = pl.id; message = `${pl.id} published: ${pl.slotIds.length} slot(s) applied.`;
        break;
      }
      case 'plan_reject': {
        const pl = d.plans.find((x) => x.id === pv.target.id)!;
        pl.status = 'Rejected'; pl.decidedBy = user.id; pl.decidedAt = nowISO(); pl.decisionNote = str(p.note);
        audit({ action: 'Plan rejected', entity: 'plan', entityId: pl.id, detail: str(p.note), before: 'Pending approval', after: 'Rejected', outcome: 'success' });
        resultRef = pl.id; message = `${pl.id} rejected. Published plan unchanged.`;
        break;
      }
      case 'roster_exception_request': {
        const tech = techOf(d, pv.target.id)!;
        const rx = { id: nextId(d, 'RX', 3), technicianId: tech.id, start: new Date(str(p.start)).toISOString(), end: new Date(str(p.end)).toISOString(), kind: (str(p.kind) || 'Absence') as 'Absence', reason: str(p.reason), status: 'Requested' as const, requestedBy: user.id, requestedAt: nowISO() };
        d.rosterExceptions.push(rx);
        d.notifications.push({ id: nextId(d, 'N'), at: nowISO(), toRole: 'supervisor', toSiteId: tech.siteId, title: `Roster exception requested: ${tech.name}`, body: `${rx.kind} ${t(rx.start)}–${t(rx.end)}: ${rx.reason}`, severity: 'info', link: { kind: 'rosterException', id: rx.id }, read: false, dedupeKey: `rx:${rx.id}` });
        audit({ action: 'Roster exception requested', entity: 'rosterException', entityId: rx.id, detail: `${tech.name} ${rx.kind}`, before: '—', after: 'Requested', outcome: 'success' });
        resultRef = rx.id; message = `${rx.id} requested for ${tech.name}. Awaiting supervisor decision.`;
        break;
      }
      case 'roster_exception_decide': {
        const rx = d.rosterExceptions.find((x) => x.id === pv.target.id)!;
        rx.status = str(p.decision) as 'Approved'; rx.decidedBy = user.id; rx.decidedAt = nowISO(); rx.decisionNote = str(p.note) || undefined;
        if (rx.status === 'Approved') {
          const hit = liveSlots(d).filter((x) => x.technicianIds.includes(rx.technicianId) && overlaps([ms(x.start), ms(x.end)], [ms(rx.start), ms(rx.end)]));
          if (hit.length) {
            d.notifications.push({ id: nextId(d, 'N'), at: nowISO(), toRole: 'planner', toSiteId: techOf(d, rx.technicianId)?.siteId, title: `Absence affects ${hit.length} slot(s)`, body: `${tname(d, rx.technicianId)}: ${hit.map((x) => x.workOrderId).join(', ')} need replanning.`, severity: 'warning', link: { kind: 'rosterException', id: rx.id }, ruleId: 'AR-36', read: false, dedupeKey: `absence:${rx.id}` });
            run('AR-36', `absence:${rx.id}`, `Flagged ${hit.map((x) => x.workOrderId).join(', ')}; no reassignment`);
          }
        }
        audit({ action: `Roster exception ${rx.status.toLowerCase()}`, entity: 'rosterException', entityId: rx.id, detail: `${tname(d, rx.technicianId)} ${rx.kind}`, before: 'Requested', after: rx.status, outcome: 'success' });
        resultRef = rx.id; message = `${rx.id} ${rx.status.toLowerCase()}.`;
        break;
      }
      case 'schedule_ack': {
        const s = d.planSlots.find((x) => x.id === pv.target.id)!;
        const kind = (str(p.kind) || 'Acknowledged') as 'Acknowledged';
        const a = { id: nextId(d, 'ACK'), slotId: s.id, workOrderId: s.workOrderId, technicianId: user.technicianId!, at: nowISO(), kind, note: str(p.note) || undefined };
        d.scheduleAcks.push(a);
        if (kind === ('Conflict reported' as string)) d.notifications.push({ id: nextId(d, 'N'), at: nowISO(), toRole: 'planner', toSiteId: d.workOrders.find((w) => w.id === s.workOrderId)?.siteId, title: `Schedule conflict reported: ${s.workOrderId}`, body: `${user.name}: ${a.note}`, severity: 'warning', link: { kind: 'workOrder', id: s.workOrderId }, read: false, dedupeKey: `ack:${a.id}` });
        audit({ action: `Schedule ${kind === 'Acknowledged' ? 'acknowledged' : 'conflict reported'}`, entity: 'planSlot', entityId: s.id, detail: `${s.workOrderId}${a.note ? `: ${a.note}` : ''}`, before: '—', after: kind, outcome: 'success' });
        resultRef = s.workOrderId; message = kind === 'Acknowledged' ? `Slot for ${s.workOrderId} acknowledged.` : `Conflict on ${s.workOrderId} reported to the planner.`;
        break;
      }
    }
    const x = d.previews.find((y) => y.id === pv.id)!;
    x.status = 'Executed'; x.resultRef = resultRef;
    d.idempotency[`preview:${pv.id}`] = { at: nowISO(), resultRef };
    return { previewId: pv.id, actionType: pv.actionType, resultRef, message, auditIds: ids, replayed: false };
  });
}
