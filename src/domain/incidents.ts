/**
 * M03 incident queries (pure, shared by services, MCP tools, agents and UI).
 * Incident display state is DERIVED from the linked shared work orders and
 * incident-specific decisions; there is no free status drop-down that could
 * contradict the job (M03 §4.2).
 */
import { DAY, HOUR, ms, nowMs } from './clock';
import { assetVisible, isTelemetryStale } from './equipment';
import { periodRange, type Scope } from './metrics';
import { membershipOf, requestVisible } from './portal';
import { inScope } from './rbac';
import type { Asset, DB, Fault, FaultReport, IncidentCategory, IncidentPriority, IncidentState, User, WorkOrder } from './types';
import { isOpen } from './workflow';
import { CHANNEL_OF, PRIORITY_OF } from '../data/seed-incidents';

export const INCIDENT_STATES: IncidentState[] = ['Reported', 'Awaiting Information', 'Triaged', 'Awaiting Job / Planning', 'Work In Progress', 'Blocked', 'Awaiting Verification', 'Resolved', 'Cancelled / Duplicate'];
export const PRIORITIES: IncidentPriority[] = ['Critical', 'High', 'Medium', 'Low'];
export const PRIORITY_RANK: Record<IncidentPriority, number> = { Critical: 0, High: 1, Medium: 2, Low: 3 };
export const TO_WO_PRIORITY = { Critical: 'P1', High: 'P2', Medium: 'P3', Low: 'P4' } as const;

export const incPriority = (f: Fault): IncidentPriority => f.priority ?? PRIORITY_OF[f.severity];
export const incChannel = (f: Fault) => f.channel ?? CHANNEL_OF[f.source];
export const incCategory = (f: Fault): IncidentCategory => f.category ?? 'Other / unclassified';
export const isActiveIncident = (f: Fault) => f.status === 'Open' || f.status === 'Linked to work order';

export function linkedJobs(db: DB, f: Fault): WorkOrder[] {
  return db.workOrders.filter((w) => w.faultId === f.id || w.id === f.workOrderId);
}
export const openLinkedJobs = (db: DB, f: Fault) => linkedJobs(db, f).filter((w) => isOpen(w.status));

export function incidentState(db: DB, f: Fault): IncidentState {
  if (f.disposition || f.status === 'Duplicate' || f.status === 'Cancelled') return 'Cancelled / Duplicate';
  if (f.closure || f.status === 'Resolved') return 'Resolved';
  const open = openLinkedJobs(db, f);
  if (open.some((w) => ['Awaiting Review', 'Completed by Technician'].includes(w.status))) return 'Awaiting Verification';
  if (open.some((w) => w.status === 'On Hold')) return 'Blocked';
  if (open.some((w) => ['In Progress', 'Correction Required'].includes(w.status))) return 'Work In Progress';
  if (open.some((w) => ['Draft', 'Triaged', 'Assigned'].includes(w.status))) return 'Awaiting Job / Planning';
  if (!open.length && linkedJobs(db, f).some((w) => w.status === 'Closed')) return 'Awaiting Verification';
  if (f.awaitingInfo?.length) return 'Awaiting Information';
  if (f.triagedAt) return 'Triaged';
  return 'Reported';
}

/** What still has to happen before the incident can be closed (closure needs downstream facts, never a shortcut). */
export function closureBlockers(db: DB, f: Fault): string[] {
  const out: string[] = [];
  const jobs = linkedJobs(db, f);
  const a = db.assets.find((x) => x.id === f.assetId);
  if (!f.triagedAt) out.push('Incident has not been triaged');
  if (!jobs.length) out.push('No linked work order');
  for (const w of jobs) if (w.status !== 'Closed' && w.status !== 'Cancelled') out.push(`${w.id} is ${w.status}; it must be closed through review (M05/M08)`);
  if (a && !['Available', 'In Use'].includes(a.availability)) out.push(`${a.id} is ${a.availability}; release happens only in the authorized review workflow (M08)`);
  const dt = db.downtime.find((d) => d.assetId === f.assetId && !d.end && !d.planned);
  if (dt) out.push(`Downtime ${dt.id} is still open; it ends only at confirmed release`);
  return out;
}

export function incidentVisible(db: DB, user: User, f: Fault): boolean {
  const a = db.assets.find((x) => x.id === f.assetId);
  if (user.role === 'customer') return !!membershipOf(db, user) && !!a && assetVisible(db, user, a) && f.customerId === user.customerScope;
  return inScope(user, db, f.siteId);
}
export function reportVisible(db: DB, user: User, r: FaultReport): boolean {
  // One rule for customers: portal cases follow the M11 membership role/site scope; anything else needs an active membership and own authorship.
  if (user.role === 'customer') return r.channel === 'Customer portal' ? requestVisible(db, user, r) : r.reporterUserId === user.id && !!membershipOf(db, user);
  if (user.role === 'technician') return r.reporterUserId === user.id || (!!r.siteId && inScope(user, db, r.siteId));
  return !r.siteId || inScope(user, db, r.siteId);
}

