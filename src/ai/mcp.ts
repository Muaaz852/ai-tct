/**
 * MCP tool layer (M01 §9.2). Agents reach application data ONLY through these
 * permission-aware tools. Read tools cannot mutate; the preview tool cannot
 * execute; commit tools accept only a validated preview ID and re-check role,
 * scope and record version in the domain service. Errors are structured.
 *
 * Prototype transport: in-process registry, labelled "Simulated MCP". The same
 * contracts are intended for an MCP server in front of the application API
 * (never direct database access, raw SQL or provider secrets).
 */
import { PORTAL_TOOLS } from './mcp-portal';
import { RENTAL_TOOLS } from './mcp-rental';
import { REPORTING_TOOLS } from './mcp-reporting';
import { KNOWLEDGE_TOOLS } from './mcp-knowledge';
import { INTEL_TOOLS } from './mcp-intelligence';
import { AUTOMATION_TOOLS } from './mcp-automation';
import { INTEGRATION_TOOLS } from './mcp-integrations';
import { ADMIN_TOOLS } from './mcp-admin';
import { CUSTOMER_TOOLS } from './mcp-customers';
import { HOUR, ms, nowISO, nowMs } from '../domain/clock';
import {
  availabilityCounts, awaitingRelease, awaitingReview, candidatesFor, closedInPeriod, commitments, currentDowntime, downtime, fleetStatus, holdSince, openIncidents,
  partsBlocked, periodRange, pmCompliance, pmRows, repairTurnaround, rosterCounts, siteSummary, staleTelemetry, unassigned, woStatusCounts, workload, type PeriodId, type Scope,
} from '../domain/metrics';
import { can, inScope, ROLES, siteScope, type Permission, activeAccount } from '../domain/rbac';
import type { ActionType, AgentId, DB, EquipmentTypeId, McpInvocation, User } from '../domain/types';
import { nextId, store } from '../data/store';
import { ActionError, toActionError, type ErrorCode } from '../services/errors';
import { detectExceptions, type ExceptionItem } from '../services/exceptions';
import { commitPreview, createPreview, type PreviewTarget } from '../services/operations';
import { retrieve } from './rag';
import { isTelemetryStale } from '../domain/equipment';
import { EQUIPMENT_TOOLS } from './mcp-equipment';
import { INCIDENT_TOOLS } from './mcp-incidents';
import { PM_TOOLS } from './mcp-pm';
import { WO_TOOLS } from './mcp-workorders';
import { PLAN_TOOLS } from './mcp-planning';
import { MOBILE_TOOLS } from './mcp-mobile';
import { QUALITY_TOOLS } from './mcp-quality';
import { INVENTORY_TOOLS } from './mcp-inventory';

export type ToolMode = 'read' | 'preview' | 'commit';
export interface ToolDef {
  name: string;
  mode: ToolMode;
  description: string;
  permission: Permission;
  input: string;
  output: string;
  run: (db: DB, user: User, args: any) => unknown;
  summarize: (r: any) => string;
  commitAction?: ActionType[];
}
export type ToolResult<T = any> = { ok: true; data: T; callId: string } | { ok: false; error: { code: ErrorCode; message: string }; callId: string };

export interface ScopeArgs { siteIds?: string[]; customerId?: string; typeId?: EquipmentTypeId; period?: PeriodId; customFrom?: string; customTo?: string }

/** Intersect requested scope with the user's authorization; reject explicit out-of-scope requests. */
export function resolveScope(db: DB, user: User, a: ScopeArgs = {}): Scope {
  const allowed = siteScope(user, db);
  const requested = a.siteIds?.length ? a.siteIds : allowed;
  const unknown = requested.filter((s) => !db.sites.some((x) => x.id === s));
  if (unknown.length) throw new ActionError('not_found', `Unknown site ${unknown.join(', ')}.`);
  const denied = requested.filter((s) => !allowed.includes(s));
  if (denied.length) throw new ActionError('unauthorized', `${denied.map((s) => db.sites.find((x) => x.id === s)?.name).join(', ')} is outside ${user.name}'s site scope.`);
  if (a.customerId) {
    const c = db.customers.find((x) => x.id === a.customerId);
    if (!c) throw new ActionError('not_found', `Customer ${a.customerId} not found.`);
    if (user.customerScope && user.customerScope !== c.id) throw new ActionError('unauthorized', 'Customer users can only see their own records.');
    if (!c.siteIds.some((s) => allowed.includes(s))) throw new ActionError('unauthorized', `${c.name} has no equipment inside ${user.name}'s site scope.`);
  } else if (user.customerScope) {
    a = { ...a, customerId: user.customerScope };
  }
  return { siteIds: requested, customerId: a.customerId, typeId: a.typeId, period: a.period ?? 'today', customFrom: a.customFrom, customTo: a.customTo };
}

