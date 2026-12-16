/**
 * Operational exception queue (M01 S02). Deterministic rules from the approved
 * demo priority matrix (KB-OPS-001 rev 1) over shared records. Agents explain,
 * group and propose actions; they never invent or silently re-prioritize items.
 * Exceptions resolve only when the underlying record condition clears;
 * acknowledgement changes queue status, never equipment readiness.
 */
import { DAY, HOUR, ageHours, fmtDuration, ms, nowMs, riyadhDayStart } from '../domain/clock';
import {
  awaitingReview, commitments, holdSince, openIncidents, ownerFor, partsBlocked, pmRows, repeatFaults, staleTelemetry, workload, type Scope,
} from '../domain/metrics';
import type { DB, ExceptionState, ExceptionStatus, ID, Priority, RecordRef, WOType } from '../domain/types';
import { isOpen } from '../domain/workflow';

export type Severity = 'Critical' | 'High' | 'Medium' | 'Low';
export const SEVERITY_ORDER: Severity[] = ['Critical', 'High', 'Medium', 'Low'];
export type ExceptionCategory =
  | 'Breakdown' | 'Repeat fault' | 'Overdue PM' | 'PM due today' | 'Parts blocker' | 'Commitment risk' | 'Review pending' | 'Workload conflict' | 'Stale fleet data';
export const CATEGORIES: ExceptionCategory[] = ['Breakdown', 'Repeat fault', 'Overdue PM', 'PM due today', 'Parts blocker', 'Commitment risk', 'Review pending', 'Workload conflict', 'Stale fleet data'];

export interface DraftSpec {
  woType: WOType;
  assetId: ID;
  faultId?: ID;
  pmInstanceId?: ID;
  priority: Priority;
  title: string;
  description: string;
}

export interface ExceptionItem {
  key: string;
  category: ExceptionCategory;
  priority: Severity;
  score: number;
  title: string;
  detail: string;
  rule: string; // why this priority, from the matrix
  assetId?: ID;
  siteId?: ID;
  customerId?: ID;
  since: number;
  dueAt?: number;
  impact: string;
  ownerUserId: ID;
  ownerIsDefault: boolean;
  status: ExceptionStatus;
  nextAction: string;
  refs: RecordRef[];
  policy: string[]; // knowledge chunk ids
  draft?: DraftSpec; // a work-order draft the queue can propose
  existingJobId?: ID; // open job already covering this issue (no duplicate draft)
  assignJobId?: ID; // job needing a technician proposal
  dismissible: boolean; // only Low informational items
  state?: ExceptionState;
}

const BASE: Record<Severity, number> = { Critical: 400, High: 300, Medium: 200, Low: 100 };
const shortPolicy = (n: string) => n.replace(' (demo policy)', '');

