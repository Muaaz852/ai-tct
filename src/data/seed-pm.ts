/**
 * M04 seed extension. Builds policies, enrollments and occurrence bindings on
 * top of the M01 PM instances (4 due today, 2 overdue, 5 upcoming stay as they
 * are). Every interval below is a SYNTHETIC DEMONSTRATION FIXTURE, not an OEM
 * or TCT service recommendation.
 */
import { HOUR, ms, rel } from '../domain/clock';
import { approvedFor, localDay } from '../domain/pm';
import { isPassive } from '../domain/equipment';
import type { DB, KnowledgeDoc, PMEnrollment, PMException, PMPolicyDef, PMRun } from '../domain/types';
import { detectPmExceptions } from '../domain/pm';

const ALL_INTERNAL: KnowledgeDoc['audience'] = ['ops_manager', 'maint_manager', 'supervisor', 'planner', 'technician', 'storekeeper', 'quality', 'admin'];
function doc(id: string, revision: string, status: KnowledgeDoc['status'], title: string, days: number, chunks: [string, string][], o: Partial<KnowledgeDoc> = {}): KnowledgeDoc {
  return {
    id, title, category: 'Maintenance policy', docType: 'Policy', revision, status, effectiveFrom: rel(days * 24), appliesTo: ['ALL'], audience: ALL_INTERNAL,
    source: 'Synthetic approved-for-demo record (not TCT or OEM material)', synthetic: true, language: 'en', indexStatus: status === 'Approved (demo)' ? 'Indexed' : 'Removed from index',
    owner: 'Maintenance engineering (demo)', fileRef: `demo://documents/${id}/${revision}.pdf`,
    chunks: chunks.map(([heading, text], i) => ({ id: `${id}@${revision}#${i + 1}`, heading, text })), ...o,
  };
}
export const M04_KNOWLEDGE: KnowledgeDoc[] = [
  doc('KB-PMX-101', '2', 'Approved (demo)', 'Demo PM schedule reference: GPU-90 (synthetic)', -60, [
    ['Section 3 Calendar service (demo fixture)', 'Demo fixture: the calendar service for this model recurs every 14 days from the approved schedule anchor (fixed cadence). This value is an illustrative test fixture and not a manufacturer recommendation.'],
    ['Section 4 Checklist reference', 'The service uses checklist template CL-GPU-A rev 2 (reference only). Estimated planner duration 6 hours. Required skill: GPU. No procedure steps are reproduced here.'],
    ['Section 5 Operating hours', 'This revision of the reference sets no operating-hour interval. Hour-based triggers are not defined for this model.'],
  ], { appliesTo: ['GPU'], modelIds: ['MDL-GPU-90'] }),
  doc('KB-PMX-101', '1', 'Obsolete', 'Demo PM schedule reference: GPU-90 (synthetic)', -300, [
    ['Section 3 Calendar service (demo fixture)', 'Earlier revision: calendar service every 21 days. Superseded by revision 2.'],
  ], { appliesTo: ['GPU'], modelIds: ['MDL-GPU-90'], supersededBy: 'KB-PMX-101@2' }),
  doc('KB-PMX-102', '1', 'Approved (demo)', 'Demo PM schedule reference: BL-8 belt loader (synthetic)', -90, [
    ['Section 3 Hour service (demo fixture)', 'Demo fixture: hour-based service every 50 engine hours, scheduled from the actual completion of the previous service (completion-based cadence). Illustrative only.'],
  ], { appliesTo: ['BLT'], modelIds: ['MDL-BLT-8'] }),
  doc('KB-PMX-103', '1', 'Approved (demo)', 'Demo PM schedule reference: BT-25E tractor (synthetic)', -90, [
    ['Section 3 Combined service (demo fixture)', 'Demo fixture: service falls due at the earlier of 21 days or 25 engine hours (fixed cadence). One service obligation results when either condition is met. Illustrative only.'],
  ], { appliesTo: ['BTT'], modelIds: ['MDL-BTT-25E'] }),
  doc('KB-PMX-190', '1', 'Approved (demo)', 'Restricted PM extension reference (synthetic)', -30, [
    ['Restricted', 'Restricted quality-office record for policy PM-DEMO-RESTR-G. Not visible to planners or technicians.'],
  ], { appliesTo: ['ACU'], audience: ['maint_manager', 'quality'] }),
  doc('KB-PM-005', '1', 'Approved (demo)', 'PM planning, evaluation and escalation procedure (demo)', -80, [
    ['Evaluation', 'The daily evaluation updates calendar due states at the local site date and generates at most one draft job per service occurrence. Accepted meter readings are evaluated once; suspect or stale readings raise a data exception and never an estimated due date.'],
    ['Planning slots', 'A planned slot is a proposed resource booking. It never changes the approved due target. A slot after the due target is flagged and the occurrence stays overdue until a verified completion.'],
    ['Escalation', 'An overdue occurrence notifies the site supervisor once. After three days overdue the maintenance manager is notified once. Notifications are in-app only in this prototype.'],
    ['Authority', 'Policies, intervals and deferrals are changed only through the approved policy process. AI and automation never extend an interval or approve a policy.'],
  ]),
  doc('KB-PM-TPL-201', '1', 'Approved (demo)', 'PM checklist template references (demo)', -70, [
    ['Template list', 'CL-GPU-A rev 2, CL-BLT-A rev 1, CL-BTT-A rev 1, CL-GEN-D rev 1 (calendar-only inspection). Templates are references; execution is in M07.'],
  ]),
];

