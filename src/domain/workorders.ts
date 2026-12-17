/**
 * M05 work order domain (pure). One canonical mapping of job states for every
 * dashboard, plus the derived facts the workspace, MCP tools and agents share:
 * submission gaps, labor vs elapsed vs hold time, next action and metrics.
 * Nothing here mutates data.
 */
import { HOUR, MIN, ms, nowMs } from './clock';
import { inScope, siteScope } from './rbac';
import type { DB, ID, Priority, User, WOStatus, WOTemplate, WOType, WorkOrder } from './types';
import { isOpen, LIFECYCLE_ORDER } from './workflow';

/** Board columns: the canonical lifecycle. Completed by Technician is transient (submit moves straight to Awaiting Review). */
export const BOARD_COLUMNS: WOStatus[] = LIFECYCLE_ORDER.filter((s) => s !== 'Completed by Technician');
export const PRIORITY_LABEL: Record<Priority, string> = { P1: 'Critical', P2: 'High', P3: 'Medium', P4: 'Low' };
export const EXECUTION_STATES: WOStatus[] = ['In Progress', 'Correction Required'];

export interface WoFilters {
  siteIds?: ID[];
  customerId?: ID;
  typeId?: string;
  woType?: WOType;
  priority?: Priority;
  status?: WOStatus | 'open' | 'terminal';
  technicianId?: ID;
  blocker?: 'any' | 'parts' | 'other';
  review?: 'pending' | 'correction' | 'verified';
  source?: string;
  overdue?: boolean;
  q?: string;
}

/** Object-level visibility: site scope, customer scope, technician sees own jobs only. */
export function woVisible(db: DB, user: User, w: WorkOrder): boolean {
  if (user.role === 'customer') return w.customerId === user.customerScope && inScope(user, db, w.siteId);
  if (!inScope(user, db, w.siteId)) return false;
  if (user.role === 'technician') return !!user.technicianId && w.assignedTechnicianId === user.technicianId;
  return true;
}

export const latestSubmission = (db: DB, woId: ID) => db.woSubmissions.filter((s) => s.workOrderId === woId).sort((a, b) => b.version - a.version)[0];
export const openHold = (db: DB, woId: ID) => db.woHolds.find((h) => h.workOrderId === woId && !h.resolvedAt);
export const tasksOf = (db: DB, woId: ID) => db.woTasks.filter((t) => t.workOrderId === woId).sort((a, b) => a.order - b.order);
export const laborOf = (db: DB, woId: ID) => db.woLabor.filter((l) => l.workOrderId === woId && l.status === 'Valid');
export const evidenceOf = (db: DB, woId: ID) => db.woEvidence.filter((e) => e.workOrderId === woId);
export const partsOf = (db: DB, woId: ID) => db.partRequests.filter((p) => p.workOrderId === woId);
export const reviewOf = (db: DB, woId: ID) => [...db.reviews].reverse().find((r) => r.workOrderId === woId);
export const templateOf = (db: DB, id?: ID) => db.woTemplates.find((t) => t.id === id);

export function templatesFor(db: DB, assetTypeId: string, woType: WOType): WOTemplate[] {
  return db.woTemplates.filter((t) => t.state === 'Approved (demo)' && t.woTypes.includes(woType) && (t.typeIds.includes('ALL') || t.typeIds.includes(assetTypeId as never)));
}

export const isOverdue = (w: WorkOrder, at = nowMs()) => isOpen(w.status) && ms(w.dueAt) < at;
export const laborMinutes = (db: DB, woId: ID) => laborOf(db, woId).reduce((s, l) => s + l.minutes, 0);
/** Held time: union of hold intervals (closed ones plus the open one up to now). */
export function holdMinutes(db: DB, woId: ID, at = nowMs()) {
  return db.woHolds.filter((h) => h.workOrderId === woId).reduce((s, h) => s + Math.max(0, ((h.resolvedAt ? ms(h.resolvedAt) : at) - ms(h.openedAt)) / MIN), 0);
}
export function elapsedHours(w: WorkOrder, at = nowMs()) {
  return ((w.closedAt ? ms(w.closedAt) : at) - ms(w.createdAt)) / HOUR;
}