export function openDowntimeFor(db: DB, f: Fault) {
  return db.downtime.find((d) => d.assetId === f.assetId && !d.end && !d.planned && (d.faultId === f.id || !d.faultId))
    ?? db.downtime.find((d) => d.assetId === f.assetId && !d.end && !d.planned);
}

/** Demo service commitment for an incident: linked job SLA, else the customer's example restore target from receipt. */
export function incidentCommitment(db: DB, f: Fault, at = nowMs()) {
  const job = openLinkedJobs(db, f).find((w) => w.slaDueAt) ?? linkedJobs(db, f).find((w) => w.slaDueAt);
  const cust = db.customers.find((c) => c.id === f.customerId);
  const sla = db.slaPolicies.find((p) => p.id === cust?.slaPolicyId);
  const due = job?.slaDueAt ? ms(job.slaDueAt) : sla ? ms(f.reportedAt) + sla.restoreHours[TO_WO_PRIORITY[incPriority(f)]] * HOUR : undefined;
  if (due == null || !cust) return undefined;
  const left = (due - at) / HOUR;
  return { customerId: cust.id, customerName: cust.name, dueAt: new Date(due).toISOString(), hoursLeft: left, source: job?.slaDueAt ? `${job.id} commitment` : `${sla!.name}`,
    state: left < 0 ? 'Overdue' as const : left < 8 ? 'At risk' as const : left < 24 ? 'Due soon' as const : 'On track' as const };
}

export interface IncidentFilters {
  q?: string; siteIds?: string[]; customerId?: string; typeId?: string; channel?: string; state?: string; priority?: string; owner?: string;
  escalated?: boolean; blocker?: boolean; view?: 'active' | 'all' | 'history'; from?: number; to?: number;
}
export function queryIncidents(db: DB, user: User, f: IncidentFilters = {}): Fault[] {
  const q = f.q?.trim().toLowerCase();
  const view = f.view ?? 'active';
  return db.faults.filter((x) => {
    if (!incidentVisible(db, user, x)) return false;
    if (view === 'active' && !isActiveIncident(x)) return false;
    if (view === 'history' && (f.from != null && ms(x.reportedAt) < f.from || f.to != null && ms(x.reportedAt) > f.to)) return false;
    if (f.siteIds?.length && !f.siteIds.includes(x.siteId)) return false;
    if (f.customerId && x.customerId !== f.customerId) return false;
    const a = db.assets.find((y) => y.id === x.assetId);
    if (f.typeId && a?.typeId !== f.typeId) return false;
    if (f.channel && incChannel(x) !== f.channel) return false;
    if (f.state && incidentState(db, x) !== f.state) return false;
    if (f.priority && incPriority(x) !== f.priority) return false;
    if (f.owner === 'none' && x.ownerUserId) return false;
    if (f.owner && f.owner !== 'none' && x.ownerUserId !== f.owner) return false;
    if (f.escalated && !db.escalations.some((e) => e.incidentId === x.id && !e.acknowledgedAt)) return false;
    if (f.blocker && incidentState(db, x) !== 'Blocked') return false;
    if (q) {
      const jobs = linkedJobs(db, x).map((w) => w.id).join(' ');
      if (!`${x.id} ${x.assetId} ${x.symptom} ${jobs} ${x.code ?? ''}`.toLowerCase().includes(q)) return false;
    }
    return true;
  }).sort((a, b) => PRIORITY_RANK[incPriority(a)] - PRIORITY_RANK[incPriority(b)] || ms(b.reportedAt) - ms(a.reportedAt));
}

/** S01 indicators. Snapshot counts use active incidents now; "resolved in period" uses the selected period. */
export function incidentMetrics(db: DB, user: User, s: Scope, at = nowMs()) {
  const vis = db.faults.filter((f) => incidentVisible(db, user, f) && s.siteIds.includes(f.siteId) && (!s.customerId || f.customerId === s.customerId)
    && (!s.typeId || db.assets.find((a) => a.id === f.assetId)?.typeId === s.typeId));
  const active = vis.filter(isActiveIncident);
  const st = (x: Fault) => incidentState(db, x);
  const { start, end } = periodRange(s, at);
  const pendingReports = db.reports.filter((r) => !r.incidentId && r.validation === 'Needs information' && reportVisible(db, user, r) && (!r.siteId || s.siteIds.includes(r.siteId)));
  const pendingCorr = db.correlations.filter((c) => c.status === 'Review required' && vis.some((f) => f.id === c.candidateIncidentId));
  const downAssets = new Set(active.map((f) => f.assetId));
  const downtimeHours = db.downtime.filter((d) => !d.end && !d.planned && downAssets.has(d.assetId)).reduce((n, d) => n + (at - ms(d.start)) / HOUR, 0);
  const commits = active.map((f) => incidentCommitment(db, f, at)).filter((c) => c && (c.state === 'Overdue' || c.state === 'At risk'));
  return {
    newUntriaged: active.filter((f) => ['Reported', 'Awaiting Information'].includes(st(f))).length + pendingReports.length,
    pendingReports: pendingReports.length,
    pendingCorrelations: pendingCorr.length,
    active: active.length,
    criticalHigh: active.filter((f) => ['Critical', 'High'].includes(incPriority(f))).length,
    noOwner: active.filter((f) => !f.ownerUserId).length,
    inProgress: active.filter((f) => st(f) === 'Work In Progress').length,
    blocked: active.filter((f) => st(f) === 'Blocked').length,
    awaitingVerification: active.filter((f) => st(f) === 'Awaiting Verification').length,
    resolvedInPeriod: vis.filter((f) => f.status === 'Resolved' && f.resolvedAt && ms(f.resolvedAt) >= start && ms(f.resolvedAt) <= end).length,
    downtimeHours,
    downAssets: active.filter((f) => db.downtime.some((d) => d.assetId === f.assetId && !d.end && !d.planned)).length,
    commitmentsAtRisk: commits.length,
  };
}