const base = (o: Partial<PMPolicyDef> & Pick<PMPolicyDef, 'code' | 'revision' | 'name' | 'state' | 'typeIds' | 'combination' | 'cadence' | 'sourceDoc' | 'sourceRevision' | 'sourceSection' | 'checklistRef' | 'estimatedHours'>): PMPolicyDef => ({
  id: `${o.code}@r${o.revision}`, fixture: true, monthEnd: 'clamp', marginDays: 15, marginMeter: 20, skills: [], effectiveFrom: rel(-120 * 24), authorId: 'U-MM', version: 1, history: [], ...o,
});
function policies(db: DB): PMPolicyDef[] {
  const passiveModels = db.assetModels.filter((m) => m.powerType === 'Non-powered').map((m) => m.id);
  return [
    base({ code: 'PM-DEMO-DATE-A', revision: 1, name: 'Calendar service A (superseded fixture)', state: 'Superseded', typeIds: ['GPU', 'ACU', 'PST', 'PBT'], date: { every: 21, unit: 'days' }, combination: 'date', cadence: 'fixed',
      sourceDoc: 'KB-PMX-101', sourceRevision: '1', sourceSection: 'Section 3', checklistRef: 'CL-GPU-A rev 1', estimatedHours: 6, skills: ['GPU'], effectiveFrom: rel(-300 * 24), effectiveTo: rel(-60 * 24), approverId: 'U-MM', legacyPolicyId: 'PM-GPU-A' }),
    base({ code: 'PM-DEMO-DATE-A', revision: 2, name: 'Calendar service A (14-day demo fixture)', state: 'Approved', typeIds: ['GPU', 'ACU', 'PST', 'PBT'], date: { every: 14, unit: 'days' }, combination: 'date', cadence: 'fixed',
      sourceDoc: 'KB-PMX-101', sourceRevision: '2', sourceSection: 'Section 3', checklistRef: 'CL-GPU-A rev 2', estimatedHours: 6, skills: ['GPU'], effectiveFrom: rel(-60 * 24), approverId: 'U-MM', supersedes: 'PM-DEMO-DATE-A@r1', legacyPolicyId: 'PM-GPU-A' }),
    base({ code: 'PM-DEMO-METER-B', revision: 1, name: 'Hour service B (50-hour demo fixture)', state: 'Approved', typeIds: ['BLT', 'PBT'], meter: { type: 'engine_hours', unit: 'h', every: 50 }, combination: 'meter', cadence: 'completion',
      sourceDoc: 'KB-PMX-102', sourceRevision: '1', sourceSection: 'Section 3', checklistRef: 'CL-BLT-A rev 1', estimatedHours: 4, skills: ['BLT'], approverId: 'U-MM', legacyPolicyId: 'PM-BLT-A', effectiveFrom: rel(-90 * 24) }),
    base({ code: 'PM-DEMO-COMB-C', revision: 1, name: 'Combined service C (earliest of 21 days or 25 h, demo fixture)', state: 'Approved', typeIds: ['BTT', 'GPU'], date: { every: 21, unit: 'days' }, meter: { type: 'engine_hours', unit: 'h', every: 25 }, combination: 'earliest', cadence: 'fixed',
      sourceDoc: 'KB-PMX-103', sourceRevision: '1', sourceSection: 'Section 3', checklistRef: 'CL-BTT-A rev 1', estimatedHours: 5, skills: ['BTT'], approverId: 'U-MM', legacyPolicyId: 'PM-BTT-B', effectiveFrom: rel(-90 * 24), marginMeter: 5 }),
    base({ code: 'PM-DEMO-PASSIVE-D', revision: 1, name: 'Calendar-only inspection D (6-week demo fixture)', state: 'Approved', typeIds: ['PST', 'PBT', 'DLY', 'BLT', 'GPU', 'BTT', 'ACU'], modelIds: passiveModels, date: { every: 6, unit: 'weeks' }, combination: 'date', cadence: 'completion',
      sourceDoc: 'KB-PM-TPL-201', sourceRevision: '1', sourceSection: 'Template list', checklistRef: 'CL-GEN-D rev 1', estimatedHours: 2, skills: [], approverId: 'U-MM', legacyPolicyId: 'PM-PST-B', effectiveFrom: rel(-90 * 24) }),
    base({ code: 'PM-DEMO-DRAFT-E', revision: 1, name: 'Draft: tractor 10-day check (not approved)', state: 'Draft', typeIds: ['BTT'], date: { every: 10, unit: 'days' }, combination: 'date', cadence: 'fixed',
      sourceDoc: 'KB-PMX-103', sourceRevision: '1', sourceSection: 'Section 3', checklistRef: 'CL-BTT-A rev 1', estimatedHours: 2, authorId: 'U-PLN', effectiveFrom: rel(0), history: [{ at: rel(-6), by: 'U-PLN', text: 'Draft saved' }] }),
    base({ code: 'PM-DEMO-REJ-F', revision: 1, name: 'Rejected: 3-day hydraulic check (no approved source)', state: 'Rejected', typeIds: ['BLT'], date: { every: 3, unit: 'days' }, combination: 'date', cadence: 'fixed',
      sourceDoc: 'KB-PMX-102', sourceRevision: '1', sourceSection: 'Section 9', checklistRef: 'CL-BLT-A rev 1', estimatedHours: 1, authorId: 'U-PLN', approverId: 'U-MM', reviewNote: 'Rejected: the cited source has no 3-day interval. Invented intervals are not accepted.', effectiveFrom: rel(0),
      history: [{ at: rel(-10 * 24), by: 'U-PLN', text: 'Submitted for approval' }, { at: rel(-9 * 24), by: 'U-MM', text: 'Rejected: interval not supported by the cited source' }] }),
    base({ code: 'PM-DEMO-RESTR-G', revision: 1, name: 'Calendar service G (restricted source)', state: 'Approved', typeIds: ['ACU'], date: { every: 30, unit: 'days' }, combination: 'date', cadence: 'fixed',
      sourceDoc: 'KB-PMX-190', sourceRevision: '1', sourceSection: 'Restricted', checklistRef: 'CL-GEN-D rev 1', estimatedHours: 3, approverId: 'U-MM', effectiveFrom: rel(-30 * 24) }),
    base({ code: 'PM-DEMO-DATE-H', revision: 1, name: 'Pending: 28-day calendar service H', state: 'Pending approval', typeIds: ['ACU'], date: { every: 28, unit: 'days' }, combination: 'date', cadence: 'fixed',
      sourceDoc: 'KB-PM-TPL-201', sourceRevision: '1', sourceSection: 'Template list', checklistRef: 'CL-GEN-D rev 1', estimatedHours: 3, authorId: 'U-PLN', effectiveFrom: rel(0),
      history: [{ at: rel(-48), by: 'U-PLN', text: 'Draft saved' }, { at: rel(-24), by: 'U-PLN', text: 'Submitted for approval' }] }),
  ];
}

