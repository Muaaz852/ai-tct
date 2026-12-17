/**
 * M16 automation MCP tools: scoped reads of rules, runs, step traces, approvals, notifications,
 * exceptions and schedules; drafts (rule spec from text, dry run, retry review) that write nothing.
 * Activation, approval decisions and external dispatch are never reachable from MCP.
 */
import { ACTION_CATALOG, EVENT_CATALOG, PROHIBITED, runVisible, schedulePeriod, validateRule } from '../domain/automation';
import type { AutoRuleVersion, AutoStep, DB, User } from '../domain/types';
import { ActionError } from '../services/errors';
import { dryRun, notificationsFor } from '../services/automation';
import { searchApproved } from './mcp-knowledge';
import type { ToolDef } from './mcp';

const runGuard = (db: DB, user: User, id: string) => { const r = db.ruleRuns.find((x) => x.id === String(id).toUpperCase()); if (!r || !runVisible(db, user, r.siteId)) throw new ActionError('not_found', `Run ${id} not found in your scope.`); return r; };

/** Deterministic text → typed draft spec. Prohibited intents are refused with the safe alternative. */
export function draftRuleFromText(text: string): { ok: boolean; spec?: Partial<AutoRuleVersion>; refused?: string; suggestion?: string; errors: string[] } {
  const t = text.toLowerCase();
  const bad = [['release', 'release_asset'], ['purchase', 'purchase'], ['buy', 'purchase'], ['adjust stock', 'adjust_stock'], ['grant', 'grant_permission'], ['override hold', 'override_hold'], ['close', 'close_job']].find(([w]) => t.includes(w));
  if (bad && /automatic|auto|always|all/.test(t)) return { ok: false, refused: `${bad[1]}: ${PROHIBITED[bad[1]]}`, suggestion: bad[1] === 'release_asset' ? 'A review reminder to the quality reviewer (AU-04 pattern) is allowed.' : 'An internal notification to the owner is allowed.', errors: [] };
  const trigger = (/breakdown|incident/.test(t) ? 'incident.validated' : /pm|preventive/.test(t) ? 'pm.overdue' : /shortage|parts/.test(t) ? 'parts.shortage' : /signal|anomal/.test(t) ? 'signal.created' : /release/.test(t) ? 'release.pending' : /daily|every day|each morning/.test(t) ? 'schedule.tick' : undefined) as AutoRuleVersion['trigger'] | undefined;
  const role = (/supervisor/.test(t) ? 'supervisor' : /planner/.test(t) ? 'planner' : /stores|storekeeper/.test(t) ? 'storekeeper' : /quality|reviewer/.test(t) ? 'quality' : /manager/.test(t) ? 'maint_manager' : undefined) as AutoStep['toRole'];
  const steps: AutoStep[] = [];
  if (/draft|work order|job/.test(t) && trigger === 'incident.validated') steps.push({ type: 'draft_work_order' });
  if (/alert|notify|remind|tell/.test(t) || !steps.length) steps.push({ type: trigger === 'schedule.tick' ? 'summary_notice' : 'notify_internal', toRole: role });
  const spec: Partial<AutoRuleVersion> = { name: text.slice(0, 60), trigger, steps, scope: 'ALL', match: 'all', conditions: [], unknownBranch: 'manual_review', owner: role ?? 'maint_manager', module: (trigger ? EVENT_CATALOG[trigger].module : 'M16') as AutoRuleVersion['module'], ...(trigger === 'schedule.tick' ? { schedule: { time: '08:00', tz: 'Asia/Riyadh' as const } } : {}) };
  const errors = trigger ? validateRule(spec as AutoRuleVersion) : ['No supported trigger recognised; choose one from the event catalog.'];
  return { ok: !errors.length, spec, errors };
}

const ENTITY_TABLE: Record<string, (db: DB) => { id: string; siteId?: string; assetId?: string; workOrderId?: string }[]> = {
  fault: (db) => db.faults, pmInstance: (db) => db.pmInstances, intelSignal: (db) => db.intelSignals, partRequest: (db) => db.partRequests,
  workOrder: (db) => db.workOrders, commitment: (db) => db.commitmentInstances as never, asset: (db) => db.assets,
};
/** Site of a sample record for dry runs; unknown kinds resolve to nothing (treated as out of scope). */
function entitySite(db: DB, e: { kind: string; id: string }): string | undefined {
  const rec = ENTITY_TABLE[e.kind]?.(db).find((x) => x.id === String(e.id).toUpperCase());
  if (!rec) return undefined;
  const wo = rec.workOrderId ? db.workOrders.find((w) => w.id === rec.workOrderId) : undefined;
  const assetId = rec.assetId ?? wo?.assetId;
  return rec.siteId ?? (assetId ? db.assets.find((a) => a.id === assetId)?.siteId : undefined);
}