export interface RepeatGroup { asset: Asset; category: IncidentCategory; incidents: Fault[]; level: 'Repeat fault' | 'Watch'; jobs: WorkOrder[]; downtimeHours: number; firstAt: string; lastAt: string }
/** Transparent heuristic (KB-MNT-010): same asset + same normalized category within the window. Not a cause or prediction. */
export function repeatGroups(db: DB, user: User, windowDays = 60, at = nowMs()): RepeatGroup[] {
  const since = at - windowDays * DAY;
  const groups = new Map<string, Fault[]>();
  for (const f of db.faults) {
    if (f.status === 'Duplicate' || f.status === 'Cancelled' || ms(f.reportedAt) < since || !incidentVisible(db, user, f)) continue;
    const k = `${f.assetId}|${incCategory(f)}`;
    groups.set(k, [...(groups.get(k) ?? []), f]);
  }
  const out: RepeatGroup[] = [];
  for (const [k, inc] of groups) {
    if (inc.length < 2) continue;
    const [assetId, category] = k.split('|');
    const asset = db.assets.find((a) => a.id === assetId)!;
    const sorted = inc.sort((a, b) => ms(a.reportedAt) - ms(b.reportedAt));
    const jobs = db.workOrders.filter((w) => sorted.some((f) => w.faultId === f.id || f.workOrderId === w.id));
    const iv = db.downtime.filter((d) => d.assetId === assetId && !d.planned && ms(d.end ?? new Date(at).toISOString()) >= since);
    const downtimeHours = iv.reduce((n, d) => n + (Math.min(d.end ? ms(d.end) : at, at) - Math.max(ms(d.start), since)) / HOUR, 0);
    out.push({ asset, category: category as IncidentCategory, incidents: sorted, level: sorted.length >= 3 ? 'Repeat fault' : 'Watch', jobs, downtimeHours, firstAt: sorted[0].reportedAt, lastAt: sorted.at(-1)!.reportedAt });
  }
  return out.sort((a, b) => b.incidents.length - a.incidents.length);
}

/** Correlation candidates for an incoming report/event (deterministic). Same asset, active, within the window. */
export function correlationCandidates(db: DB, assetId: string, category: IncidentCategory, observedAt: string, windowHours = 24) {
  const t = ms(observedAt);
  return db.faults.filter((f) => f.assetId === assetId && isActiveIncident(f)).map((f) => {
    const sameCat = incCategory(f) === category;
    const hours = Math.abs(t - ms(f.reportedAt)) / HOUR;
    return { f, sameCat, hours, inWindow: hours <= windowHours };
  }).sort((a, b) => Number(b.sameCat) - Number(a.sameCat) || a.hours - b.hours);
}

export function nextAction(db: DB, f: Fault): string {
  switch (incidentState(db, f)) {
    case 'Reported': return f.acknowledgedAt ? 'Validate impact and confirm triage' : 'Acknowledge and triage';
    case 'Awaiting Information': return `Get missing facts: ${f.awaitingInfo?.join(', ')}`;
    case 'Triaged': return 'Preview a corrective job or link an existing one';
    case 'Awaiting Job / Planning': { const w = openLinkedJobs(db, f)[0]; return w && !w.assignedTechnicianId ? `Propose a technician for ${w.id}` : `Track ${w?.id} (planned)`; }
    case 'Work In Progress': return 'Track progress; update customer if needed';
    case 'Blocked': { const w = openLinkedJobs(db, f).find((x) => x.status === 'On Hold'); return `Resolve blocker: ${w?.holdReason ?? 'hold'} on ${w?.id}`; }
    case 'Awaiting Verification': return closureBlockers(db, f).length ? 'Waiting for authorized review and release (M08)' : 'Record incident closure';
    default: return '—';
  }
}

export const assetStale = (db: DB, f: Fault) => { const a = db.assets.find((x) => x.id === f.assetId); return !!a && isTelemetryStale(db, a); };
