/**
 * M16 automation engine, execution part. Events (domain outbox or simulated external sources)
 * are deduped by source + external id + revision; each active rule version in scope gets one run
 * per event (unique key). Steps go through the owning domain services: job drafts through M05
 * previews under a scoped service identity, investigation proposals wait for a human approval that
 * re-previews and revalidates, notifications only to eligible recipients, external channels only
 * if configured. Failures are classified; transient ones retry boundedly with the same logical key.
 */
import { ms, nowISO, nowMs } from '../domain/clock';
import { ACTION_CATALOG, EVENT_CATALOG, eventHash, evaluateConditions, MAX_DEPTH, PROHIBITED, ruleInScope, schedulePeriod, validateRule } from '../domain/automation';
import { pmState } from '../domain/metrics';
import { can, inScope, type Permission, activeAccount } from '../domain/rbac';
import { isOpen } from '../domain/workflow';
import type { ActionPreviewRecord, ActionType, ApprovalRequest, AuditEntry, AutoException, AutoRuleVersion, DB, DeliveryAttempt, Notification, RuleRun, StepExec, TriggerEvent, User } from '../domain/types';
import { nextId, store } from '../data/store';
import { ActionError, toActionError } from './errors';
import { commitPreview, createPreview, targetVersion, type Receipt } from './operations';

const pad = (n: number, w = 4) => String(n).padStart(w, '0');
export const svcUser = (r: AutoRuleVersion): User => ({ id: 'SVC-AUTO', name: 'Automation service', role: 'supervisor', siteScope: r.scope === 'ALL' ? 'all' : r.scope, title: `Service identity for ${r.id} v${r.version}` });
const SYS: Pick<User, 'id' | 'role'> = { id: 'SVC-AUTO', role: 'admin' };
const nid = (d: DB) => { d.counters.N = Math.max(d.counters.N ?? 0, d.notifications.length); return nextId(d, 'N'); };
const ruleKey = (r: AutoRuleVersion) => `${r.id}@${r.version}`;
export { ruleByKey } from './automation-rules';

/** Final run state from per-step states: never "Succeeded" when a required step failed. */
export function runState(steps: StepExec[]): RuleRun['state'] {
  const ok = steps.filter((s) => ['Succeeded', 'Skipped'].includes(s.status)).length;
  if (steps.some((s) => s.status === 'Awaiting approval')) return 'Awaiting approval';
  const bad = steps.filter((s) => ['Failed', 'Unknown outcome', 'Blocked', 'Rejected', 'Expired', 'Not sent'].includes(s.status)).length;
  if (!bad) return 'Succeeded';
  return ok ? 'Partially succeeded' : 'Failed';
}

// ---------------- step execution ----------------
type Pending = { notifications: Notification[]; deliveries: Omit<DeliveryAttempt, 'id'>[]; approvals: Omit<ApprovalRequest, 'id'>[]; exceptions: Omit<AutoException, 'id'>[]; events: Omit<TriggerEvent, 'id'>[] };
const nowIso = () => nowISO();

function recipients(db: DB, role: string, siteId?: string, ruleId?: string) {
  return db.users.filter((u) => u.role === role && activeAccount(db, u.id) && (!siteId || inScope(u, db, siteId)) && !db.notificationPrefs?.find((p) => p.userId === u.id)?.muted.includes(ruleId ?? ''));
}

function summary(db: DB, siteIds: string[] | 'ALL') {
  const inS = (s?: string) => siteIds === 'ALL' || (!!s && siteIds.includes(s));
  const open = db.workOrders.filter((w) => isOpen(w.status) && inS(w.siteId)).length;
  const overdue = db.pmInstances.filter((i) => i.status === 'Scheduled' && pmState(i) === 'Overdue' && inS(db.assets.find((a) => a.id === i.assetId)?.siteId)).length;
  const sig = db.intelSignals.filter((s) => ['Open', 'Acknowledged', 'Investigating'].includes(s.status) && inS(s.siteId)).length;
  const apr = db.approvals.filter((a) => a.status === 'Pending' && inS(a.siteId)).length;
  return `Daily maintenance briefing (demo): ${open} open jobs, ${overdue} overdue PM, ${sig} live intelligence signals, ${apr} automation approvals pending. Figures from current records.`;
}

