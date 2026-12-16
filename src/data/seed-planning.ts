/**
 * M06 seed extension: synthetic rosters, qualifications, workshop bays, job
 * requirements and the published baseline plan for today's existing assignments.
 * No new technicians or work orders: the M01 roster (12 staff, 7 booked, 3 available,
 * 2 off shift) and M05 job counts are unchanged. All qualification labels are
 * fictional demo records, not real certifications or airport access rules.
 */
import { DAY, HOUR, MIN, ms } from '../domain/clock';
import { nextNet, slotEnd } from '../domain/planning';
import type { AutomationRule, DB, KnowledgeDoc, PlanResource, PlanSlot, Qualification } from '../domain/types';

const AUD: KnowledgeDoc['audience'] = ['ops_manager', 'maint_manager', 'supervisor', 'planner', 'technician', 'admin'];
const kdoc = (id: string, title: string, revision: string, status: KnowledgeDoc['status'], chunks: [string, string][], at: number, audience = AUD, supersededBy?: string): KnowledgeDoc => ({
  id, title, category: 'Operational policy', docType: 'Company procedure', revision, status, effectiveFrom: new Date(at - 60 * DAY).toISOString(), supersededBy,
  appliesTo: ['ALL'], audience, indexStatus: 'Indexed', owner: 'Maintenance Manager (demo)', source: 'Synthetic approved-for-demo record (not TCT policy)', synthetic: true,
  chunks: chunks.map(([heading, text], i) => ({ id: `${id}@${revision}#${i + 1}`, heading, text })),
});

export const PLAN_KNOWLEDGE = (at: number): KnowledgeDoc[] => [
  kdoc('KB-PLN-009', 'Technician allocation and scheduling policy', '2', 'Approved (demo)', [
    ['Hard constraints', 'A technician may be planned only when on the confirmed roster for the whole slot, at the job site, holding a verified and unexpired qualification for the equipment category, with valid safety certifications and no overlapping booking or approved absence. Hard constraints cannot be overridden by the assistant or by preference scores.'],
    ['Priority order', 'Plan P1 work first, then overdue work, then earliest due target, then oldest record. Ties break on the record identifier so the result is reproducible.'],
    ['Due targets', 'Planning never changes a PM or SLA due target. A slot that ends after the target is allowed only with a visible warning and supervisor review.'],
    ['Active work', 'Jobs that are in progress are frozen. Urgent replanning may only move work that has not started, and every affected commitment must be shown before approval.'],
    ['Publishing', 'A planner proposes; a supervisor for the site or the maintenance manager approves. Publishing updates the shared work-order assignment once and notifies the technician in-app.'],
  ], at),
  kdoc('KB-PLN-009', 'Technician allocation and scheduling policy', '1', 'Obsolete', [
    ['Overtime', 'Supervisors may extend a shift by up to two hours to finish planned work. (Superseded: implicit overtime is no longer permitted.)'],
  ], at, AUD, 'KB-PLN-009@2'),
  kdoc('KB-PLN-010', 'Qualification and access verification procedure', '1', 'Approved (demo)', [
    ['Verification', 'Only qualification records marked Verified count for planning. Unverified or missing records exclude the technician until Quality verifies them; the planner cannot grant eligibility.'],
    ['Expiry', 'A qualification that expires before the end of a proposed slot excludes the technician for that slot.'],
    ['Unknown access', 'Where stand or airside access windows are not confirmed, the job is marked review required and is not dispatch-ready.'],
  ], at),
  kdoc('KB-PLN-011', 'Labour relations and overtime agreements (restricted)', '1', 'Approved (demo)', [
    ['Restricted', 'Restricted HR content. Not available to planning roles in this demo.'],
  ], at, ['maint_manager', 'admin']),
];

