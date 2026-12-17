/**
 * M16 automation engine, pure part: typed event catalog with field resolvers over canonical
 * records, allowlisted actions with tiers (prohibited actions are named and refused), rule
 * validation, condition evaluation with an explicit unknown result, domain-event derivation
 * (outbox watermark in db.autoSeen) and schedule period keys. Execution lives in services/automation.ts.
 */
import { DAY, ms, nowMs } from './clock';
import { statusOf } from './customers';
import { fingerprint } from './knowledge';
import { pmState } from './metrics';
import { inScope } from './rbac';
import { isOpen } from './workflow';
import type { AutoCondition, AutoEventType, AutoRuleVersion, DB, RecordRef, TriggerEvent, User } from './types';

type Facts = Record<string, string | number | boolean | undefined>;
const assetFacts = (db: DB, id?: string): Facts => { const a = db.assets.find((x) => x.id === id); return a ? { asset_availability: a.availability, asset_type: a.typeId, has_open_job: db.workOrders.some((w) => w.assetId === a.id && isOpen(w.status)) } : {}; };

export const EVENT_CATALOG: Record<AutoEventType, { label: string; module: string; fields: string[]; facts: (db: DB, ev: TriggerEvent) => Facts }> = {
  'incident.validated': { label: 'Breakdown incident validated (M03)', module: 'M03', fields: ['severity', 'priority', 'category', 'asset_availability', 'has_open_job'],
    facts: (db, ev) => { const f = db.faults.find((x) => x.id === ev.entity?.id); return f ? { severity: f.severity, priority: f.priority, category: f.category, ...assetFacts(db, f.assetId) } : {}; } },
  'pm.overdue': { label: 'PM occurrence overdue (M04)', module: 'M04', fields: ['has_job', 'days_overdue', 'asset_type'],
    facts: (db, ev) => { const i = db.pmInstances.find((x) => x.id === ev.entity?.id); return i ? { has_job: !!i.workOrderId, days_overdue: pmState(i) === 'Overdue' ? Math.floor((nowMs() - ms(i.dueAt)) / DAY) : 0, ...assetFacts(db, i.assetId) } : {}; } },
  'signal.created': { label: 'Equipment intelligence signal (M15)', module: 'M15', fields: ['priority', 'kind', 'status'],
    facts: (db, ev) => { const s = db.intelSignals.find((x) => x.id === ev.entity?.id); return s ? { priority: s.priority, kind: s.kind, status: s.status } : {}; } },
  'parts.shortage': { label: 'Verified parts shortage (M09)', module: 'M09', fields: ['status', 'has_job'],
    facts: (db, ev) => { const p = db.partRequests.find((x) => x.id === ev.entity?.id); return p ? { status: p.status, has_job: !!p.workOrderId } : {}; } },
  'job.submitted': { label: 'Job submitted for review (M05/M07)', module: 'M05', fields: ['type', 'priority'],
    facts: (db, ev) => { const w = db.workOrders.find((x) => x.id === ev.entity?.id); return w ? { type: w.type, priority: w.priority } : {}; } },
  'release.pending': { label: 'Asset awaiting authorized release (M08)', module: 'M08', fields: ['asset_availability', 'asset_type'],
    facts: (db, ev) => assetFacts(db, ev.entity?.id) },
  'commitment.at_risk': { label: 'Customer commitment at risk (M10)', module: 'M10', fields: ['status', 'customer'],
    facts: (db, ev) => { const c = db.commitmentInstances.find((x) => x.id === ev.entity?.id); return c ? { status: statusOf(db, c), customer: c.customerId } : {}; } },
  'customer.report_received': { label: 'Customer report received (M11, simulated gateway)', module: 'M11', fields: ['request_type', 'customer'],
    facts: (_db, ev) => ({ request_type: ev.payload.requestType as string | undefined, customer: ev.payload.customerId as string | undefined }) },
  'ingestion.failed': { label: 'Fleet ingestion failed (M17, simulated)', module: 'M17', fields: ['connector', 'error'],
    facts: (_db, ev) => ({ connector: ev.payload.connector as string | undefined, error: ev.payload.error as string | undefined }) },
  'schedule.tick': { label: 'Scheduled period reached', module: 'M16', fields: ['period'], facts: (_db, ev) => ({ period: ev.payload.period as string | undefined }) },
  'notification.created': { label: 'Notification created by a rule', module: 'M16', fields: ['severity'], facts: (_db, ev) => ({ severity: ev.payload.severity as string | undefined }) },
};