/** What still blocks a valid submission (AC23). Empty means the record is complete enough to submit. */
export function submissionGaps(db: DB, w: WorkOrder): string[] {
  const out: string[] = [];
  const tasks = tasksOf(db, w.id);
  const ev = evidenceOf(db, w.id);
  if (!tasks.length) out.push('No approved task list is bound to this job');
  for (const t of tasks) {
    if (t.required && t.status !== 'Done' && t.status !== 'Not applicable') out.push(`Required task not completed: ${t.label}`);
    if (t.evidenceRequired && t.status === 'Done' && !ev.some((e) => e.taskId === t.id)) out.push(`Evidence missing for: ${t.label}`);
  }
  if (!laborOf(db, w.id).length) out.push('No labor interval recorded');
  for (const p of partsOf(db, w.id)) if (['Requested', 'Short', 'Purchase requested'].includes(p.status)) out.push(`Part request ${p.id} is ${p.status}; parts are not reconciled`);
  if (openHold(db, w.id)) out.push('An open hold must be resolved first');
  return out;
}

/** Closure prerequisites (AC27/AC28). M05 never releases equipment; it only checks the verified review reference. */
/** Accepted by M08 (or the legacy labeled demo fixture on older closed records). */
export const isVerified = (s?: { outcome: string }) => s?.outcome === 'Accepted' || s?.outcome === 'Verified (demo fixture)';

export function closureGaps(db: DB, w: WorkOrder): string[] {
  const out: string[] = [];
  if (w.status !== 'Awaiting Review') out.push(`Job is ${w.status}; only Awaiting Review jobs can be closed`);
  const sub = latestSubmission(db, w.id);
  if (!sub) out.push('No technician submission on record');
  else if (!isVerified(sub)) out.push(`Latest submission v${sub.version} is ${sub.outcome}; an accepted M08 review is required`);
  const rv = reviewOf(db, w.id);
  if (!rv || rv.status !== 'Approved') out.push('No accepted M08 quality review');
  if (db.assets.find((a) => a.id === w.assetId)?.availability === 'Awaiting Authorized Release') out.push(`${w.assetId} is awaiting authorized release (M08); accepted review alone is not enough to close`);
  for (const t of tasksOf(db, w.id)) if (t.required && t.status !== 'Done' && t.status !== 'Not applicable') out.push(`Required task open: ${t.label}`);
  if (openHold(db, w.id)) out.push('Open hold');
  return out;
}

/** Role-aware next action, shown in lists and the workspace header. */
export function nextAction(db: DB, w: WorkOrder): string {
  switch (w.status) {
    case 'Draft': return 'Triage: confirm priority, scope and template';
    case 'Triaged': return 'Assign an eligible technician';
    case 'Assigned': return 'Technician accepts and starts work';
    case 'In Progress': { const g = submissionGaps(db, w); return g.length ? `Complete record (${g.length} gap${g.length > 1 ? 's' : ''}) then submit` : 'Submit for review'; }
    case 'On Hold': { const h = openHold(db, w.id); return h?.reason === 'Parts Unavailable' ? 'Stores: resolve part shortage, then resume' : `Resolve blocker (${h?.reason ?? w.holdReason ?? 'hold'}), then resume`; }
    case 'Completed by Technician': return 'Route to review';
    case 'Awaiting Review': { const s = latestSubmission(db, w.id); return !isVerified(s) ? 'Quality review (M08) or correction request' : db.assets.find((a) => a.id === w.assetId)?.availability === 'Awaiting Authorized Release' ? 'Authorized release (M08), then closure' : 'Administrative closure'; }
    case 'Correction Required': return 'Technician corrects and resubmits';
    default: return '—';
  }
}