export const PLAN_RULES: AutomationRule[] = [
  { id: 'AR-35', name: 'New urgent job enters planning', module: 'M06', trigger: 'Work order triaged with P1/P2', conditions: 'Assignable state, in scope', action: 'Evaluate candidates; notify planner or escalate no capacity', approver: 'Planner proposes, supervisor approves', enabled: true, idempotency: 'plan-demand:{woId}', retry: '3 attempts' },
  { id: 'AR-36', name: 'Absence affects published slots', module: 'M06', trigger: 'Roster exception approved', conditions: 'Future published slots overlap', action: 'Flag conflict, notify planner; no automatic reassignment', approver: 'Supervisor', enabled: true, idempotency: 'absence:{exceptionId}', retry: '3 attempts' },
  { id: 'AR-37', name: 'Qualification expiry before slot', module: 'M06', trigger: 'Planning evaluation / scenario clock', conditions: 'Verified qualification expires before slot end', action: 'Hard conflict and planner notification; no automatic grant', approver: 'Quality verifies', enabled: true, idempotency: 'qual:{slotId}:{techId}', retry: '3 attempts' },
  { id: 'AR-38', name: 'Plan published', module: 'M06', trigger: 'Supervisor approves plan', conditions: 'Plan revalidated on current versions', action: 'Persist slots and M05 assignment once; in-app notification per technician', approver: 'Supervisor or maintenance manager', enabled: true, idempotency: 'plan-publish:{planId}', retry: 'No retry; returns existing receipt' },
  { id: 'AR-39', name: 'Upcoming slot reminder', module: 'M06', trigger: '60 minutes before slot (scenario clock)', conditions: 'Published slot, technician has not acknowledged', action: 'In-app reminder; external SMS is a simulated preview only', approver: 'None', enabled: true, idempotency: 'slot-remind:{slotId}', retry: '1 attempt' },
  { id: 'AR-40', name: 'Schedule conflict detected', module: 'M06', trigger: 'Planning evaluation', conditions: 'Overlap, roster, bay or staffing conflict', action: 'Surface in conflict queue with alternatives; stays visible until resolved', approver: 'Planner', enabled: true, idempotency: 'conflict:{key}', retry: '—' },
];

const iso = (t: number) => new Date(t).toISOString();