function draftJob(db: DB, rule: AutoRuleVersion, ev: TriggerEvent, step: StepExec) {
  const f = db.faults.find((x) => x.id === ev.entity?.id);
  if (!f) { Object.assign(step, { status: 'Failed', error: 'Source incident not found.', errorClass: 'validation' }); return; }
  const open = db.workOrders.find((w) => w.assetId === f.assetId && isOpen(w.status));
  if (open || f.workOrderId) { Object.assign(step, { status: 'Skipped', note: `Equivalent job ${open?.id ?? f.workOrderId} already exists; linked for review instead of a duplicate.`, receipt: open?.id ?? f.workOrderId }); return; }
  const svc = svcUser(rule);
  for (let i = 1; i <= rule.maxAttempts; i++) {
    step.attempts = i;
    try {
      const pv = createPreview(svc, { actionType: 'wo_create_draft', target: { kind: 'new', id: 'workOrder' } as ActionPreviewRecord['target'], params: { assetId: f.assetId, type: 'Corrective', source: 'Incident', faultId: f.id, priority: f.severity === 'Critical' ? 'P1' : 'P2', title: `Corrective draft for ${f.id} on ${f.assetId}`, scope: `Drafted by rule ${ruleKey(rule)} from validated incident ${f.id}: ${f.symptom}`, estimatedHours: 2, aiDrafted: false } }, 'Automation');
      const r = commitPreview(svc, pv.id, 'Automation');
      Object.assign(step, { status: 'Succeeded', receipt: r.resultRef, note: r.message, error: undefined, errorClass: undefined });
      return;
    } catch (e) {
      const err = toActionError(e);
      if (err.code === 'duplicate_action') { Object.assign(step, { status: 'Skipped', note: err.message }); return; }
      const cls: AutoException['errorClass'] = err.code === 'connector_unavailable' ? 'transient' : err.code === 'unauthorized' ? 'permission' : err.code === 'stale_snapshot' ? 'conflict' : 'validation';
      Object.assign(step, { status: 'Failed', error: err.message, errorClass: cls });
      if (cls !== 'transient') return; // only transient failures are retried, with the same logical key
    }
  }
}

