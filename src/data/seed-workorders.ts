/**
 * M05 seed extension: approved demo job templates, task lists, labor intervals,
 * synthetic evidence, holds and submissions for the 32 existing work orders.
 * Counts and IDs from M01–M04 are untouched (32 total, 25 open, 2 parts-blocked,
 * 2 awaiting review). Everything here is a synthetic fixture: no real repair
 * procedure, evidence or technical release is represented.
 */
import { MIN, ms, nowMs } from '../domain/clock';
import type { AutomationRule, DB, KnowledgeDoc, WOEvidence, WOLabor, WOTask, WOTemplate, WorkOrder } from '../domain/types';

const AUD: KnowledgeDoc['audience'] = ['ops_manager', 'maint_manager', 'supervisor', 'planner', 'technician', 'storekeeper', 'quality', 'admin'];
const doc = (revision: string, status: KnowledgeDoc['status'], chunks: [string, string][], effectiveDaysAgo: number, at: number): KnowledgeDoc => ({
  id: 'KB-WO-008', title: 'Work order lifecycle and evidence policy', category: 'Maintenance policy', docType: 'Company procedure', revision, status, effectiveFrom: new Date(at - effectiveDaysAgo * 86400000).toISOString(),
  supersededBy: status === 'Obsolete' ? 'KB-WO-008@1' : undefined, appliesTo: ['ALL'], audience: AUD, indexStatus: 'Indexed', owner: 'Maintenance Manager (demo)',
  source: 'Synthetic approved-for-demo record (not TCT or OEM material)', synthetic: true,
  chunks: chunks.map(([heading, text], i) => ({ id: `KB-WO-008@${revision}#${i + 1}`, heading, text })),
});

export const WO_KNOWLEDGE = (at: number): KnowledgeDoc[] => [
  doc('1', 'Approved (demo)', [
    ['Lifecycle', 'A work order moves Draft → Triaged → Assigned → In Progress → Awaiting Review → Closed. On Hold and Correction Required are controlled side states. Cancelled is terminal and needs a reason. Status is never edited directly; every change goes through the validated transition service with an audit entry.'],
    ['Evidence', 'Required tasks must be completed before submission. Tasks marked evidence-required need at least one attached record (note, measurement, photo or transcript) linked to that task. AI-drafted text is a draft until the technician confirms it. Missing evidence blocks submission.'],
    ['Holds and parts', 'A hold records the reason, owner, opened time and next review. A job on hold for Parts Unavailable resumes only after stores confirms a reservation or transfer receipt for every short part, or an authorized alternative disposition. Adding a part requirement never changes stock.'],
    ['Closure', 'Administrative closure by a supervisor or maintenance manager requires a verified review reference for the latest submission. Closure does not release equipment and does not close downtime; release happens only in the authorized review workflow (M08).'],
    ['Templates', 'Jobs reference an approved, versioned job template. A job keeps the template revision it was created with. AI may draft a structure from an approved source for review but cannot approve tasks or replace OEM documentation.'],
  ], 45, at),
  doc('0', 'Obsolete', [
    ['Closure (superseded)', 'Superseded wording: the assigned technician may close a job after completing tasks. This rule is obsolete and must not be used.'],
  ], 400, at),
];