const assetGuard = (db: DB, user: User, id: string) => {
  const a = db.assets.find((x) => x.id === id);
  if (!a) throw new ActionError('not_found', `Asset ${id} not found.`);
  if (!inScope(user, db, a.siteId) || (user.customerScope && a.customerId !== user.customerScope)) throw new ActionError('unauthorized', `Asset ${id} is outside your authorized scope.`);
  return a;
};

const TOOLS: ToolDef[] = [
  { name: 'get_operations_snapshot', mode: 'read', permission: 'metrics.read', input: 'site/customer/category/as_of/date range', output: 'Snapshot counts, definitions, scoped record IDs, freshness',
    description: 'Readiness, availability, breakdowns, open jobs, PM, reviews, parts blockers, commitments and downtime for a scope.',
    run: (db, user, a: ScopeArgs) => {
      const s = resolveScope(db, user, a);
      const av = availabilityCounts(db, s);
      const pm = pmRows(db, s);
      const fleet = fleetStatus(db);
      return {
        scope: s, asOf: nowISO(), dataVersion: db.dataVersion, availability: av, readinessPct: av.pct,
        openBreakdowns: openIncidents(db, s).map((f) => f.id), openWorkOrders: woStatusCounts(db, s),
        pmDueToday: pm.filter((r) => r.state === 'Due today').map((r) => r.inst.id), pmOverdue: pm.filter((r) => r.state === 'Overdue').map((r) => r.inst.id),
        awaitingReview: awaitingReview(db, s).map((w) => w.id), partsBlocked: partsBlocked(db, s).map((w) => w.id), unassigned: unassigned(db, s).map((w) => w.id),
        awaitingRelease: awaitingRelease(db, s).map((x) => x.id), commitmentsAtRisk: commitments(db, s).filter((c) => c.state === 'Overdue' || c.state === 'At risk').map((c) => c.wo.id),
        downtimeHours: downtime(db, s).totalHours, currentDowntime: currentDowntime(db, s), roster: rosterCounts(db, s), closedInPeriod: closedInPeriod(db, s).map((w) => w.id),
        pmCompliance: pmCompliance(db, s), repairTurnaround: repairTurnaround(db, s), sites: siteSummary(db, s),
        freshness: { fleetLastSync: fleet.connection.lastSyncAt, health: fleet.connection.health, staleAssets: staleTelemetry(db, s).map((x) => x.id) },
        definitions: 'KB-MET-005 rev 1',
      };
    },
    summarize: (r) => `${r.availability.operational}/${r.availability.total} ready, ${r.openBreakdowns.length} open breakdowns, ${r.openWorkOrders.total} open jobs` },

  { name: 'list_operational_exceptions', mode: 'read', permission: 'metrics.read', input: 'filters, priority, status, page', output: 'Paginated queue, totals, supporting IDs',
    description: 'Prioritized exception queue under deterministic rules (KB-OPS-001).',
    run: (db, user, a: ScopeArgs & { priority?: string; status?: string; category?: string; page?: number; pageSize?: number }) => {
      const s = resolveScope(db, user, a);
      let rows = detectExceptions(db, s);
      if (a.priority) rows = rows.filter((e) => e.priority === a.priority);
      if (a.status) rows = rows.filter((e) => e.status === a.status);
      if (a.category) rows = rows.filter((e) => e.category === a.category);
      const size = a.pageSize ?? 10;
      const page = a.page ?? 1;
      return { total: rows.length, page, pageSize: size, items: rows.slice((page - 1) * size, page * size) as ExceptionItem[] };
    },
    summarize: (r) => `${r.total} exceptions (page ${r.page})` },

  { name: 'get_asset_summary', mode: 'read', permission: 'records.read', input: 'asset_id', output: 'Scoped asset, status, incidents, jobs and history references',
    description: 'One asset with current status, open and historical incidents, jobs, service records and downtime.',
    run: (db, user, a: { assetId: string }) => {
      const asset = assetGuard(db, user, a.assetId);
      const since = nowMs() - 60 * 24 * HOUR;
      return {
        asset, site: db.sites.find((x) => x.id === asset.siteId)?.name, customer: db.customers.find((c) => c.id === asset.customerId)?.name,
        openIncidents: db.faults.filter((f) => f.assetId === asset.id && ['Open', 'Linked to work order'].includes(f.status)),
        incidents60d: db.faults.filter((f) => f.assetId === asset.id && !['Duplicate', 'Cancelled'].includes(f.status) && ms(f.reportedAt) >= since),
        openJobs: db.workOrders.filter((w) => w.assetId === asset.id && !['Closed', 'Cancelled'].includes(w.status)),
        closedJobs: db.workOrders.filter((w) => w.assetId === asset.id && w.status === 'Closed'),
        serviceRecords: db.serviceRecords.filter((r) => r.assetId === asset.id),
        openDowntime: db.downtime.filter((d) => d.assetId === asset.id && !d.end),
        telemetry: db.telemetry.filter((t) => t.assetId === asset.id && t.kind === 'fault'),
        stale: isTelemetryStale(db, asset),
      };
    },
    summarize: (r) => `${r.asset.id} ${r.asset.availability}; ${r.openIncidents.length} open incident(s); ${r.incidents60d.length} in 60 days` },

  { name: 'get_work_order_summary', mode: 'read', permission: 'records.read', input: 'job_id', output: 'Status, owner, blocker, timeline',
    description: 'One job with status, technician, blocker, parts requests and review.',
    run: (db, user, a: { jobId: string }) => {
      const w = db.workOrders.find((x) => x.id === a.jobId);
      if (!w) throw new ActionError('not_found', `Work order ${a.jobId} not found.`);
      assetGuard(db, user, w.assetId);
      if (user.role === 'technician' && w.assignedTechnicianId !== user.technicianId) throw new ActionError('unauthorized', `${w.id} is not assigned to you.`);
      return { workOrder: w, technician: db.technicians.find((t) => t.id === w.assignedTechnicianId), partRequests: db.partRequests.filter((r) => r.workOrderId === w.id), review: db.reviews.find((r) => r.workOrderId === w.id) };
    },
    summarize: (r) => `${r.workOrder.id} ${r.workOrder.status}` },

  { name: 'get_pm_due_list', mode: 'read', permission: 'metrics.read', input: 'filters, due window', output: 'Eligible instances, due and overdue counts',
    description: 'Preventive maintenance instances by state (KB-PM-004 due/overdue rule).',
    run: (db, user, a: ScopeArgs & { windowDays?: number }) => {
      const s = resolveScope(db, user, a);
      const rows = pmRows(db, s);
      const upTo = nowMs() + (a.windowDays ?? 14) * 24 * HOUR;
      return { overdue: rows.filter((r) => r.state === 'Overdue'), dueToday: rows.filter((r) => r.state === 'Due today'), upcoming: rows.filter((r) => r.state === 'Upcoming' && ms(r.inst.dueAt) <= upTo) };
    },
    summarize: (r) => `${r.dueToday.length} due today, ${r.overdue.length} overdue, ${r.upcoming.length} upcoming` },

  { name: 'get_technician_capacity', mode: 'read', permission: 'metrics.read', input: 'site, window, required skills or job_id', output: 'Eligible technicians and constraints',
    description: 'Roster and booked workload; with a job, qualified candidates with explicit exclusion reasons.',
    run: (db, user, a: ScopeArgs & { jobId?: string }) => {
      if (a.jobId) {
        const w = db.workOrders.find((x) => x.id === a.jobId);
        if (!w) throw new ActionError('not_found', `Work order ${a.jobId} not found.`);
        assetGuard(db, user, w.assetId);
        return { job: w, candidates: candidatesFor(db, w).map((c) => ({ id: c.tech.id, name: c.tech.name, siteId: c.tech.siteId, grade: c.tech.grade, eligible: c.eligible, reasons: c.reasons, warnings: c.warnings, bookedMinutes: c.bookedMinutes, capacityMinutes: c.capacityMinutes })) };
      }
      const s = resolveScope(db, user, a);
      return { roster: rosterCounts(db, s), workload: workload(db, s).map((w) => ({ id: w.tech.id, name: w.tech.name, state: w.state, bookedMinutes: w.bookedMinutes, capacityMinutes: w.capacityMinutes, flag: w.flag })) };
    },
    summarize: (r) => (r.candidates ? `${r.candidates.filter((c: any) => c.eligible).length} eligible of ${r.candidates.length}` : `${r.roster.onShift} on shift`) },

  { name: 'get_inventory_blockers', mode: 'read', permission: 'metrics.read', input: 'filters', output: 'Linked jobs, part references, available/reserved stock',
    description: 'Jobs on hold for Parts Unavailable with requests and stock by site. Read-only: no reservation or purchase.',
    run: (db, user, a: ScopeArgs) => {
      const s = resolveScope(db, user, a);
      return partsBlocked(db, s).map((w) => ({
        workOrder: w, holdSince: holdSince(w),
        requests: db.partRequests.filter((r) => r.workOrderId === w.id).map((r) => ({ ...r, part: db.parts.find((p) => p.id === r.partId), stock: db.stock.filter((x) => x.partId === r.partId) })),
      }));
    },
    summarize: (r) => `${r.length} parts-blocked job(s)` },

  { name: 'get_pending_reviews', mode: 'read', permission: 'metrics.read', input: 'filters', output: 'Scoped review records and evidence state',
    description: 'Jobs awaiting quality review and assets awaiting authorized release. No release capability.',
    run: (db, user, a: ScopeArgs) => {
      const s = resolveScope(db, user, a);
      return { reviews: awaitingReview(db, s).map((w) => ({ workOrder: w, review: db.reviews.find((r) => r.workOrderId === w.id) })), awaitingRelease: awaitingRelease(db, s) };
    },
    summarize: (r) => `${r.reviews.length} review(s), ${r.awaitingRelease.length} awaiting release` },

  { name: 'get_service_commitment_risks', mode: 'read', permission: 'metrics.read', input: 'filters', output: 'Due timestamps, policy, status, related job',
    description: 'Demo customer commitments due within 48 h or overdue (example SLA values only).',
    run: (db, user, a: ScopeArgs) => commitments(db, resolveScope(db, user, a)),
    summarize: (r) => `${r.length} commitment(s) in window` },

  { name: 'get_fleet_sync_status', mode: 'read', permission: 'metrics.read', input: 'connection scope', output: 'Last sync, freshness, pending/failed counts',
    description: 'Simulated fleet gateway status. The real ADVEEZ / TCT system is not connected.',
    run: (db) => fleetStatus(db),
    summarize: (r) => `${r.connection.health}; ${r.failed} failed, ${r.duplicates} duplicates` },

  { name: 'get_downtime_summary', mode: 'read', permission: 'metrics.read', input: 'date range/site/customer', output: 'Interval totals, trend points, source IDs',
    description: 'Merged non-overlapping downtime, planned vs unplanned, clipped to the period.',
    run: (db, user, a: ScopeArgs) => { const s = resolveScope(db, user, a); const d = downtime(db, s); return { ...d, range: periodRange(s), records: d.records.map((r) => r.id) }; },
    summarize: (r) => `${r.totalHours.toFixed(1)} h (${r.unplannedHours.toFixed(1)} h unplanned)` },

  { name: 'search_knowledge', mode: 'read', permission: 'knowledge.read', input: 'query, equipment type', output: 'Approved current passages with revision; obsolete excluded',
    description: 'Permission-filtered retrieval over approved demo policies (simulated retrieval).',
    run: (db, user, a: { query: string; typeId?: EquipmentTypeId }) => retrieve(db, a.query, { role: user.role, equipmentType: a.typeId }),
    summarize: (r) => `${r.hits.length} passage(s)${r.excludedObsolete.length ? `, ${r.excludedObsolete.length} obsolete excluded` : ''}` },

  { name: 'preview_operational_action', mode: 'preview', permission: 'records.read', input: 'action_type, target_id, scoped parameters', output: 'Proposed changes, checks, authorization, warnings, preview ID/expiry, data version',
    description: 'Builds a persisted preview. Never executes anything.',
    run: (_db, user, a: { actionType: ActionType; target: PreviewTarget; params?: Record<string, unknown> }) => createPreview(user, a, 'MCP'),
    summarize: (r) => `${r.id} ${r.actionType} (${r.checks.every((c: any) => c.ok) ? 'ready' : 'blocked'})` },

  ...([
    ['acknowledge_exception', ['acknowledge_exception'], 'Persist an acknowledgement from a validated preview (preview ID / expected version).'],
    ['create_work_order_draft', ['create_work_order_draft'], 'Create one linked draft job from a validated preview (idempotent on the preview ID).'],
    ['submit_assignment_proposal', ['submit_assignment_proposal'], 'Submit a technician proposal for approval; never assigns directly.'],
    ['request_follow_up', ['request_follow_up'], 'Create a validated follow-up record with an in-app notification.'],
    ['execute_previewed_action', ['assign_owner', 'dismiss_exception', 'approve_assignment'], 'Commit owner assignment, dismissal or assignment approval from a validated preview.'],
  ] as [string, ActionType[], string][]).map(([name, acts, description]): ToolDef => ({
    name, mode: 'commit', permission: 'records.read', input: 'preview ID', output: 'Persisted record ID and audit receipt, or structured failure', description, commitAction: acts,
    run: (db, user, a: { previewId: string }) => {
      const pv = db.previews.find((x) => x.id === a.previewId);
      if (!pv) throw new ActionError('not_found', `Preview ${a.previewId} not found.`);
      if (!acts.includes(pv.actionType)) throw new ActionError('validation', `${name} cannot execute a ${pv.actionType} preview.`);
      return commitPreview(user, a.previewId, 'MCP');
    },
    summarize: (r) => `${r.resultRef}${r.replayed ? ' (replayed, no duplicate)' : ''}`,
  })),
];
// M02 equipment tools share the same registry, permission checks and audit trace.
TOOLS.push(...EQUIPMENT_TOOLS, ...INCIDENT_TOOLS, ...PM_TOOLS, ...WO_TOOLS, ...PLAN_TOOLS, ...MOBILE_TOOLS, ...QUALITY_TOOLS, ...INVENTORY_TOOLS, ...CUSTOMER_TOOLS, ...PORTAL_TOOLS, ...RENTAL_TOOLS, ...REPORTING_TOOLS, ...KNOWLEDGE_TOOLS, ...INTEL_TOOLS, ...AUTOMATION_TOOLS, ...INTEGRATION_TOOLS, ...ADMIN_TOOLS);