function execStep(db: DB, rule: AutoRuleVersion, ev: TriggerEvent, order: number, runId: string, p: Pending): StepExec {
  const def = rule.steps[order];
  const step: StepExec = { order, type: def.type, tier: PROHIBITED[def.type] ? 'E' : ACTION_CATALOG[def.type]?.tier ?? 'E', status: 'Failed', attempts: 1 };
  if (step.tier === 'E') return { ...step, status: 'Blocked', error: PROHIBITED[def.type] ?? 'Unsupported action', errorClass: 'validation' };
  const entity = ev.entity?.id ?? ev.externalId;
  if (def.type === 'notify_internal' || def.type === 'summary_notice') {
    const to = recipients(db, def.toRole!, ev.siteId, rule.id);
    if (!to.length) return { ...step, status: 'Failed', error: `No eligible ${def.toRole} in scope${ev.siteId ? ` for ${ev.siteId}` : ''} (or all muted this rule).`, errorClass: 'validation' };
    const key = `auto:${rule.id}:${entity}`;
    const recent = db.notifications.find((n) => n.dedupeKey.startsWith(`${key}:`) && nowMs() - ms(n.at) < rule.cooldownMinutes * 60_000);
    if (recent) return { ...step, status: 'Skipped', note: `Cooldown: ${recent.id} sent ${Math.round((nowMs() - ms(recent.at)) / 60_000)} min ago.` };
    const body = def.type === 'summary_notice' ? summary(db, rule.scope) : `${EVENT_CATALOG[ev.type].label}: ${entity}. ${def.template ?? 'Review the source record.'} Rule ${ruleKey(rule)} (demo).`;
    const n: Notification = { id: '', at: nowIso(), toRole: def.toRole!, toSiteId: ev.siteId, title: `${rule.name}${ev.entity ? `: ${ev.entity.id}` : ''}`, body, severity: ev.type === 'incident.validated' ? 'warning' : 'info', link: ev.entity, ruleId: rule.id, read: false, dedupeKey: `${key}:${runId}:${order}` };
    p.notifications.push(n);
    p.deliveries.push({ runId, channel: 'In-app', recipient: `${def.toRole} (${to.map((u) => u.name).join(', ')})`, status: 'Delivered (in-app)', at: nowIso() });
    p.events.push({ source: 'automation', externalId: `${runId}:${order}`, revision: 1, type: 'notification.created', siteId: ev.siteId, payload: { severity: n.severity }, hash: '', occurredAt: nowIso(), receivedAt: nowIso(), status: 'Queued', lineage: { originRuleId: rule.id, depth: ev.lineage.depth + 1 } });
    return { ...step, status: 'Succeeded', receipt: `in-app to ${to.length} ${def.toRole}` };
  }
  if (def.type === 'notify_external') {
    const ch = db.channels.find((c) => c.channel === def.channel);
    if (!ch || ch.state === 'Not configured') { p.deliveries.push({ runId, channel: def.channel!, recipient: 'customer contact (resolved by policy)', status: 'Not sent (channel not configured)', at: nowIso() }); return { ...step, status: 'Not sent', note: `${def.channel} is not configured; nothing was sent and no receipt exists.` }; }
    p.deliveries.push({ runId, channel: ch.channel, recipient: 'customer contact (sandbox)', status: 'Unknown (awaiting provider status)', at: nowIso() });
    p.exceptions.push({ runId, stepOrder: order, errorClass: 'unknown', detail: `${ch.channel} sandbox accepted the request without a delivery receipt. Check provider status before any resend.`, ownerRole: 'admin', siteId: ev.siteId, state: 'Open', attempts: 1, at: nowIso() });
    return { ...step, status: 'Unknown outcome', errorClass: 'unknown', note: 'Awaiting provider status; not retried blindly.' };
  }
  if (def.type === 'draft_work_order') { draftJob(db, rule, ev, step); if (step.status === 'Failed') p.exceptions.push({ runId, stepOrder: order, errorClass: step.errorClass ?? 'validation', detail: step.error ?? 'failed', ownerRole: rule.owner ?? 'maint_manager', siteId: ev.siteId, state: step.errorClass === 'transient' ? 'Dead-letter' : 'Open', attempts: step.attempts, at: nowIso() }); return step; }
  if (def.type === 'propose_investigation') {
    const s = db.intelSignals.find((x) => x.id === ev.entity?.id);
    const owner = recipients(db, 'supervisor', s?.siteId)[0];
    if (!s || !owner) return { ...step, status: 'Failed', error: s ? 'No supervisor in scope to own the case.' : 'Signal not found.', errorClass: 'validation' };
    if (s.caseId) return { ...step, status: 'Skipped', note: `${s.id} already has case ${s.caseId}.` };
    const proposal = { actionType: 'intel_case' as ActionType, target: { kind: 'intelSignal' as const, id: s.id }, params: { ownerUserId: owner.id, notes: `Proposed by rule ${ruleKey(rule)}: ${s.summary}` } };
    p.approvals.push({ runId, stepOrder: order, proposal, targetVersion: targetVersion(db, proposal.target, proposal.actionType), summary: `Open an investigation case for ${s.id} on ${s.assetId}, owned by ${owner.name}.`, siteId: s.siteId, requiredPerm: 'intel.review', createdAt: nowIso(), expiresAt: new Date(nowMs() + 24 * 3600e3).toISOString(), status: 'Pending' });
    return { ...step, status: 'Awaiting approval', note: `Needs a person with intel.review at ${s.siteId}.` };
  }
  return { ...step, status: 'Blocked', error: 'Unsupported action', errorClass: 'validation' };
}

function persist(run: RuleRun, p: Pending, evId?: string) {
  store.transact(SYS, 'Automation', (d, audit) => {
    for (const n of p.notifications) d.notifications.push({ ...n, id: nid(d) });
    for (const x of p.deliveries) d.deliveries.push({ ...x, id: nextId(d, 'DLV') });
    for (const x of p.approvals) d.approvals.push({ ...x, id: nextId(d, 'APR') });
    for (const x of p.exceptions) d.autoExceptions.push({ ...x, id: nextId(d, 'AEX') });
    for (const x of p.events) d.triggerEvents.push({ ...x, id: nextId(d, 'EVT'), hash: eventHash(x.payload) });
    d.ruleRuns.push(run);
    if (evId) { const e = d.triggerEvents.find((x) => x.id === evId); if (e) e.status = 'Processed'; }
    audit({ action: `Automation run ${run.state.toLowerCase()}`, entity: 'autoRun', entityId: run.id, detail: `${run.ruleId} v${run.ruleVersion} on ${run.eventId}${run.reason ? `: ${run.reason}` : ''}`, outcome: run.state === 'Failed' ? 'failed' : 'success' });
  });
}