export const ACTION_CATALOG: Record<string, { tier: 'A' | 'B' | 'C' | 'D'; label: string }> = {
  summary_notice: { tier: 'A', label: 'Read-only summary to a role (in-app)' },
  draft_work_order: { tier: 'B', label: 'Unique corrective job draft via M05 (draft only)' },
  notify_internal: { tier: 'C', label: 'Internal in-app notification to an eligible role in scope' },
  notify_external: { tier: 'C', label: 'External message (only through a configured channel)' },
  propose_investigation: { tier: 'D', label: 'Propose an M15 investigation case (human approval)' },
};
/** Tier E: never automatable. Named so a request for them is refused with a reason. */
export const PROHIBITED: Record<string, string> = {
  release_asset: 'Technical release stays a human M08 decision.', override_hold: 'Equipment holds are cleared only by authorized people.',
  adjust_stock: 'Stock adjustments are human-only in M09.', purchase: 'No real procurement or financial commitment.',
  grant_permission: 'Permissions are granted only in M18.', change_pm_interval: 'Approved service intervals change only through M04 policy review.',
  close_job: 'Closure needs review and release.', accept_commercial: 'Commercial or legal acceptance is out of scope.',
};
export const MAX_DEPTH = 2;

export function validateRule(r: Pick<AutoRuleVersion, 'trigger' | 'conditions' | 'steps' | 'owner' | 'scope' | 'unknownBranch' | 'schedule' | 'name'>) {
  const errors: string[] = [];
  const cat = EVENT_CATALOG[r.trigger];
  if (!cat) errors.push(`Unknown trigger "${r.trigger}".`);
  if (!r.name || r.name.trim().length < 4) errors.push('Name is required.');
  if (!r.owner) errors.push('An owner role is required.');
  if (r.scope !== 'ALL' && !r.scope.length) errors.push('Choose at least one site, or all sites.');
  if (!r.unknownBranch) errors.push('Choose what happens when a condition is unknown (skip or manual review).');
  if (!r.steps.length) errors.push('Add at least one action.');
  for (const s of r.steps) {
    if (PROHIBITED[s.type]) errors.push(`"${s.type}" is prohibited for automation: ${PROHIBITED[s.type]}`);
    else if (!ACTION_CATALOG[s.type]) errors.push(`"${s.type}" is not a supported action.`);
    if ((s.type === 'notify_internal' || s.type === 'summary_notice') && !s.toRole) errors.push(`${s.type} needs a recipient role.`);
    if (s.type === 'notify_external' && !s.channel) errors.push('notify_external needs a channel.');
  }
  for (const c of r.conditions) if (cat && !cat.fields.includes(c.field)) errors.push(`Field "${c.field}" is not available for ${cat.label}.`);
  if (r.trigger === 'schedule.tick' && !/^\d{2}:\d{2}$/.test(r.schedule?.time ?? '')) errors.push('Scheduled rules need a time (HH:MM, Asia/Riyadh).');
  return errors;
}

const cmp = (c: AutoCondition, v: Facts[string]): 'true' | 'false' | 'unknown' => {
  if (v === undefined || v === null) return 'unknown';
  switch (c.op) {
    case 'eq': return String(v) === String(c.value) ? 'true' : 'false';
    case 'neq': return String(v) !== String(c.value) ? 'true' : 'false';
    case 'in': return (c.value as string[]).map(String).includes(String(v)) ? 'true' : 'false';
    case 'gte': return Number(v) >= Number(c.value) ? 'true' : 'false';
    case 'lte': return Number(v) <= Number(c.value) ? 'true' : 'false';
    case 'is_true': return v === true ? 'true' : 'false';
    case 'is_false': return v === false ? 'true' : 'false';
  }
};
export const condText = (c: AutoCondition) => `${c.field} ${c.op.replace('_', ' ')}${c.value !== undefined ? ` ${Array.isArray(c.value) ? c.value.join('/') : c.value}` : ''}`;

/** Evaluate from current canonical facts. Unknown never guesses: it is reported and routed by the rule's unknown branch. */
export function evaluateConditions(db: DB, r: AutoRuleVersion, ev: TriggerEvent) {
  const facts = EVENT_CATALOG[r.trigger].facts(db, ev);
  const rows = r.conditions.map((c) => ({ text: `${condText(c)} (actual: ${facts[c.field] ?? 'unknown'})`, result: cmp(c, facts[c.field]) }));
  const rs = rows.map((x) => x.result);
  const result: 'true' | 'false' | 'unknown' = !rows.length ? 'true'
    : r.match === 'all' ? (rs.includes('false') ? 'false' : rs.includes('unknown') ? 'unknown' : 'true')
    : (rs.includes('true') ? 'true' : rs.includes('unknown') ? 'unknown' : 'false');
  return { result, rows, facts };
}