const T = (label: string, required = true, evidence = false) => ({ label, required, evidence });
export const WO_TEMPLATES: WOTemplate[] = [
  { id: 'WT-CORR@1', code: 'WT-CORR', revision: '1', name: 'Corrective job record (demo)', woTypes: ['Corrective'], typeIds: ['ALL'], state: 'Approved (demo)', kbRef: 'KB-WO-008@1#2',
    tasks: [T('Confirm reported symptom and record observation', true, true), T('Make safe per site isolation procedure (reference only)'), T('Record work performed and parts used', true, true), T('Functional check after work, record result', true, true), T('Housekeeping and tool count', false)] },
  { id: 'WT-PM@1', code: 'WT-PM', revision: '1', name: 'Preventive service record (demo)', woTypes: ['Preventive'], typeIds: ['ALL'], state: 'Approved (demo)', kbRef: 'KB-WO-008@1#5',
    tasks: [T('Confirm asset identity and meter reading', true, true), T('Perform bound PM checklist (policy checklist reference)', true, true), T('Record consumables used'), T('Post-service functional check, record result', true, true)] },
  { id: 'WT-INSP@1', code: 'WT-INSP', revision: '1', name: 'Inspection record (demo)', woTypes: ['Inspection'], typeIds: ['ALL'], state: 'Approved (demo)', kbRef: 'KB-WO-008@1#2',
    tasks: [T('Visual walkaround', true, true), T('Safety equipment check', true, true), T('Record defects found (or none)')] },
  { id: 'WT-INSP@0', code: 'WT-INSP', revision: '0', name: 'Inspection record (superseded)', woTypes: ['Inspection'], typeIds: ['ALL'], state: 'Superseded', kbRef: 'KB-WO-008@0#1',
    tasks: [T('Visual walkaround'), T('Record defects')] },
  { id: 'WT-INV@1', code: 'WT-INV', revision: '1', name: 'Investigation record (demo)', woTypes: ['Investigation'], typeIds: ['ALL'], state: 'Approved (demo)', kbRef: 'KB-WO-008@1#2',
    tasks: [T('Collect history and fleet events', true, true), T('Record findings for qualified review', true, true), T('Propose next step (no diagnosis implied)')] },
  { id: 'WT-ACU-OVH@1', code: 'WT-ACU-OVH', revision: '1', name: 'ACU overhaul record (draft, not approved)', woTypes: ['Corrective'], typeIds: ['ACU'], state: 'Draft', kbRef: 'KB-WO-008@1#5',
    tasks: [T('Draft structure awaiting approval')] },
];

export const WO_RULES: AutomationRule[] = [
  { id: 'AR-28', name: 'Work order draft creation', module: 'M05', trigger: 'Authorized request, validated incident, eligible PM occurrence, service request or follow-up', conditions: 'Valid scope and type; no open job for the same source unless a distinct scope is justified', action: 'Persist one linked draft with template tasks; notify supervisor in-app', approver: 'Supervisor triages', enabled: true, idempotency: 'wo-draft:{source}:{sourceId}', retry: 'Safe replay (returns existing job)' },
  { id: 'AR-29', name: 'Assignment notification', module: 'M05', trigger: 'Authorized assignment or reassignment', conditions: 'Eligible technician (site, skill, shift, certification)', action: 'In-app notification to the assignee; assignment history kept', approver: 'Supervisor or maintenance manager', enabled: true, idempotency: 'wo-assign:{job}:{technician}', retry: 'n/a' },
  { id: 'AR-30', name: 'Hold and blocker routing', module: 'M05', trigger: 'Job placed on hold', conditions: 'Reason, owner and next review recorded', action: 'Notify stores for parts holds, owner otherwise; blocker visible in M01/M03/M04', approver: 'None (internal notification)', enabled: true, idempotency: 'wo-hold:{holdId}', retry: 'n/a' },
  { id: 'AR-31', name: 'Submission routing', module: 'M05', trigger: 'Technician submission', conditions: 'Required tasks, evidence, labor and parts reconciled', action: 'Freeze submission version, queue review, notify quality; no release', approver: 'Quality reviewer (M08)', enabled: true, idempotency: 'wo-submit:{job}:v{n}', retry: 'n/a' },
  { id: 'AR-32', name: 'Correction notification', module: 'M05', trigger: 'Reviewer requests correction', conditions: 'Reason and affected tasks recorded', action: 'Reopen tasks, keep prior submission, notify technician', approver: 'Quality reviewer or supervisor', enabled: true, idempotency: 'wo-correct:{job}:v{n}', retry: 'n/a' },
  { id: 'AR-33', name: 'Closure propagation', module: 'M05', trigger: 'Administrative closure with verified review reference', conditions: 'All closure checks pass', action: 'Propagate PM completion once (M04 AR-26); incident state derives; asset availability unchanged', approver: 'Supervisor or maintenance manager', enabled: true, idempotency: 'wo-close:{job}', retry: 'Exception recorded if propagation fails' },
  { id: 'AR-34', name: 'Work order overdue escalation', module: 'M05', trigger: 'Overdue check (demo control) after the clock advances', conditions: 'Open job past its due target', action: 'One in-app notification per job to the site supervisor; due target unchanged', approver: 'None (internal notification)', enabled: true, idempotency: 'wo-overdue:{job}', retry: 'n/a' },
];