/** Process one queued event against every matching rule version. Idempotent per rule version + event. */
export function processEvent(eventId: string): RuleRun[] {
  const out: RuleRun[] = [];
  const ev0 = store.get().triggerEvents.find((e) => e.id === eventId);
  if (!ev0 || ev0.status === 'Quarantined') return out;
  const rules = store.get().autoRules.filter((r) => r.trigger === ev0.type && ['Active', 'Paused'].includes(r.state) && ruleInScope(r, ev0.siteId) && (ev0.type !== 'schedule.tick' || ev0.payload.ruleId === r.id));
  for (const rule of rules) {
    const db = store.get();
    const ev = db.triggerEvents.find((e) => e.id === eventId)!;
    const dedupeKey = `${ruleKey(rule)}|${ev.source}:${ev.externalId}#${ev.revision}`;
    if (db.ruleRuns.some((r) => r.dedupeKey === dedupeKey)) continue;
    const run: RuleRun = { id: `ARN-${pad(db.ruleRuns.length + 1)}`, ruleId: rule.id, ruleVersion: rule.version, eventId, dedupeKey, siteId: ev.siteId, state: 'Skipped', conditions: [], steps: [], startedAt: nowIso(), correlationId: `cor-${eventId}` };
    const p: Pending = { notifications: [], deliveries: [], approvals: [], exceptions: [], events: [] };
    if (rule.state === 'Paused') Object.assign(run, { state: 'Cancelled', reason: 'Rule was paused before this event was processed; no action taken.' });
    else if (ev.lineage.depth > MAX_DEPTH) Object.assign(run, { state: 'Suppressed (loop guard)', reason: `Event lineage depth ${ev.lineage.depth} exceeds ${MAX_DEPTH} (origin ${ev.lineage.originRuleId}).` });
    else {
      const c = evaluateConditions(db, rule, ev);
      run.conditions = c.rows;
      if (c.result === 'false') run.reason = 'Conditions not met.';
      else if (c.result === 'unknown') {
        if (rule.unknownBranch === 'manual_review') { Object.assign(run, { state: 'Manual review', reason: 'A condition could not be evaluated; routed to the rule owner.' }); p.exceptions.push({ runId: run.id, stepOrder: -1, errorClass: 'validation', detail: 'Unknown condition value; nothing was guessed.', ownerRole: rule.owner ?? 'maint_manager', siteId: ev.siteId, state: 'Open', attempts: 0, at: nowIso() }); }
        else run.reason = 'A condition was unknown; the rule skips on unknown.';
      } else {
        for (let i = 0; i < rule.steps.length; i++) run.steps.push(execStep(store.get(), rule, ev, i, run.id, p));
        run.state = runState(run.steps);
      }
    }
    run.endedAt = nowIso();
    persist(run, p);
    out.push(run);
  }
  if (store.get().triggerEvents.find((e) => e.id === eventId)?.status === 'Queued') store.meta(SYS, 'Automation', (d) => { const e = d.triggerEvents.find((x) => x.id === eventId); if (e) e.status = 'Processed'; });
  return out;
}

let draining = false;
/** Process queued events (domain outbox and rule-emitted). Bounded so a loop can never spin. */
export function drain() {
  if (draining) return;
  draining = true;
  try {
    for (let i = 0; i < 100; i++) {
      const next = store.get().triggerEvents.find((e) => e.status === 'Queued');
      if (!next) break;
      processEvent(next.id);
    }
  } finally { draining = false; }
}
let installed: (() => void) | undefined;
/** Turn the engine on (the app does this at start; tests opt in). */
export function installAutomation() { if (!installed) installed = store.onCommit(drain) as () => void; drain(); return () => { installed?.(); installed = undefined; }; }