const CODE_BY_TYPE: Record<string, string> = { GPU: 'PM-DEMO-DATE-A', BTT: 'PM-DEMO-COMB-C', BLT: 'PM-DEMO-METER-B', PBT: 'PM-DEMO-METER-B', ACU: 'PM-DEMO-DATE-A', PST: 'PM-DEMO-DATE-A' };
const OVERRIDE: Record<string, string> = { 'GPU-022': 'PM-DEMO-COMB-C', 'GPU-021': 'PM-DEMO-COMB-C', 'BLT-203': 'PM-DEMO-METER-B' };

export const PM_RULES = [
  { id: 'AR-23', name: 'PM daily due evaluation', module: 'M04' as const, trigger: 'Daily 5:00 AM AST or Run demo evaluation', conditions: 'Active approved enrollment; confirmed date trigger', action: 'Update due state; generate one draft job per occurrence where AR-04 allows; notify once per stage', approver: 'Planner or supervisor confirms the draft', enabled: true, idempotency: 'pm-job:{occurrenceId}:Preventive', retry: '3 attempts' },
  { id: 'AR-24', name: 'PM accepted meter reading', module: 'M04' as const, trigger: 'Accepted meter observation (simulated telemetry or manual)', conditions: 'Valid unit, cumulative baseline, mapped asset', action: 'Evaluate threshold once, keep first-qualifying evidence, generate one draft where enabled', approver: 'None (validated ingestion)', enabled: true, idempotency: 'pm-meter:{sourceRef}', retry: 'Safe retry with source ref' },
  { id: 'AR-25', name: 'PM overdue escalation', module: 'M04' as const, trigger: 'Evaluation after the demo clock advances', conditions: 'Incomplete occurrence overdue; stage not yet notified', action: 'One in-app notification per occurrence and stage (overdue, overdue 3+ days)', approver: 'None (internal notification)', enabled: true, idempotency: 'pm:{occurrenceId}:{stage}', retry: 'n/a' },
  { id: 'AR-26', name: 'PM verified completion', module: 'M04' as const, trigger: 'Verified completion event (demo fixture until M05 and M08)', conditions: 'Verification reference, actual date; occurrence open', action: 'Complete occurrence, record on-time or late, derive one next occurrence', approver: 'Verification by quality (simulated)', enabled: true, idempotency: 'pm-done:{occurrenceId}:{event}', retry: 'Safe replay' },
  { id: 'AR-27', name: 'PM data exception detection', module: 'M04' as const, trigger: 'Evaluation run', conditions: 'Missing baseline, suspect or stale meter, overlapping enrollment', action: 'Raise one PM exception per key; valid independent date triggers stay in force', approver: 'Maintenance manager resolves', enabled: true, idempotency: 'pmx:{kind}:{id}', retry: 'n/a' },
];