export function bindTemplate(w: Pick<WorkOrder, 'type'>): string {
  return w.type === 'Corrective' ? 'WT-CORR@1' : w.type === 'Preventive' ? 'WT-PM@1' : w.type === 'Inspection' ? 'WT-INSP@1' : 'WT-INV@1';
}
export function tasksFromTemplate(db: DB, woId: string, templateId: string): WOTask[] {
  const t = db.woTemplates.find((x) => x.id === templateId);
  if (!t) return [];
  return t.tasks.map((x, i) => ({ id: `${woId}-T${i + 1}`, workOrderId: woId, order: i + 1, label: x.label, templateId, required: x.required, evidenceRequired: x.evidence, status: 'Open' as const }));
}

/** Idempotent: safe to run on a fresh seed or as a v14 → v15 migration of saved demo data. */
export function extendWithM05(db: DB): void {
  if (db.woTemplates?.length) return;
  const at = db.clockMs ?? nowMs();
  db.knowledge = [...db.knowledge, ...WO_KNOWLEDGE(at)];
  db.automationRules = [...db.automationRules, ...structuredClone(WO_RULES)];
  db.woTemplates = structuredClone(WO_TEMPLATES);
  db.woTasks = []; db.woLabor = []; db.woEvidence = []; db.woHolds = []; db.woSubmissions = [];
  const SR: Record<string, string> = Object.fromEntries(db.serviceRequests.filter((s) => s.workOrderId).map((s) => [s.workOrderId!, s.id]));
  const iso = (t: number) => new Date(t).toISOString();
  let ev = 0, lb = 0, hd = 0, sb = 0;
  const addEv = (w: WorkOrder, taskId: string, label: string, t: number, kind: WOEvidence['kind'] = 'Note') =>
    db.woEvidence.push({ id: `EVD-${String(++ev).padStart(4, '0')}`, workOrderId: w.id, taskId, kind, label, text: kind === 'Photo (synthetic demo)' ? undefined : `${label} (synthetic demo record)`, authorId: 'U-TEC', at: iso(t), synthetic: true });

  for (const w of db.workOrders) {
    w.source ??= w.faultId ? 'Incident' : w.pmInstanceId ? 'PM occurrence' : SR[w.id] ? 'Service request' : w.type === 'Inspection' ? 'Inspection' : 'Manual request';
    if (SR[w.id]) w.serviceRequestId = SR[w.id];
    w.originalReport ??= w.title;
    w.scope ??= w.description;
    if (w.assignedTechnicianId && !w.assignmentHistory) w.assignmentHistory = [{ at: w.history.find((h) => h.to === 'Assigned')?.at ?? w.createdAt, technicianId: w.assignedTechnicianId, by: 'U-SUP-A' }];
    // Drafts that were not generated by automation still need a template at triage.
    const bind = w.status !== 'Draft' || w.origin === 'Automation';
    if (!bind) continue;
    w.templateId ??= bindTemplate(w);
    const tasks = tasksFromTemplate(db, w.id, w.templateId);
    const doneAt = w.technicianCompletedAt ? ms(w.technicianCompletedAt) : at - 20 * MIN;
    const k = ['Awaiting Review', 'Closed', 'Completed by Technician'].includes(w.status) ? tasks.length
      : w.status === 'In Progress' ? Math.min(tasks.length - 1, Math.max(1, Math.floor((w.loggedHours / Math.max(w.estimatedHours, 0.5)) * tasks.length)))
      : w.status === 'On Hold' ? 1 : 0;
    tasks.forEach((t, i) => {
      if (i < k) {
        t.status = 'Done'; t.completedBy = 'U-TEC'; t.completedAt = iso(doneAt - (k - i) * 15 * MIN);
        // WO-024 fixture: incomplete submission, last evidence missing (QR-801 evidence gap).
        if (t.evidenceRequired && !(w.id === 'WO-024' && i === k - 2)) addEv(w, t.id, t.label, ms(t.completedAt), i % 2 ? 'Photo (synthetic demo)' : 'Note');
      }
    });
    db.woTasks.push(...tasks);
    if (w.status === 'On Hold') {
      const h = [...w.history].reverse().find((x) => x.to === 'On Hold');
      db.woHolds.push({ id: `HLD-${String(++hd).padStart(3, '0')}`, workOrderId: w.id, reason: w.holdReason ?? 'Other', note: w.holdNote ?? 'Hold recorded', ownerUserId: w.holdReason === 'Parts Unavailable' ? 'U-STK' : 'U-SUP-B', openedAt: h?.at ?? w.createdAt, nextReviewAt: iso(at + 24 * 3600000) });
    }
  }
  // Labor: one interval per job with logged hours, placed backwards per technician so no interval overlaps (AC17).
  const cursor = new Map<string, number>();
  const anchor = (w: WorkOrder) => w.technicianCompletedAt ? ms(w.technicianCompletedAt) : w.status === 'On Hold' ? ms([...w.history].reverse().find((x) => x.to === 'On Hold')!.at) : at - 5 * MIN;
  for (const w of db.workOrders.filter((x) => x.loggedHours > 0 && x.assignedTechnicianId).sort((a, b) => anchor(b) - anchor(a))) {
    const tech = w.assignedTechnicianId!;
    const end = Math.min(anchor(w), cursor.get(tech) ?? Infinity);
    const minutes = Math.round(w.loggedHours * 60);
    const start = end - minutes * MIN;
    cursor.set(tech, start - 10 * MIN);
    const l: WOLabor = { id: `LAB-${String(++lb).padStart(4, '0')}`, workOrderId: w.id, technicianId: tech, start: iso(start), end: iso(end), minutes, category: w.type === 'Inspection' ? 'Diagnosis' : 'Repair', source: 'Seed', status: 'Valid', createdBy: 'U-TEC', createdAt: iso(end) };
    db.woLabor.push(l);
  }
  // Submissions: awaiting review and closed history. WO-025 shows a rejected v1 and a pending v2.
  for (const w of db.workOrders.filter((x) => ['Awaiting Review', 'Closed'].includes(x.status))) {
    const tasks = db.woTasks.filter((t) => t.workOrderId === w.id);
    const base = { workOrderId: w.id, submittedBy: 'U-TEC', tasksDone: tasks.filter((t) => t.status === 'Done').length, tasksRequired: tasks.filter((t) => t.required).length, evidenceIds: db.woEvidence.filter((e) => e.workOrderId === w.id).map((e) => e.id), laborMinutes: Math.round(w.loggedHours * 60) };
    const t = w.technicianCompletedAt ?? w.createdAt;
    if (w.id === 'WO-025') db.woSubmissions.push({ id: `SUB-${String(++sb).padStart(3, '0')}`, ...base, version: 1, submittedAt: iso(ms(t) - 4 * 3600000), outcome: 'Correction requested', decidedBy: 'U-QA', decidedAt: iso(ms(t) - 3 * 3600000), reason: 'Side guard fastener torque record not attached (demo fixture).', reopenedTaskIds: [`${w.id}-T3`] });
    db.woSubmissions.push({ id: `SUB-${String(++sb).padStart(3, '0')}`, ...base, version: w.id === 'WO-025' ? 2 : 1, submittedAt: t, outcome: w.status === 'Closed' ? 'Verified (demo fixture)' : 'Pending',
      ...(w.status === 'Closed' ? { decidedBy: 'U-QA', decidedAt: w.closedAt, verificationRef: `QV-H${String(sb).padStart(3, '0')}` } : {}) });
    if (w.status === 'Closed') w.closure ??= { at: w.closedAt!, by: 'U-SUP-A', reviewRef: `QV-H${String(sb).padStart(3, '0')}`, note: 'Seed history (closed before M05; verified demo fixture)' };
  }
  db.counters.EVD = ev; db.counters.LAB = lb; db.counters.HLD = hd; db.counters.SUB = sb; db.counters.QV = 0;
}