/** External (simulated) events: dedupe by source + external id + revision; same id with a different payload is quarantined. */
export function ingestEvent(actor: Pick<User, 'id' | 'role'>, input: { source: string; externalId: string; revision?: number; type: TriggerEvent['type']; entity?: TriggerEvent['entity']; siteId?: string; payload: TriggerEvent['payload'] }) {
  const db = store.get();
  const rev = input.revision ?? 1;
  const hash = eventHash(input.payload, input.entity);
  const prior = db.triggerEvents.find((e) => e.source === input.source && e.externalId === input.externalId && e.revision === rev && e.status !== 'Quarantined');
  if (prior && prior.hash === hash) return { event: prior, runs: db.ruleRuns.filter((r) => r.eventId === prior.id), replayed: true, quarantined: false };
  const id = store.meta(actor, 'Integration', (d, audit) => {
    const eid = nextId(d, 'EVT');
    d.triggerEvents.push({ id: eid, source: input.source, externalId: input.externalId, revision: rev, type: input.type, entity: input.entity, siteId: input.siteId, payload: input.payload, hash, occurredAt: nowIso(), receivedAt: nowIso(), status: prior ? 'Quarantined' : 'Queued', lineage: { depth: 0 }, synthetic: true });
    if (prior) d.autoExceptions.push({ id: nextId(d, 'AEX'), runId: '—', stepOrder: -1, errorClass: 'conflict', detail: `${input.source} event ${input.externalId} rev ${rev} arrived again with a different payload; quarantined for review (first: ${prior.id}).`, ownerRole: 'admin', siteId: input.siteId, state: 'Open', attempts: 0, at: nowIso() });
    audit({ action: prior ? 'Trigger event quarantined' : 'Trigger event received', entity: 'autoRun', entityId: eid, detail: `${input.source}:${input.externalId}`, outcome: prior ? 'failed' : 'success' });
    return eid;
  });
  if (prior) return { event: store.get().triggerEvents.find((e) => e.id === id)!, runs: [], replayed: false, quarantined: true };
  const runs = processEvent(id);
  drain();
  return { event: store.get().triggerEvents.find((e) => e.id === id)!, runs, replayed: false, quarantined: false };
}

/** Emit due schedule ticks. Period key = rule@version + local day, so a replay never duplicates. */
export function runDueSchedules(actor: Pick<User, 'id' | 'role'>, opts: { ruleId?: string } = {}) {
  return store.get().autoRules.filter((r) => r.trigger === 'schedule.tick' && r.state === 'Active' && (!opts.ruleId || r.id === opts.ruleId)).map((r) => {
    const per = schedulePeriod(r);
    if (!per.due) return { rule: r.id, period: per.key, result: 'not due' as const };
    const res = ingestEvent(actor, { source: 'scheduler', externalId: per.key, type: 'schedule.tick', payload: { period: per.day, ruleId: r.id } });
    return { rule: r.id, period: per.key, result: res.replayed ? 'already ran' as const : 'ran' as const, runs: res.runs };
  });
}

/** Dry run: evaluates conditions on a sample event and lists intended effects. Writes nothing. */
export function dryRun(db: DB, rule: Pick<AutoRuleVersion, 'trigger' | 'conditions' | 'steps' | 'match' | 'name' | 'owner' | 'scope' | 'unknownBranch' | 'schedule'>, sample: Partial<TriggerEvent>) {
  const ev: TriggerEvent = { id: 'DRY', source: 'dry-run', externalId: 'sample', revision: 1, type: rule.trigger, payload: {}, hash: '', occurredAt: nowIso(), receivedAt: nowIso(), status: 'Queued', lineage: { depth: 0 }, ...sample };
  const r = { id: 'DRAFT', version: 0, module: 'M16', cooldownMinutes: 0, maxAttempts: 1, state: 'Draft', draftedBy: '', history: [], ...rule } as AutoRuleVersion;
  const c = evaluateConditions(db, r, ev);
  return { errors: validateRule(r), result: c.result, conditions: c.rows, wouldDo: c.result === 'true' ? r.steps.map((s) => `${ACTION_CATALOG[s.type]?.label ?? s.type}${s.toRole ? ` → ${s.toRole}` : ''}${s.channel ? ` via ${s.channel}` : ''} (not executed: dry run)`) : [], sideEffects: 0 };
}