export function existingJobFor(db: DB, x: { assetId: ID; faultId?: ID; pmInstanceId?: ID; serviceRequestId?: ID }): WorkOrder | undefined {
  return db.workOrders.find((w) => isOpen(w.status) && w.assetId === x.assetId && (
    (!!x.faultId && w.faultId === x.faultId) || (!!x.pmInstanceId && w.pmInstanceId === x.pmInstanceId) || (!!x.serviceRequestId && w.serviceRequestId === x.serviceRequestId)));
}

/** Labor validation shared by the service and MCP (AC16/AC17). */
export function laborProblems(db: DB, technicianId: ID, startIso: string, endIso: string, ignoreId?: ID, at = nowMs()): string[] {
  const s = Date.parse(startIso), e = Date.parse(endIso);
  const out: string[] = [];
  if (isNaN(s) || isNaN(e)) return ['Start and end times are required'];
  if (e <= s) out.push('End must be after start (no zero or negative duration)');
  if (e > at + MIN) out.push('End time is in the future; record only time actually worked');
  if (e - s > 12 * HOUR) out.push('Interval longer than 12 h; split it or record a correction');
  const clash = db.woLabor.find((l) => l.status === 'Valid' && l.technicianId === technicianId && l.id !== ignoreId && ms(l.start) < e && ms(l.end) > s);
  if (clash) out.push(`Overlaps ${clash.id} on ${clash.workOrderId} for the same technician`);
  return out;
}

export function queryWorkOrders(db: DB, user: User, f: WoFilters = {}, at = nowMs()): WorkOrder[] {
  const sites = f.siteIds ?? siteScope(user, db);
  const q = f.q?.trim().toLowerCase();
  return db.workOrders.filter((w) => {
    if (!woVisible(db, user, w) || !sites.includes(w.siteId)) return false;
    if (f.customerId && w.customerId !== f.customerId) return false;
    if (f.typeId && db.assets.find((a) => a.id === w.assetId)?.typeId !== f.typeId) return false;
    if (f.woType && w.type !== f.woType) return false;
    if (f.priority && w.priority !== f.priority) return false;
    if (f.status === 'open' && !isOpen(w.status)) return false;
    if (f.status === 'terminal' && isOpen(w.status)) return false;
    if (f.status && f.status !== 'open' && f.status !== 'terminal' && w.status !== f.status) return false;
    if (f.technicianId && w.assignedTechnicianId !== f.technicianId) return false;
    if (f.blocker === 'any' && w.status !== 'On Hold') return false;
    if (f.blocker === 'parts' && !(w.status === 'On Hold' && w.holdReason === 'Parts Unavailable')) return false;
    if (f.blocker === 'other' && !(w.status === 'On Hold' && w.holdReason !== 'Parts Unavailable')) return false;
    if (f.review) {
      const s = latestSubmission(db, w.id);
      if (f.review === 'pending' && w.status !== 'Awaiting Review') return false;
      if (f.review === 'correction' && w.status !== 'Correction Required') return false;
      if (f.review === 'verified' && !isVerified(s)) return false;
    }
    if (f.source && (w.source ?? 'Manual request') !== f.source) return false;
    if (f.overdue && !isOverdue(w, at)) return false;
    if (q && !`${w.id} ${w.title} ${w.assetId} ${w.faultId ?? ''} ${w.pmInstanceId ?? ''}`.toLowerCase().includes(q)) return false;
    return true;
  });
}