export const toolCatalog = () => TOOLS.map(({ name, mode, description, permission, input, output }) => ({ name, mode, description, permission, input, output }));

export function invoke<T = any>(user: User, name: string, args: Record<string, unknown> = {}, agent?: AgentId): ToolResult<T> {
  const tool = TOOLS.find((t) => t.name === name);
  const t0 = performance.now();
  let result: ToolResult<T>;
  let outcome: McpInvocation['outcome'] = 'ok';
  let summary = '';
  try {
    if (!tool) throw new ActionError('not_found', `Unknown tool ${name}.`);
    if (store.get().users.some((x) => x.id === user.id) && !activeAccount(store.get(), user.id)) throw new ActionError('unauthorized', 'This account is suspended or revoked.');
    if (!can(user.role, tool.permission)) throw new ActionError('unauthorized', `${ROLES[user.role].label} cannot call ${name}.`);
    if (store.get().disabledTools?.includes(name)) throw new ActionError('unauthorized', `Tool ${name} is disabled by policy.`);
    const data = tool.run(store.get(), user, args) as T;
    summary = tool.summarize(data);
    result = { ok: true, data, callId: '' };
  } catch (e) {
    const err = toActionError(e);
    outcome = err.code === 'unauthorized' ? 'denied' : err.code === 'validation' || err.code === 'not_found' ? 'invalid' : 'error';
    summary = `${err.code}: ${err.message}`;
    result = { ok: false, error: { code: err.code, message: err.message }, callId: '' };
  }
  const callId = store.meta(user, outcome === 'denied' ? 'System' : 'MCP', (d) => { // denied calls (incl. suspended accounts) must still be logged
    const id = nextId(d, 'MCP');
    d.mcpLog.push({ id, at: nowISO(), tool: name, mode: tool?.mode === 'preview' ? 'draft' : (tool?.mode ?? 'read'), actorRole: user.role, actorUserId: user.id, agent, args: redact(args), outcome, resultSummary: summary, durationMs: Math.round(performance.now() - t0) });
    if (d.mcpLog.length > 400) d.mcpLog.splice(0, d.mcpLog.length - 400);
    return id;
  });
  result.callId = callId;
  return result;
}

const redact = (a: Record<string, unknown>) => JSON.parse(JSON.stringify(a, (_k, v) => (typeof v === 'string' && v.length > 200 ? `${v.slice(0, 200)}…` : v)));