// ---------------- approvals, exceptions, notifications ----------------
function updateRun(d: DB, runId: string, order: number, patch: Partial<StepExec>) {
  const run = d.ruleRuns.find((r) => r.id === runId);
  const st = run?.steps.find((s) => s.order === order);
  if (run && st) { Object.assign(st, patch); run.state = runState(run.steps); }
}

/** A person decides an automation proposal. Approve re-previews the exact domain action and revalidates it; model or MCP callers are refused. */
export function decideApproval(user: User, id: string, decision: 'approve' | 'reject', reason: string, via: AuditEntry['via'] = 'UI'): { status: ApprovalRequest['status']; receipt?: Receipt } {
  if (via !== 'UI') throw new ActionError('unauthorized', 'Automation approvals need a signed-in person in the app; an agent or tool cannot confirm them.');
  const db = store.get();
  const a = db.approvals.find((x) => x.id === id);
  if (!a || (a.siteId && !inScope(user, db, a.siteId))) throw new ActionError('not_found', `Approval ${id} not found in your scope.`);
  if (a.status !== 'Pending') throw new ActionError('validation', `Approval ${id} is ${a.status.toLowerCase()}; it can be decided once.`);
  if (!can(user.role, a.requiredPerm as Permission)) throw new ActionError('unauthorized', `This proposal needs ${a.requiredPerm}; your role does not have it.`);
  const mark = (status: ApprovalRequest['status'], step: Partial<StepExec>, receipt?: string) => store.transact(user, via, (d, audit) => {
    const x = d.approvals.find((y) => y.id === id)!;
    Object.assign(x, { status, decidedBy: user.id, decidedAt: nowIso(), reason, receipt });
    updateRun(d, x.runId, x.stepOrder, step);
    audit({ action: `Automation proposal ${status.toLowerCase()}`, entity: 'autoApproval', entityId: id, detail: `${a.summary}${reason ? ` · ${reason}` : ''}`, outcome: status === 'Approved' ? 'success' : 'failed' });
  });
  if (ms(a.expiresAt) < nowMs()) { mark('Expired', { status: 'Expired', note: 'Expired before a decision; nothing changed.' }); throw new ActionError('expired', `Approval ${id} expired. Nothing was changed.`); }
  if (decision === 'reject') { if (reason.trim().length < 5) throw new ActionError('validation', 'A reason is required to reject.'); mark('Rejected', { status: 'Rejected', note: `Rejected by ${user.name}: ${reason}` }); return { status: 'Rejected' }; }
  if (targetVersion(db, a.proposal.target as ActionPreviewRecord['target'], a.proposal.actionType) !== a.targetVersion) { mark('Conflict', { status: 'Failed', errorClass: 'conflict', error: 'The target changed after the proposal; a fresh proposal is needed.' }); throw new ActionError('stale_snapshot', 'The target changed since this proposal was made. Nothing was changed; review the current record.'); }
  const pv = createPreview(user, { actionType: a.proposal.actionType, target: a.proposal.target as ActionPreviewRecord['target'], params: a.proposal.params }, 'UI');
  const receipt = commitPreview(user, pv.id, 'UI');
  mark('Approved', { status: 'Succeeded', receipt: receipt.resultRef, note: `Approved by ${user.name}: ${receipt.message}` }, receipt.resultRef);
  return { status: 'Approved', receipt };
}