export function extendWithM06(db: DB): void {
  if (db.rosters?.length) return;
  const at = db.clockMs;
  const day = at - 5 * HOUR; // 16 Dec 00:00Z; demo clock is 05:00Z (08:00 Riyadh)
  db.knowledge = [...db.knowledge, ...PLAN_KNOWLEDGE(at)];
  db.automationRules = [...db.automationRules, ...structuredClone(PLAN_RULES)];
  db.rosters = []; db.quals = []; db.planSlots = []; db.plans = []; db.rosterExceptions = []; db.scheduleAcks = []; db.jobReqs = [];

  // Rosters: on-shift staff work 8.5 h with a 30 min break (480 net, matches M01 capacity).
  // T-02 is the AC15 fixture: 8 h with a 30 min break = 450 net. T-05 and T-12 work overnight.
  const add = (techId: string, start: number, hours: number, breakAt: number | null, source: string) => {
    for (const d of [0, DAY]) {
      const t = db.technicians.find((x) => x.id === techId)!;
      db.rosters.push({ id: `RS-${String(db.rosters.length + 1).padStart(3, '0')}`, technicianId: techId, siteId: t.siteId, start: iso(start + d), end: iso(start + d + hours * HOUR),
        breaks: breakAt == null ? [] : [{ start: iso(breakAt + d), end: iso(breakAt + d + 30 * MIN) }], state: 'Working', source, version: 1 });
    }
  };
  for (const t of db.technicians) {
    if (t.id === 'T-02') add(t.id, day + 4 * HOUR, 8, day + 10 * HOUR, 'Day shift B (demo roster)');
    else if (t.id === 'T-05') add(t.id, day + 14 * HOUR, 8.5, day + 18 * HOUR, 'Evening shift (demo roster)');
    else if (t.id === 'T-12') add(t.id, day + 16 * HOUR, 8.5, day + 20 * HOUR, 'Night shift (demo roster)');
    else add(t.id, day + 3 * HOUR, 8.5, day + 7 * HOUR, 'Day shift A (demo roster)');
    const r = db.rosters.find((x) => x.technicianId === t.id)!;
    if (t.shift === 'On shift') { t.shiftStart = r.start; t.shiftEnd = r.end; t.shiftHoursToday = (ms(r.end) - ms(r.start)) / HOUR - 0.5; }
  }

  // Qualifications from each technician's skills, with planning fixtures.
  let q = 0;
  for (const t of db.technicians) for (const cap of t.skills) {
    const qual: Qualification = { id: `QL-${String(++q).padStart(3, '0')}`, technicianId: t.id, capability: cap, label: `${cap} maintenance authorisation (demo label)`, status: 'Verified', effectiveFrom: iso(at - 400 * DAY), expiresAt: iso(at + (150 + q * 7) * DAY), source: 'Synthetic training record' };
    if (t.id === 'T-01' && cap === 'GPU') qual.expiresAt = iso(at + 5 * HOUR); // expires 1:00 PM today: excluded for later GPU slots
    if (t.id === 'T-08' && cap === 'GPU') { qual.status = 'Unverified'; qual.expiresAt = undefined; qual.source = 'Self-declared; awaiting Quality verification'; }
    db.quals.push(qual);
  }

  db.planResources = [
    { id: 'BAY-A01', siteId: 'S-A', name: 'Workshop A Bay-01', type: 'Workshop bay', capacity: 1, compatibleTypes: ['GPU', 'BTT', 'BLT', 'PST', 'PBT', 'ACU', 'DLY'], holds: [{ start: iso(at), end: iso(at + 4 * HOUR), reason: 'Engine removal on BTT-103 (non-job booking, demo)' }], source: 'Synthetic workshop calendar', version: 1 },
    { id: 'BAY-A02', siteId: 'S-A', name: 'Workshop A Bay-02', type: 'Workshop bay', capacity: 1, compatibleTypes: ['BTT', 'BLT', 'PBT', 'ACU', 'DLY'], holds: [], source: 'Synthetic workshop calendar', version: 1 },
    { id: 'BAY-B01', siteId: 'S-B', name: 'Workshop B Bay-01', type: 'Workshop bay', capacity: 1, compatibleTypes: ['GPU', 'BTT', 'BLT', 'PST', 'PBT', 'ACU', 'DLY'], holds: [], source: 'Synthetic workshop calendar', version: 1 },
  ] satisfies PlanResource[];

  db.jobReqs = [
    { workOrderId: 'WO-007', resourceType: 'Workshop bay', note: 'Lamp circuit tracing needs a workshop bay', source: 'Planner requirement (demo)' },
    { workOrderId: 'WO-008', headcount: 2, note: 'Canopy latch work needs two technicians (demo rule)', source: 'Planner requirement (demo)' },
    { workOrderId: 'WO-006', accessKnown: false, note: 'Remote stand access window not confirmed by operations', source: 'Planner requirement (demo)' },
  ];

  // Baseline published plan: one slot per assigned or in-progress job, laid out in order inside each roster.
  const plan = { id: 'PLN-0001', title: 'Day plan 16 Dec (baseline)', siteIds: db.sites.map((s) => s.id), horizonStart: iso(day), horizonEnd: iso(day + DAY), status: 'Published' as const, mode: 'Manual' as const,
    createdBy: 'U-PLN', createdAt: iso(at - 14 * HOUR), changes: [], skipped: [], decidedBy: 'U-MM', decidedAt: iso(at - 13 * HOUR), slotIds: [] as string[] };
  for (const t of db.technicians) {
    const jobs = db.workOrders.filter((w) => w.assignedTechnicianId === t.id && (w.status === 'Assigned' || w.status === 'In Progress')).sort((a, b) => ms(a.scheduledStart ?? a.createdAt) - ms(b.scheduledStart ?? b.createdAt));
    const r = db.rosters.find((x) => x.technicianId === t.id)!;
    let prev = ms(r.start);
    for (const w of jobs) {
      const mins = Math.round(Math.max(0.5, w.estimatedHours - (w.status === 'In Progress' ? w.loggedHours : 0)) * 60);
      const fit = (x: number) => { const s0 = nextNet(db, t.id, x) ?? x; return [s0, slotEnd(db, t.id, s0, mins)] as const; };
      let [start, end] = fit(Math.max(prev, ms(w.scheduledStart ?? r.start)));
      if (end == null || end > ms(r.end)) { [start, end] = fit(prev); end ??= start + mins * MIN; }
      if (w.id === 'WO-013') { start = at; end = at + 3 * HOUR; } // AC15 fixture: 180 confirmed minutes (includes travel and setup)
      const s: PlanSlot = { id: `SL-${String(db.planSlots.length + 1).padStart(4, '0')}`, workOrderId: w.id, technicianIds: [t.id], start: iso(start), end: iso(end), planId: plan.id, status: 'Published', createdAt: plan.decidedAt, createdBy: 'U-PLN', version: 1 };
      db.planSlots.push(s); plan.slotIds.push(s.id);
      if (w.status === 'Assigned') w.scheduledStart = s.start;
      prev = end;
    }
  }
  db.plans.push(plan);
  db.rosterExceptions.push({ id: 'RX-001', technicianId: 'T-09', start: iso(day + DAY + 6 * HOUR), end: iso(day + DAY + 9 * HOUR), kind: 'Training', reason: 'Refresher classroom session (demo)', status: 'Requested', requestedBy: 'U-SUP-B', requestedAt: iso(at - 3 * HOUR) });
  db.counters.SL = db.planSlots.length; db.counters.PLN = 1; db.counters.RX = 1;
}