/** Snapshot counts (current state) and period counts (closed in range) kept apart (AC03). */
export function woMetrics(db: DB, user: User, f: WoFilters = {}, range?: { start: number; end: number }, at = nowMs()) {
  const all = queryWorkOrders(db, user, { ...f, status: undefined }, at);
  const open = all.filter((w) => isOpen(w.status));
  const by = (s: WOStatus) => open.filter((w) => w.status === s);
  const closedIn = range ? all.filter((w) => w.status === 'Closed' && w.closedAt && ms(w.closedAt) >= range.start && ms(w.closedAt) <= range.end) : [];
  const turn = closedIn.map((w) => elapsedHours(w, at));
  return {
    total: all.length,
    open,
    draft: by('Draft'), triaged: by('Triaged'), assigned: by('Assigned'), inProgress: [...by('In Progress'), ...by('Correction Required')], onHold: by('On Hold'),
    partsBlocked: by('On Hold').filter((w) => w.holdReason === 'Parts Unavailable'),
    awaitingReview: [...by('Awaiting Review'), ...by('Completed by Technician')],
    overdue: open.filter((w) => isOverdue(w, at)),
    closed: all.filter((w) => w.status === 'Closed'), cancelled: all.filter((w) => w.status === 'Cancelled'),
    closedInRange: closedIn,
    turnaroundAvgHours: turn.length ? turn.reduce((a, b) => a + b, 0) / turn.length : null,
    laborHoursClosed: closedIn.reduce((s, w) => s + laborMinutes(db, w.id), 0) / 60,
    statusCounts: BOARD_COLUMNS.map((s) => ({ status: s, count: all.filter((w) => w.status === s || (s === 'Awaiting Review' && w.status === 'Completed by Technician')).length })),
  };
}

/** Evidence-based service report draft (S08). Only recorded facts; missing items are marked incomplete, never invented. */
export function serviceReportDraft(db: DB, w: WorkOrder, audience: 'internal' | 'customer') {
  const a = db.assets.find((x) => x.id === w.assetId);
  const tasks = tasksOf(db, w.id);
  const sub = latestSubmission(db, w.id);
  const parts = partsOf(db, w.id).filter((p) => p.status === 'Issued');
  const ev = evidenceOf(db, w.id);
  const incomplete: string[] = [];
  if (!sub) incomplete.push('No technician submission yet');
  if (!tasks.some((t) => t.status === 'Done')) incomplete.push('No completed tasks recorded');
  if (!ev.length) incomplete.push('No evidence attached');
  const verified = isVerified(sub);
  const lines = [
    `SERVICE REPORT — ${verified && w.status === 'Closed' ? 'DEMO (accepted review on record; not a real-equipment release)' : 'DRAFT, NOT APPROVED'}`,
    `Job ${w.id} · ${w.type} · ${PRIORITY_LABEL[w.priority]} priority`,
    `Asset ${w.assetId}${a ? ` (${a.model})` : ''} · ${db.sites.find((s) => s.id === w.siteId)?.name ?? w.siteId}${audience === 'customer' ? '' : ` · customer ${db.customers.find((c) => c.id === w.customerId)?.name ?? '—'}`}`,
    '',
    `Reported / requested: ${w.originalReport ?? w.title}`,
    `Approved scope: ${w.scope ?? w.description}`,
    '',
    'Work recorded:',
    ...(tasks.length ? tasks.map((t) => `  [${t.status === 'Done' ? 'x' : t.status === 'Not applicable' ? 'n/a' : ' '}] ${t.label}${t.note ? ` — ${t.note}` : ''}`) : ['  (no tasks recorded)']),
    '',
    `Parts issued: ${parts.length ? parts.map((p) => `${db.parts.find((x) => x.id === p.partId)?.name ?? p.partId} × ${p.qty}`).join(', ') : 'none recorded as issued'}`,
    ...(audience === 'internal' ? [`Labor recorded: ${(laborMinutes(db, w.id) / 60).toFixed(1)} h (actual intervals)`, `Evidence: ${ev.map((e) => e.id).join(', ') || 'none'}`] : []),
    `Review status: ${sub ? `submission v${sub.version} ${sub.outcome}` : 'not submitted'}`,
    `Equipment status: ${a?.availability ?? '—'} (release is decided only in the authorized review workflow, M08)`,
    '',
    ...(incomplete.length ? [`Incomplete: ${incomplete.join('; ')}`] : []),
    'Synthetic demo record. No signature, approval or technical release is implied. Not sent to anyone.',
  ];
  return { title: `${w.id} service report (${audience})`, status: verified && w.status === 'Closed' ? 'Verified demo' : 'Draft', incomplete, text: lines.join('\n') };
}