/** Retry (same logical key, revalidated), reconcile an unknown outcome by provider status, or dead-letter. */
export function resolveException(user: User, id: string, op: 'retry' | 'reconcile' | 'dead_letter', reason: string) {
  const db = store.get();
  const x = db.autoExceptions.find((e) => e.id === id);
  if (!x || (x.siteId && !inScope(user, db, x.siteId))) throw new ActionError('not_found', `Exception ${id} not found in your scope.`);
  if (!can(user.role, 'auto.admin') && user.role !== x.ownerRole) throw new ActionError('unauthorized', 'Only the owner or an automation administrator can resolve this.');
  if (x.state === 'Resolved') throw new ActionError('validation', `${id} is already resolved.`);
  if (reason.trim().length < 5) throw new ActionError('validation', 'A reason is required.');
  const save = (patch: Partial<AutoException>, step?: Partial<StepExec>, dl?: Partial<DeliveryAttempt>) => store.transact(user, 'UI', (d, audit) => {
    const e = d.autoExceptions.find((y) => y.id === id)!; Object.assign(e, patch);
    if (step) updateRun(d, e.runId, e.stepOrder, step);
    if (dl) { const del = [...d.deliveries].reverse().find((y) => y.runId === e.runId && y.status.startsWith('Unknown')); if (del) Object.assign(del, dl); }
    audit({ action: `Automation exception ${op.replace('_', ' ')}`, entity: 'autoException', entityId: id, detail: `${reason} → ${e.state}${e.resolution ? `: ${e.resolution}` : ''}`, outcome: 'success' });
  });
  if (op === 'dead_letter') { save({ state: 'Dead-letter', resolution: reason }); return store.get().autoExceptions.find((e) => e.id === id)!; }
  if (op === 'reconcile') {
    if (x.errorClass !== 'unknown') throw new ActionError('validation', 'Only unknown outcomes are reconciled.');
    // Simulated provider status lookup: the sandbox confirms delivery, so nothing is resent.
    save({ state: 'Resolved', resolution: 'Provider status: delivered (sandbox). Not resent.' }, { status: 'Succeeded', note: 'Confirmed by provider status; not resent.' }, { status: 'Delivered (sandbox)' });
    return store.get().autoExceptions.find((e) => e.id === id)!;
  }
  const run = db.ruleRuns.find((r) => r.id === x.runId);
  const rule = run && db.autoRules.find((r) => r.id === run.ruleId && r.version === run.ruleVersion);
  const ev = run && db.triggerEvents.find((e) => e.id === run.eventId);
  if (!run || !rule || !ev || x.errorClass === 'unknown' || x.errorClass === 'conflict') throw new ActionError('validation', 'This exception cannot be retried; reconcile or dead-letter it.');
  if (rule.state !== 'Active') throw new ActionError('validation', `Rule ${rule.id} v${rule.version} is ${rule.state.toLowerCase()}; retry is blocked by policy.`);
  const p: Pending = { notifications: [], deliveries: [], approvals: [], exceptions: [], events: [] };
  const step = execStep(store.get(), { ...rule, maxAttempts: 1 }, ev, x.stepOrder, run.id, p);
  const ok = ['Succeeded', 'Skipped'].includes(step.status);
  store.transact(user, 'UI', (d) => { for (const n of p.notifications) d.notifications.push({ ...n, id: nid(d) }); for (const dl of p.deliveries) d.deliveries.push({ ...dl, id: nextId(d, 'DLV') }); });
  save({ state: ok ? 'Resolved' : x.state, attempts: x.attempts + 1, resolution: ok ? `Retried: ${step.receipt ?? step.note ?? step.status}` : undefined }, { ...step, attempts: (run.steps.find((s) => s.order === x.stepOrder)?.attempts ?? 0) + 1 });
  return store.get().autoExceptions.find((e) => e.id === id)!;
}

export const notificationsFor = (db: DB, user: User) => db.notifications.filter((n) => !n.toCustomerId && n.toRole === user.role && (!n.toSiteId || inScope(user, db, n.toSiteId)) && (!n.toUserId || n.toUserId === user.id));
/** Acknowledging records that the person saw it. It never resolves the source record. */
export function ackNotification(user: User, id: string) {
  const n = notificationsFor(store.get(), user).find((x) => x.id === id);
  if (!n) throw new ActionError('not_found', `Notification ${id} not found.`);
  store.meta(user, 'UI', (d) => { const x = d.notifications.find((y) => y.id === id)!; x.read = true; x.ackedAt = nowIso(); x.ackedBy = user.id; });
}
export function setMuted(user: User, ruleId: string, muted: boolean) {
  store.meta(user, 'UI', (d) => { let p = d.notificationPrefs.find((x) => x.userId === user.id); if (!p) d.notificationPrefs.push(p = { userId: user.id, muted: [] }); p.muted = muted ? [...new Set([...p.muted, ruleId])] : p.muted.filter((x) => x !== ruleId); });
}