export const ruleInScope = (r: AutoRuleVersion, siteId?: string) => r.scope === 'ALL' || !siteId || r.scope.includes(siteId);
export const eventHash = (payload: TriggerEvent['payload'], entity?: RecordRef) => fingerprint(JSON.stringify({ payload, entity: entity ?? null }));

/** Domain facts that become events. Keys are stable, so each fact produces one event ever. */
export function domainFacts(d: DB): { key: string; type: AutoEventType; entity: RecordRef; siteId?: string }[] {
  const out: { key: string; type: AutoEventType; entity: RecordRef; siteId?: string }[] = [];
  const siteOfAsset = (id: string) => d.assets.find((a) => a.id === id)?.siteId;
  for (const f of d.faults) if (f.triagedAt && ['Open', 'Linked to work order'].includes(f.status)) out.push({ key: `incident.validated:${f.id}`, type: 'incident.validated', entity: { kind: 'fault', id: f.id }, siteId: f.siteId });
  for (const i of d.pmInstances) if (i.status === 'Scheduled' && pmState(i, d.clockMs) === 'Overdue') out.push({ key: `pm.overdue:${i.id}:${i.dueAt}`, type: 'pm.overdue', entity: { kind: 'pmInstance', id: i.id }, siteId: siteOfAsset(i.assetId) });
  for (const s of d.intelSignals ?? []) out.push({ key: `signal.created:${s.id}`, type: 'signal.created', entity: { kind: 'intelSignal', id: s.id }, siteId: s.siteId });
  for (const p of d.partRequests) if (p.status === 'Short') out.push({ key: `parts.shortage:${p.id}`, type: 'parts.shortage', entity: { kind: 'partRequest', id: p.id }, siteId: p.siteId });
  for (const w of d.workOrders) if (w.status === 'Awaiting Review') out.push({ key: `job.submitted:${w.id}:${w.version}`, type: 'job.submitted', entity: { kind: 'workOrder', id: w.id }, siteId: w.siteId });
  for (const a of d.assets) if (a.availability === 'Awaiting Authorized Release') out.push({ key: `release.pending:${a.id}:${d.releases.filter((r) => r.assetId === a.id).length}`, type: 'release.pending', entity: { kind: 'asset', id: a.id }, siteId: a.siteId });
  for (const c of d.commitmentInstances ?? []) { const st = statusOf(d, c, d.clockMs); if (st === 'At Risk' || st === 'Overdue') out.push({ key: `commitment.at_risk:${c.id}:${st}`, type: 'commitment.at_risk', entity: { kind: 'commitment', id: c.id }, siteId: c.siteId }); }
  return out;
}

/** Outbox: queue an event for each new domain fact. Runs inside every commit; idempotent by key. */
export function deriveEvents(d: DB) {
  if (!d.autoSeen) return;
  const seen = new Set(d.autoSeen);
  for (const f of domainFacts(d)) {
    if (seen.has(f.key)) continue;
    seen.add(f.key); d.autoSeen.push(f.key);
    const at = new Date(d.clockMs).toISOString();
    const payload = { key: f.key };
    d.counters.EVT = (d.counters.EVT ?? 0) + 1;
    d.triggerEvents.push({ id: `EVT-${String(d.counters.EVT).padStart(4, '0')}`, source: 'domain-outbox', externalId: f.key, revision: 1, type: f.type, entity: f.entity, siteId: f.siteId, payload, hash: eventHash(payload, f.entity), occurredAt: at, receivedAt: at, status: 'Queued', lineage: { depth: 0 } });
  }
}

/** Daily period key in Riyadh time; due once the local time has passed. */
export function schedulePeriod(r: AutoRuleVersion, at = nowMs()) {
  const local = new Date(at + 3 * 3600e3);
  const day = local.toISOString().slice(0, 10);
  const [h, m] = (r.schedule?.time ?? '00:00').split(':').map(Number);
  const due = local.getUTCHours() * 60 + local.getUTCMinutes() >= h * 60 + m;
  return { key: `${r.id}@${r.version}:${day}`, day, due };
}

export const runVisible = (db: DB, user: User, siteId?: string) => !siteId || inScope(user, db, siteId);