export const AUTOMATION_TOOLS: ToolDef[] = [
  { name: 'list_automation_rules', mode: 'read', permission: 'auto.view', input: 'state?', output: 'Rule versions with trigger, tier, owner, state and last run', description: 'All versions; history stays bound to its version.',
    run: (db, _u, a: { state?: string }) => db.autoRules.filter((r) => !a.state || r.state === a.state).map((r) => ({ key: `${r.id}@${r.version}`, name: r.name, trigger: r.trigger, state: r.state, owner: r.owner, tiers: r.steps.map((s) => ACTION_CATALOG[s.type]?.tier ?? 'E'), lastRun: [...db.ruleRuns].reverse().find((x) => x.ruleId === r.id && x.ruleVersion === r.version)?.state ?? null })),
    summarize: (r) => `${r.length} rule version(s)` },
  { name: 'get_rule_version', mode: 'read', permission: 'auto.view', input: 'rule_key (AU-01@1)', output: 'Full typed spec, validation and history', description: 'Exact version.',
    run: (db, _u, a: { key: string }) => { const [id, v] = String(a.key).split('@'); const r = db.autoRules.find((x) => x.id === id && x.version === Number(v)); if (!r) throw new ActionError('not_found', `Rule ${a.key} not found.`); return { ...r, validation: validateRule(r) }; }, summarize: (r) => `${r.id} v${r.version} ${r.state}` },
  { name: 'get_run_history', mode: 'read', permission: 'auto.view', input: 'rule_id?, state?', output: 'Runs in your scope with state and reason', description: 'Skipped, cancelled and suppressed runs are shown, not hidden.',
    run: (db, user, a: { ruleId?: string; state?: string }) => db.ruleRuns.filter((r) => runVisible(db, user, r.siteId) && (!a.ruleId || r.ruleId === a.ruleId) && (!a.state || r.state === a.state)).map((r) => ({ id: r.id, rule: `${r.ruleId}@${r.ruleVersion}`, event: r.eventId, state: r.state, reason: r.reason ?? null })), summarize: (r) => `${r.length} run(s)` },
  { name: 'get_step_trace', mode: 'read', permission: 'auto.view', input: 'run_id', output: 'Event, condition results, steps with receipts/errors, deliveries, approvals', description: 'Actual recorded results only.',
    run: (db, user, a: { runId: string }) => { const r = runGuard(db, user, a.runId); return { run: r, event: db.triggerEvents.find((e) => e.id === r.eventId), deliveries: db.deliveries.filter((x) => x.runId === r.id), approvals: db.approvals.filter((x) => x.runId === r.id), exceptions: db.autoExceptions.filter((x) => x.runId === r.id) }; }, summarize: (r) => `${r.run.id} ${r.run.state}` },
  { name: 'get_pending_approvals', mode: 'read', permission: 'auto.view', input: 'none', output: 'Pending proposals in your scope', description: 'Read only; decisions are made by a person in the app.',
    run: (db, user) => db.approvals.filter((x) => x.status === 'Pending' && runVisible(db, user, x.siteId)).map((x) => ({ id: x.id, summary: x.summary, requiredPerm: x.requiredPerm, expiresAt: x.expiresAt })), summarize: (r) => `${r.length} pending` },
  { name: 'get_notification_history', mode: 'read', permission: 'auto.view', input: 'none', output: 'Your in-app notifications and delivery attempts by channel', description: 'Unconfigured channels show "not sent", never a fake receipt.',
    run: (db, user) => ({ notifications: notificationsFor(db, user).slice(-20).map((n) => ({ id: n.id, title: n.title, read: n.read, acked: !!n.ackedAt, rule: n.ruleId })), deliveries: db.deliveries.filter((d) => { const r = db.ruleRuns.find((x) => x.id === d.runId); return !r || runVisible(db, user, r.siteId); }).slice(-20), channels: db.channels }), summarize: (r) => `${r.notifications.length} notification(s)` },
  { name: 'get_exception_context', mode: 'read', permission: 'auto.view', input: 'exception_id', output: 'Error class, failed step, owner, attempts and recovery options', description: 'Unknown outcomes need reconciliation before any retry.',
    run: (db, user, a: { id: string }) => { const x = db.autoExceptions.find((e) => e.id === String(a.id).toUpperCase()); if (!x || !runVisible(db, user, x.siteId)) throw new ActionError('not_found', `Exception ${a.id} not found in your scope.`); return { ...x, options: x.errorClass === 'unknown' ? ['reconcile (check provider status)', 'dead_letter'] : x.errorClass === 'conflict' ? ['review quarantined event', 'dead_letter'] : ['retry (same key, revalidated)', 'dead_letter'] }; }, summarize: (r) => `${r.id} ${r.errorClass} ${r.state}` },
  { name: 'get_automation_schedule', mode: 'read', permission: 'auto.view', input: 'none', output: 'Scheduled rules, today period key, due state and last run', description: 'Asia/Riyadh calendar.',
    run: (db) => db.autoRules.filter((r) => r.trigger === 'schedule.tick' && r.state === 'Active').map((r) => { const p = schedulePeriod(r); return { rule: r.id, time: r.schedule?.time, period: p.key, due: p.due, ranToday: db.triggerEvents.some((e) => e.source === 'scheduler' && e.externalId === p.key) }; }), summarize: (r) => `${r.length} schedule(s)` },
  { name: 'search_approved_workflow_policy', mode: 'read', permission: 'auto.view', input: 'query', output: 'Approved knowledge passages on workflow, recipients or templates', description: 'Missing or conflicting sources route to human review; no policy is generated.',
    run: (db, user, a: { query: string }) => { const r = searchApproved(db, user, { query: `${a.query} workflow policy notification escalation`, k: 3 }); return { hits: r.hits.map((h) => ({ chunkId: h.chunkId, doc: `${h.docId} rev ${h.revision}`, title: h.title })), note: r.hits.length ? 'Approved demo sources only.' : 'No approved workflow policy found; a person must decide.' }; }, summarize: (r) => `${r.hits.length} source(s)` },
  { name: 'draft_automation_rule', mode: 'read', permission: 'auto.view', input: 'text', output: 'Typed draft spec and validation, or a refusal for prohibited actions', description: 'Not saved; saving is a governed draft action.',
    run: (_db, _u, a: { text: string }) => draftRuleFromText(String(a.text ?? '')), summarize: (r) => (r.refused ? 'refused' : r.ok ? 'valid draft' : `${r.errors.length} issue(s)`) },
  { name: 'preview_dry_run', mode: 'read', permission: 'auto.view', input: 'rule_key, entity {kind,id}', output: 'Condition results and intended effects; zero side effects', description: 'Evaluates on current records without writing.',
    run: (db, user, a: { key: string; entity?: { kind: string; id: string } }) => { const [id, v] = String(a.key).split('@'); const r = db.autoRules.find((x) => x.id === id && x.version === Number(v)); if (!r) throw new ActionError('not_found', `Rule ${a.key} not found.`); if (a.entity) { const site = entitySite(db, a.entity); if (!site || !runVisible(db, user, site)) throw new ActionError('not_found', `${a.entity.kind} ${a.entity.id} not found in your scope.`); } return dryRun(db, r, { entity: a.entity as never }); }, summarize: (r) => `${r.result}; ${r.wouldDo.length} effect(s), not executed` },
  { name: 'draft_retry_review', mode: 'read', permission: 'auto.view', input: 'exception_id', output: 'Editable note for the owner explaining the failure and safe next step', description: 'Draft only.',
    run: (db, user, a: { id: string }) => { const x = db.autoExceptions.find((e) => e.id === String(a.id).toUpperCase()); if (!x || !runVisible(db, user, x.siteId)) throw new ActionError('not_found', `Exception ${a.id} not found in your scope.`); return { id: x.id, note: `${x.id} (${x.errorClass}) on run ${x.runId}: ${x.detail} Suggested: ${x.errorClass === 'unknown' ? 'reconcile with provider status before any resend' : x.errorClass === 'transient' ? 'retry once the service is available; the same key prevents duplicates' : 'correct the source or rule, then retry'}.` }; }, summarize: () => 'draft note' },
];