export function extendWithM04(db: DB): void {
  db.knowledge = [...db.knowledge, ...structuredClone(M04_KNOWLEDGE)];
  db.automationRules = [...db.automationRules, ...structuredClone(PM_RULES)];
  db.pmDefs = policies(db);
  db.pmEnrollments = []; db.pmProposals = []; db.pmCompletions = []; db.pmExceptions = []; db.pmRuns = [];
  let en = 0, pc = 0;
  const assetMap = new Map(db.assets.map((a) => [a.id, a]));
  const enrollOf = new Map<string, PMEnrollment>();

  for (const s of db.pmSchedules.filter((x) => x.active)) {
    const a = assetMap.get(s.assetId)!;
    const code = isPassive(db, a) ? 'PM-DEMO-PASSIVE-D' : OVERRIDE[a.id] ?? CODE_BY_TYPE[a.typeId];
    const p = approvedFor(db, code);
    if (!p) continue;
    const open = db.pmInstances.find((i) => i.assetId === a.id && i.status === 'Scheduled');
    const done = db.pmInstances.find((i) => i.assetId === a.id && i.status === 'Completed');
    const missing = a.id === 'BLT-203';
    const e: PMEnrollment = {
      id: `EN-${String(++en).padStart(4, '0')}`, assetId: a.id, policyId: p.id, state: missing ? 'Needs review' : 'Active',
      baselineDate: done?.completedAt ?? (open ? new Date(ms(open.dueAt) - (p.date ? 14 : 30) * 24 * HOUR).toISOString() : rel(-30 * 24)),
      baselineMeter: p.meter && !missing && a.meterHours != null ? Math.round(a.meterHours) : undefined,
      baselineSource: done ? `Seeded completed service ${done.id}` : 'Demo baseline (synthetic)', lastServiceAt: done?.completedAt, nextSequence: 2, effectiveFrom: rel(-60 * 24), approvedBy: 'U-MM', version: 1,
      note: missing ? 'Enrolled without an accepted baseline meter reading (review fixture).' : undefined,
    };
    db.pmEnrollments.push(e);
    enrollOf.set(a.id, e);
  }
  // Pending duplicate proposal (overlap fixture): planner proposes a second enrollment on BTT-107
  const dupBase = enrollOf.get('BTT-107');
  if (dupBase) db.pmEnrollments.push({ id: `EN-${String(++en).padStart(4, '0')}`, assetId: 'BTT-107', policyId: dupBase.policyId, state: 'Pending approval', baselineDate: rel(-3 * 24), baselineSource: 'Proposed by planner', nextSequence: 1, effectiveFrom: rel(0), proposedBy: 'U-PLN', version: 1 });

  for (const inst of db.pmInstances) {
    const e = enrollOf.get(inst.assetId);
    if (!e) continue;
    const p = db.pmDefs.find((x) => x.id === e.policyId)!;
    const a = assetMap.get(inst.assetId)!;
    inst.enrollmentId = e.id; inst.boundPolicyId = p.id; inst.version = 1;
    if (inst.status === 'Completed') {
      inst.sequence = 1; inst.dueBasis = p.meter && !p.date ? 'meter' : 'date';
      const due = ms(inst.dueAt), at = ms(inst.completedAt!);
      const late = localDay(inst.completedAt!) > localDay(inst.dueAt);
      db.pmCompletions.push({ id: `PCM-${String(++pc).padStart(4, '0')}`, occurrenceId: inst.id, key: `seed:${inst.id}`, enrollmentId: e.id, jobId: inst.workOrderId, actualAt: inst.completedAt!, policyId: p.id, dueAt: inst.dueAt,
        onTime: !late, lateDays: late ? Math.max(1, Math.round((at - due) / (24 * HOUR))) : 0, nextOccurrenceId: db.pmInstances.find((x) => x.assetId === inst.assetId && x.status === 'Scheduled')?.id,
        nextNote: 'Seeded history: next occurrence exists in the schedule.', verification: inst.workOrderId ? `Closed job ${inst.workOrderId} (seeded approval)` : `Service record ${inst.serviceRecordId} (seeded approval)`, source: 'Seeded history', recordedBy: 'SYSTEM', recordedAt: inst.completedAt! });
      continue;
    }
    inst.sequence = 2;
    const tag = inst.id.split('-').pop()!;
    const hours = a.meterHours;
    inst.meterUnit = p.meter?.unit;
    if (!p.meter) { inst.dueBasis = 'date'; inst.dateTargetAt = inst.dueAt; }
    else if (!p.date) {
      if (hours == null || e.baselineMeter == null) { inst.dueBasis = 'estimate'; inst.needsData = 'Baseline meter missing. The due target is unknown and is not treated as zero.'; }
      else if (tag === 'T' || tag === 'O') { inst.dueBasis = 'meter'; inst.targetMeter = Math.round(hours) - (tag === 'O' ? 3 : 1); inst.qualifiedAt = inst.dueAt; }
      else { inst.dueBasis = 'estimate'; inst.targetMeter = Math.round(hours + (tag === 'U' ? 12 : p.meter.every * 0.75)); }
    } else {
      inst.dueBasis = 'date'; inst.dateTargetAt = inst.dueAt;
      if (hours != null) inst.targetMeter = Math.round(hours + (tag === 'U' ? 1 : tag === 'F' ? 20 : 6));
    }
    if (a.id === 'GPU-021') inst.needsData = 'A held meter reading (rollback) makes the meter trigger unreliable. The calendar trigger remains in force.';
    if (inst.workOrderId) { const w = db.workOrders.find((x) => x.id === inst.workOrderId); if (w && !w.pmInstanceId) w.pmInstanceId = inst.id; }
  }
  // Extra occurrence for baselines without a target date: keep the unknown-target occurrence out of due counts (handled by pmState).
  // Meter-only occurrence on BLT-203 keeps its legacy far date as non-authoritative estimate.

  // Seeded exceptions (state stored; detection is deterministic and idempotent by key)
  let px = 0;
  const mk = (x: ReturnType<typeof detectPmExceptions>[number]): PMException => ({ id: `PXE-${String(++px).padStart(4, '0')}`, ...x, detectedAt: rel(-2), status: 'Open', ownerUserId: 'U-MM' });
  db.pmExceptions = detectPmExceptions(db).map(mk);
  db.pmRuns = [
    { id: 'PRN-0001', at: rel(-3), ruleId: 'AR-23', ruleRevision: 'r1', key: 'pm-eval:2026-12-15', outcome: 'Evaluated', detail: 'Daily evaluation of 41 enrollments: no new due crossings. Demo scheduler simulation.', retries: 0 } as PMRun,
    { id: 'PRN-0002', at: rel(-2), ruleId: 'AR-27', ruleRevision: 'r1', key: 'pm-exceptions:2026-12-15', outcome: 'Evaluated', detail: `${db.pmExceptions.length} data exception(s) raised or confirmed.`, retries: 0 } as PMRun,
  ];
  db.counters = { ...db.counters, EN: en, PSP: 0, PCM: pc, PXE: px, PRN: 2 };
}