export function detectExceptions(db: DB, s: Scope, at = nowMs()): ExceptionItem[] {
  const out: ExceptionItem[] = [];
  const add = (e: Omit<ExceptionItem, 'score' | 'status' | 'state' | 'ownerUserId' | 'ownerIsDefault' | 'dismissible'> & { owner: ID; bonus?: number }) => {
    const st = db.exceptionState[e.key];
    if (st?.status === 'Dismissed') return;
    const { owner, bonus = 0, ...rest } = e;
    const age = Math.min(40, (at - e.since) / HOUR / 3);
    const due = e.dueAt != null ? Math.max(0, 30 - (e.dueAt - at) / HOUR) : 0;
    out.push({
      ...rest, score: Math.round(BASE[e.priority] + age + Math.min(60, due) + bonus), status: st?.status ?? 'New', state: st,
      ownerUserId: st?.ownerUserId ?? owner, ownerIsDefault: !st?.ownerUserId, dismissible: e.priority === 'Low',
    });
  };
  const asset = (id: ID) => db.assets.find((a) => a.id === id)!;
  const repeats = repeatFaults(db, s, at);
  const openJob = (pred: (w: DB['workOrders'][number]) => boolean) => db.workOrders.find((w) => isOpen(w.status) && pred(w));
  const siteName = (id: ID) => db.sites.find((x) => x.id === id)?.name ?? id;
  const custName = (id?: ID) => db.customers.find((c) => c.id === id)?.name;

  // 1. Breakdown without an assigned technician (Critical)
  for (const f of openIncidents(db, s)) {
    const a = asset(f.assetId);
    if (a.availability !== 'Breakdown') continue;
    const job = openJob((w) => w.faultId === f.id);
    if (job && !['Draft', 'Triaged'].includes(job.status)) continue;
    const rep = repeats.find((r) => r.asset.id === a.id && r.level === 'Repeat fault');
    const symptom = f.symptom.split('(')[0].split(';')[0].trim();
    add({
      key: `breakdown:${f.id}`, category: 'Breakdown', priority: 'Critical', owner: ownerFor(db, a.siteId).id, bonus: a.customerId ? 10 : 0,
      title: job ? `${a.id} in Breakdown, ${job.id} has no technician` : `${a.id} in Breakdown with no work order`,
      detail: `${f.id}: ${f.symptom}. Recorded ${fmtDuration(ageHours(f.reportedAt, at))} ago from ${f.source.toLowerCase()}.${rep ? ` ${rep.incidents.length} similar incidents in 60 days.` : ''}`,
      rule: 'KB-OPS-001 rev 1: equipment in Breakdown without an assigned technician is Critical.',
      assetId: a.id, siteId: a.siteId, customerId: a.customerId, since: ms(f.reportedAt), dueAt: ms(f.reportedAt) + HOUR,
      impact: `${a.id} unavailable${a.customerId ? ` for ${custName(a.customerId)}` : ''}; readiness reduced at ${siteName(a.siteId)}.`,
      nextAction: job ? `Propose a qualified technician for ${job.id}` : rep ? 'Draft a repeat-fault investigation work order' : 'Draft a corrective work order',
      refs: [{ kind: 'fault', id: f.id }, { kind: 'asset', id: a.id }, ...(job ? [{ kind: 'workOrder' as const, id: job.id }] : []),
        ...(rep ? rep.incidents.filter((x) => x.id !== f.id).map((x) => ({ kind: 'fault' as const, id: x.id })) : [])],
      policy: ['KB-OPS-001@1#1', 'KB-ESC-002@1#1', ...(rep ? ['KB-MNT-010@1#2'] : [])],
      draft: {
        woType: rep ? 'Investigation' : 'Corrective', assetId: a.id, faultId: f.id, priority: f.severity === 'Critical' ? 'P1' : 'P2',
        title: rep ? `Repeat-fault investigation: ${symptom.toLowerCase()}` : `Breakdown: ${symptom}`,
        description: rep
          ? `Supervisor-led investigation of ${rep.incidents.length} similar incidents in 60 days (${rep.incidents.map((x) => x.id).join(', ')}). Review linked incidents and prior repairs; assign a senior or lead technician qualified for ${a.typeId} (KB-MNT-010 rev 1). Not a technical diagnosis.`
          : `Corrective work order drafted from incident ${f.id} (${f.source}).`,
      },
      existingJobId: job?.id, assignJobId: job?.id,
    });
  }

  // 2. Repeat-fault pattern (High): ≥3 similar incidents in 60 days (KB-MNT-010)
  for (const r of repeats.filter((x) => x.level === 'Repeat fault')) {
    const openInc = r.incidents.find((f) => f.status === 'Open' || f.status === 'Linked to work order');
    const inv = openJob((w) => w.assetId === r.asset.id && (w.type === 'Investigation' || (!!openInc && w.faultId === openInc.id)));
    const symptom = (openInc ?? r.incidents[r.incidents.length - 1]).symptom.split('(')[0].split(';')[0].trim();
    add({
      key: `repeat:${r.asset.id}`, category: 'Repeat fault', priority: 'High', owner: ownerFor(db, r.asset.siteId).id, bonus: r.incidents.length * 3,
      title: `${r.asset.id}: ${r.incidents.length} similar incidents in 60 days`,
      detail: `${r.incidents.map((f) => f.id).join(', ')}. Latest: ${r.incidents[r.incidents.length - 1].symptom.toLowerCase()}.${inv ? ` ${inv.id} (${inv.status}) already covers the investigation.` : ''}`,
      rule: 'KB-OPS-001 rev 1 and KB-MNT-010 rev 1: three or more similar incidents on one asset in 60 days is a High repeat-fault pattern.',
      assetId: r.asset.id, siteId: r.asset.siteId, customerId: r.asset.customerId, since: ms(r.incidents[r.incidents.length - 1].reportedAt),
      impact: 'Recurring unavailability risk. The pattern identifies a review candidate, not a diagnosis.',
      nextAction: inv ? `Request follow-up on ${inv.id}` : 'Request a supervisor-led investigation',
      refs: [{ kind: 'asset', id: r.asset.id }, ...r.incidents.map((f) => ({ kind: 'fault' as const, id: f.id })), ...(inv ? [{ kind: 'workOrder' as const, id: inv.id }] : [])],
      policy: ['KB-MNT-010@1#1', 'KB-MNT-010@1#2', 'KB-MNT-010@1#3'],
      draft: openInc ? {
        woType: 'Investigation', assetId: r.asset.id, faultId: openInc.id, priority: 'P1',
        title: `Repeat-fault investigation: ${symptom.toLowerCase()}`,
        description: `Supervisor-led investigation of ${r.incidents.length} similar incidents in 60 days (${r.incidents.map((x) => x.id).join(', ')}). Review linked incidents and prior repairs; assign a senior or lead technician (KB-MNT-010 rev 1). Not a technical diagnosis.`,
      } : undefined,
      existingJobId: inv?.id,
    });
  }

  // 3/4. Preventive maintenance: overdue (High) and due today without a ready job (Medium)
  for (const row of pmRows(db, s, at)) {
    if (row.state !== 'Overdue' && row.state !== 'Due today') continue;
    const job = row.openWorkOrderId ? db.workOrders.find((w) => w.id === row.openWorkOrderId) : undefined;
    const ready = !!job && !['Draft', 'Triaged'].includes(job.status);
    if (row.state === 'Due today' && ready) continue;
    const overdue = row.state === 'Overdue';
    const days = Math.round((riyadhDayStart(at) - riyadhDayStart(ms(row.inst.dueAt))) / DAY);
    const pol = shortPolicy(row.policyName);
    add({
      key: `pm:${row.inst.id}`, category: overdue ? 'Overdue PM' : 'PM due today', priority: overdue ? 'High' : 'Medium', owner: 'U-PLN', bonus: overdue ? days * 4 : 0,
      title: overdue ? `${row.asset.id} ${pol} overdue by ${days} day${days === 1 ? '' : 's'}` : `${row.asset.id} ${pol} due today${job ? `, ${job.id} still ${job.status.toLowerCase()}` : ', no job yet'}`,
      detail: `Instance ${row.inst.id}.${job ? ` Open job ${job.id} (${job.status}).` : ' No open job is linked to this instance.'}`,
      rule: overdue ? 'KB-OPS-001 rev 1: overdue preventive maintenance is High. KB-PM-004: overdue means the due date is before the current local day.' : 'KB-OPS-001 rev 1: preventive maintenance due today without a ready job is Medium.',
      assetId: row.asset.id, siteId: row.asset.siteId, customerId: row.asset.customerId, since: ms(row.inst.dueAt), dueAt: riyadhDayStart(ms(row.inst.dueAt)) + DAY,
      impact: overdue ? 'Approved service interval exceeded.' : 'Must be scheduled today to remain compliant.',
      nextAction: job ? `Propose a technician for ${job.id}` : 'Draft a preventive work order for this instance',
      refs: [{ kind: 'pmInstance', id: row.inst.id }, { kind: 'asset', id: row.asset.id }, ...(job ? [{ kind: 'workOrder' as const, id: job.id }] : [])],
      policy: ['KB-PM-004@1#1', 'KB-PM-004@1#2', overdue ? 'KB-OPS-001@1#2' : 'KB-OPS-001@1#3'],
      draft: { woType: 'Preventive', assetId: row.asset.id, pmInstanceId: row.inst.id, priority: overdue ? 'P2' : 'P3', title: `${pol} (${overdue ? 'overdue' : 'due today'})`, description: `Generated for PM instance ${row.inst.id} under policy ${row.inst.policyId}. Interval unchanged (KB-PM-004).` },
      existingJobId: job?.id, assignJobId: job && ['Draft', 'Triaged'].includes(job.status) ? job.id : undefined,
    });
  }

  // 5. Parts blockers (High after 24 h; Critical when the demo commitment has passed)
  const commit = commitments(db, s, at);
  for (const w of partsBlocked(db, s)) {
    const since = ms(holdSince(w));
    const hrs = (at - since) / HOUR;
    const passed = !!w.slaDueAt && ms(w.slaDueAt) < at;
    const reqs = db.partRequests.filter((r) => r.workOrderId === w.id);
    const transfer = reqs.map((r) => {
      const other = db.stock.find((st) => st.partId === r.partId && st.siteId !== r.siteId && st.onHand - st.reserved >= r.qty);
      return other ? `${r.partId} available at ${siteName(other.siteId)} (${other.onHand - other.reserved} free)` : null;
    }).filter(Boolean);
    add({
      key: `parts:${w.id}`, category: 'Parts blocker', priority: passed ? 'Critical' : hrs > 24 ? 'High' : 'Medium', owner: 'U-STK', bonus: passed ? 20 : 0,
      title: `${w.id} on ${w.assetId} blocked by parts for ${fmtDuration(hrs)}${passed ? ', commitment passed' : ''}`,
      detail: `${w.holdNote ?? 'Parts Unavailable.'}${transfer.length ? ` Transfer option: ${transfer.join('; ')}.` : ''}`,
      rule: passed ? 'KB-OPS-001 rev 1: a customer commitment already passed is Critical.' : hrs > 24 ? 'KB-OPS-001 rev 1: parts blockers older than 24 hours are High.' : 'Parts blocker under 24 hours (Medium).',
      assetId: w.assetId, siteId: w.siteId, customerId: w.customerId, since, dueAt: w.slaDueAt ? ms(w.slaDueAt) : undefined,
      impact: `${w.id} cannot progress${passed ? `; ${custName(w.customerId)} demo commitment passed` : ''}.`,
      nextAction: 'Request stores follow-up (no purchase or stock change from M01)',
      refs: [{ kind: 'workOrder', id: w.id }, ...reqs.map((r) => ({ kind: 'partRequest' as const, id: r.id })), { kind: 'asset', id: w.assetId }],
      policy: ['KB-ESC-002@1#3', passed ? 'KB-OPS-001@1#1' : 'KB-OPS-001@1#2'],
      existingJobId: w.id,
    });
  }

  // 6. Service commitments (example SLA values) not already covered by a parts blocker
  for (const c of commit) {
    if (c.state !== 'Overdue' && c.state !== 'At risk') continue;
    if (c.wo.status === 'On Hold' && c.wo.holdReason === 'Parts Unavailable') continue;
    const cust = custName(c.wo.customerId);
    const pol = db.customers.find((x) => x.id === c.wo.customerId)?.slaPolicyId;
    add({
      key: `sla:${c.wo.id}`, category: 'Commitment risk', priority: c.state === 'Overdue' ? 'Critical' : 'High', owner: 'U-OPS',
      title: c.state === 'Overdue' ? `${cust}: demo commitment passed on ${c.wo.id}` : `${cust}: ${c.wo.id} due in ${fmtDuration(c.hoursLeft)}, not started`,
      detail: `${c.wo.assetId}, ${c.wo.priority}, status ${c.wo.status}${c.wo.holdReason ? ` (${c.wo.holdReason})` : ''}. Example target from ${pol}; not a contractual term.`,
      rule: c.state === 'Overdue' ? 'KB-OPS-001 rev 1: a customer commitment already passed is Critical.' : 'KB-OPS-001 rev 1: commitment due within 24 hours where work has not started is High.',
      assetId: c.wo.assetId, siteId: c.wo.siteId, customerId: c.wo.customerId, since: ms(c.wo.createdAt), dueAt: ms(c.wo.slaDueAt!),
      impact: `Demo service commitment for ${cust}; no penalty calculation (no confirmed contract).`,
      nextAction: c.wo.assignedTechnicianId ? `Request follow-up on ${c.wo.id}` : `Propose a technician for ${c.wo.id}`,
      refs: [{ kind: 'workOrder', id: c.wo.id }, { kind: 'customer', id: c.wo.customerId! }, { kind: 'asset', id: c.wo.assetId }],
      policy: ['KB-OPS-001@1#2', 'KB-ESC-002@1#2', 'KB-COM-006@1#1'],
      existingJobId: c.wo.id, assignJobId: !c.wo.assignedTechnicianId && ['Draft', 'Triaged'].includes(c.wo.status) ? c.wo.id : undefined,
    });
  }

  // 7. Reviews pending (Medium after 12 h, else Low)
  for (const w of awaitingReview(db, s)) {
    const sub = ms([...w.history].reverse().find((h) => h.to === 'Awaiting Review')?.at ?? w.createdAt);
    const hrs = (at - sub) / HOUR;
    const qr = db.reviews.find((r) => r.workOrderId === w.id);
    add({
      key: `review:${w.id}`, category: 'Review pending', priority: hrs > 12 ? 'Medium' : 'Low', owner: 'U-QA',
      title: `${w.id} awaiting quality review for ${fmtDuration(hrs)}`,
      detail: `${w.assetId} stays in ${asset(w.assetId).availability} until an authorized reviewer decides.${qr?.missingItems.length ? ` Evidence gap: ${qr.missingItems.join(', ')}.` : ' Evidence complete per demo checklist.'}`,
      rule: hrs > 12 ? 'KB-OPS-001 rev 1: quality reviews waiting more than 12 hours are Medium.' : 'Review waiting under 12 hours (Low).',
      assetId: w.assetId, siteId: w.siteId, customerId: w.customerId, since: sub, dueAt: sub + 12 * HOUR,
      impact: 'Equipment cannot return to service until authorized release in the review workflow (M08).',
      nextAction: 'Request reviewer follow-up (release is not available in M01)',
      refs: [{ kind: 'workOrder', id: w.id }, ...(qr ? [{ kind: 'review' as const, id: qr.id }] : []), { kind: 'asset', id: w.assetId }],
      policy: ['KB-QA-003@1#1', 'KB-QA-003@1#2'],
      existingJobId: w.id,
    });
  }

  // 8. Workload conflicts (Medium)
  for (const wl of workload(db, s)) {
    if (wl.flag !== 'Over capacity') continue;
    add({
      key: `workload:${wl.tech.id}`, category: 'Workload conflict', priority: 'Medium', owner: ownerFor(db, wl.tech.siteId).id,
      title: `${wl.tech.name} booked ${wl.bookedMinutes} min against a ${wl.capacityMinutes} min shift`,
      detail: wl.booked.map((j) => `${j.id} (${j.status}, ${Math.max(0, j.estimatedHours - j.loggedHours)} h left)`).join(', '),
      rule: 'KB-OPS-001 rev 1: a technician booked over shift capacity is Medium.',
      siteId: wl.tech.siteId, since: wl.tech.shiftStart ? ms(wl.tech.shiftStart) : at,
      impact: `${wl.bookedMinutes - wl.capacityMinutes} min of booked work will not fit this shift.`,
      nextAction: 'Request planner follow-up to rebalance (full scheduling in M06)',
      refs: [{ kind: 'technician', id: wl.tech.id }, ...wl.booked.map((j) => ({ kind: 'workOrder' as const, id: j.id }))],
      policy: ['KB-OPS-001@1#3', 'KB-PM-004@1#3'],
    });
  }

  // 9. Stale fleet data (Low, informational, dismissible) and connector outage
  const fleet = db.integrations.find((i) => i.id === 'INT-FLEET');
  for (const a of staleTelemetry(db, s, at)) {
    add({
      key: `stale:${a.id}`, category: 'Stale fleet data', priority: 'Low', owner: 'U-ADM',
      title: `${a.id} fleet data is ${a.meterReadAt ? fmtDuration(ageHours(a.meterReadAt, at)) : 'missing'}${a.meterReadAt ? ' old' : ''}`,
      detail: `Last reading ${a.meterHours ?? '—'} h. Freshness threshold ${fleet?.staleThresholdHours ?? 24} h. Meter-based PM status may be understated.`,
      rule: 'KB-OPS-001 rev 1: stale fleet data is Low.',
      assetId: a.id, siteId: a.siteId, customerId: a.customerId, since: a.meterReadAt ? ms(a.meterReadAt) : at,
      impact: 'Status is shown from older data and marked stale.',
      nextAction: 'Request integration owner follow-up',
      refs: [{ kind: 'asset', id: a.id }],
      policy: ['KB-OPS-001@1#3'],
    });
  }
  if (fleet?.health === 'Down') {
    add({
      key: 'fleet:gateway', category: 'Stale fleet data', priority: 'High', owner: 'U-ADM',
      title: 'Fleet gateway (simulated) is not delivering events',
      detail: `Last successful sync ${fleet.lastSyncAt ? `${fmtDuration((at - ms(fleet.lastSyncAt)) / HOUR)} ago` : 'unknown'}. Statuses are from the last valid sync; no live updates are arriving.`,
      rule: 'A connector outage affects every telemetry-driven status (High).',
      since: fleet.lastSyncAt ? ms(fleet.lastSyncAt) : at, impact: 'New fleet alerts are not arriving; telemetry-based counts may be out of date.',
      nextAction: 'Request integration owner follow-up', refs: [], policy: ['KB-OPS-001@1#3'],
    });
  }

  return out.sort((a, b) => SEVERITY_ORDER.indexOf(a.priority) - SEVERITY_ORDER.indexOf(b.priority) || b.score - a.score || a.key.localeCompare(b.key));
}

export const allSitesScope = (db: DB): Scope => ({ siteIds: db.sites.map((x) => x.id), period: 'today' });
export function findException(db: DB, key: string, at = nowMs()) {
  return detectExceptions(db, allSitesScope(db), at).find((e) => e.key === key);
}
