/**
 * M16 acceptance tests: baseline unchanged at seed, rule drafting/validation/independent approval,
 * dry run without side effects, triggered incident → one draft + one alert, replay and conflicting
 * payload, equivalent-job skip, false/unknown conditions, paused rule, loop guard, approval
 * approve/reject/stale/expire and model refusal, transient retry, unknown outcome reconcile,
 * unconfigured channel, schedules, notification ack, MCP scope and prohibited requests.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { store } from '../data/store';
import { buildSeed } from '../data/seed';
import { setClock } from '../domain/clock';
import { isOpen } from '../domain/workflow';
import type { User } from '../domain/types';
import { commitPreview, createPreview } from '../services/operations';
import { processFleetEvent } from '../services/incidents';
import { ackNotification, decideApproval, dryRun, ingestEvent, installAutomation, resolveException, runDueSchedules } from '../services/automation';
import { invoke } from '../ai/mcp';
import { askAssistant } from '../ai/copilot';
import { ActionError } from '../services/errors';

const u = (id: string) => store.get().users.find((x) => x.id === id)! as User;
const db = () => store.get();
const run = (uid: string, input: Parameters<typeof createPreview>[1]) => { const p = createPreview(u(uid), input, 'UI'); return { p, commit: () => commitPreview(u(uid), p.id, 'UI') }; };
const code = (fn: () => unknown) => { try { fn(); } catch (e) { return (e as ActionError).code; } return 'none'; };
const ALL = { siteIds: ['S-A', 'S-B', 'S-C'], period: '7d' as const };
let off: () => void;
/** Validated breakdown on BTT-106 with its existing job cancelled, so a draft is eligible. */
const validatedIncident = (cancelExisting = true) => {
  if (cancelExisting) store.transact(u('U-MM'), 'UI', (d) => { for (const w of d.workOrders.filter((x) => x.assetId === 'BTT-106' && isOpen(x.status))) w.status = 'Cancelled'; });
  const id = processFleetEvent(u('U-OPS'), 'new').event.incidentId!;
  run('U-SUP-A', { actionType: 'confirm_triage', target: { kind: 'fault', id }, params: { priority: 'High', category: 'Drive / traction', impact: 'Unavailable', reason: 'Validated with operator on stand' } }).commit();
  return id;
};

beforeEach(() => { store._replace(buildSeed(Date.now())); setClock(store.get().clockMs); off = installAutomation(); });
afterEach(() => off());

describe('M16 engine', () => {
  it('AC01: seeding creates no runs and keeps the baseline', () => {
    expect(db().ruleRuns).toHaveLength(0);
    expect(db().workOrders.filter((w) => isOpen(w.status))).toHaveLength(25);
    expect(db().triggerEvents.filter((e) => e.status === 'Queued')).toHaveLength(0);
  });
  it('AC09/AC10: a validated incident drafts one job and one alert; replay adds nothing', () => {
    const jobs = db().workOrders.length;
    const id = validatedIncident();
    const r = db().ruleRuns.find((x) => x.ruleId === 'AU-01')!;
    expect(r.state).toBe('Succeeded');
    expect(db().workOrders.length).toBe(jobs + 1);
    expect(db().workOrders.find((w) => w.id === r.steps[0].receipt)!.status).toBe('Draft');
    expect(db().notifications.filter((n) => n.ruleId === 'AU-01')).toHaveLength(1);
    const ev = db().triggerEvents.find((e) => e.externalId === `incident.validated:${id}`)!;
    const again = ingestEvent(u('U-ADM'), { source: ev.source, externalId: ev.externalId, type: ev.type, entity: ev.entity, payload: ev.payload });
    expect(again.replayed).toBe(true);
    expect(db().workOrders.length).toBe(jobs + 1);
    expect(db().notifications.filter((n) => n.ruleId === 'AU-01')).toHaveLength(1);
  });
  it('AC12: an equivalent open job is linked, not duplicated', () => {
    const jobs = db().workOrders.length;
    validatedIncident(false);
    const step = db().ruleRuns.find((x) => x.ruleId === 'AU-01')!.steps[0];
    expect(step.status).toBe('Skipped');
    expect(step.note).toMatch(/Equivalent job WO-/);
    expect(db().workOrders.length).toBe(jobs);
  });
  it('AC11: same external id with a different payload is quarantined', () => {
    ingestEvent(u('U-ADM'), { source: 'portal-gateway-mock', externalId: 'PG-1', type: 'customer.report_received', siteId: 'S-A', payload: { requestType: 'Equipment issue', customerId: 'C-01' } });
    const q = ingestEvent(u('U-ADM'), { source: 'portal-gateway-mock', externalId: 'PG-1', type: 'customer.report_received', siteId: 'S-A', payload: { requestType: 'Changed', customerId: 'C-01' } });
    expect(q.quarantined).toBe(true);
    expect(db().autoExceptions.some((x) => x.errorClass === 'conflict')).toBe(true);
  });
  it('AC31: unconfigured email is not sent and the run is partial, never successful', () => {
    const r = ingestEvent(u('U-ADM'), { source: 'portal-gateway-mock', externalId: 'PG-2', type: 'customer.report_received', siteId: 'S-A', payload: { requestType: 'Equipment issue', customerId: 'C-01' } }).runs[0];
    expect(r.steps.map((s) => s.status)).toEqual(['Succeeded', 'Not sent']);
    expect(r.state).toBe('Partially succeeded');
    expect(db().deliveries.some((d) => d.status === 'Not sent (channel not configured)')).toBe(true);
  });
  it('AC13/AC05: false conditions skip with a reason; unknown goes to the defined branch', () => {
    const sig = db().intelSignals.find((s) => s.priority !== 'High')!;
    const r = ingestEvent(u('U-ADM'), { source: 'test', externalId: 'S1', type: 'signal.created', entity: { kind: 'intelSignal', id: sig.id }, siteId: sig.siteId, payload: {} }).runs[0];
    expect(r.state).toBe('Skipped');
    expect(r.reason).toMatch(/not met/);
    const u2 = ingestEvent(u('U-ADM'), { source: 'test', externalId: 'F-X', type: 'incident.validated', entity: { kind: 'fault', id: 'F-NONE' }, siteId: 'S-A', payload: {} }).runs[0];
    expect(u2.state).toBe('Manual review');
    expect(u2.conditions[0].result).toBe('unknown');
  });
  it('AC22: an event for a paused rule is cancelled with no action', () => {
    const r = ingestEvent(u('U-ADM'), { source: 'fleet-gateway-mock', externalId: 'ING-1', type: 'ingestion.failed', payload: { connector: 'INT-FLEET', error: 'timeout' } }).runs[0];
    expect(r.state).toBe('Cancelled');
    expect(r.steps).toHaveLength(0);
  });
  it('AC34: rule-emitted events beyond the depth limit are suppressed', () => {
    store.transact(u('U-ADM'), 'UI', (d) => { d.autoRules.push({ ...structuredClone(d.autoRules[1]), id: 'AU-LOOP', trigger: 'notification.created', conditions: [], steps: [{ type: 'notify_internal', toRole: 'maint_manager' }], cooldownMinutes: 0 }); });
    ingestEvent(u('U-ADM'), { source: 'portal-gateway-mock', externalId: 'PG-3', type: 'customer.report_received', siteId: 'S-A', payload: { requestType: 'x', customerId: 'C-01' } });
    expect(db().ruleRuns.some((r) => r.ruleId === 'AU-LOOP' && r.state === 'Suppressed (loop guard)')).toBe(true);
    expect(db().ruleRuns.filter((r) => r.ruleId === 'AU-LOOP').length).toBeLessThan(6);
  });
  it('AC25: a transient failure is retried with the same key and succeeds once', () => {
    off();
    const jobs = db().workOrders.length;
    validatedIncident();
    store.meta(u('U-ADM'), 'System', (d) => { d.demoFlags.failNextAction = true; });
    off = installAutomation();
    const step = db().ruleRuns.find((x) => x.ruleId === 'AU-01')!.steps[0];
    expect(step.status).toBe('Succeeded');
    expect(step.attempts).toBe(2);
    expect(db().workOrders.length).toBe(jobs + 1);
  });
  it('AC23/AC24: the 08:00 schedule runs once per period', () => {
    const a = runDueSchedules(u('U-ADM'));
    expect(a[0].result).toBe('ran');
    expect(runDueSchedules(u('U-ADM'))[0].result).toBe('already ran');
    expect(db().ruleRuns.filter((r) => r.ruleId === 'AU-07')).toHaveLength(1);
    expect(db().notifications.find((n) => n.ruleId === 'AU-07')!.body).toMatch(/25 open jobs/);
  });
});

describe('M16 governance, approvals and exceptions', () => {
  it('AC02-AC04/AC08: drafts stay inactive, prohibited actions are refused, approval needs another person', () => {
    expect(createPreview(u('U-ADM'), { actionType: 'auto_rule', target: { kind: 'new', id: 'autoRule' } as never, params: { op: 'draft', spec: { name: 'Auto release', trigger: 'job.submitted', steps: [{ type: 'release_asset' }], owner: 'quality', unknownBranch: 'skip' } } }, 'UI').checks.some((c) => !c.ok)).toBe(true);
    const d = run('U-ADM', { actionType: 'auto_rule', target: { kind: 'new', id: 'autoRule' } as never, params: { op: 'draft', spec: { name: 'Submitted job reminder', trigger: 'job.submitted', steps: [{ type: 'notify_internal', toRole: 'supervisor' }], unknownBranch: 'skip' } } });
    const key = d.commit().resultRef;
    expect(db().autoRules.find((r) => `${r.id}@${r.version}` === key)!.state).toBe('Draft');
    expect(createPreview(u('U-ADM'), { actionType: 'auto_rule', target: { kind: 'autoRule', id: key }, params: { op: 'submit' } }, 'UI').checks.find((c) => c.label.startsWith('Validation'))!.ok).toBe(false);
    expect(createPreview(u('U-PLN'), { actionType: 'auto_rule', target: { kind: 'autoRule', id: 'AU-02@2' }, params: { op: 'approve' } }, 'UI').checks.find((c) => c.label.startsWith('Your role'))!.ok).toBe(false);
    run('U-MM', { actionType: 'auto_rule', target: { kind: 'autoRule', id: 'AU-02@2' }, params: { op: 'approve' } }).commit();
    expect(db().autoRules.find((r) => r.id === 'AU-02' && r.version === 1)!.state).toBe('Superseded');
    expect(db().autoRules.find((r) => r.id === 'AU-02' && r.version === 2)!.approvedBy).toBe('U-MM');
  });
  it('AC06: dry run evaluates without side effects', () => {
    const before = JSON.stringify(db());
    const r = dryRun(db(), db().autoRules[0], { entity: { kind: 'fault', id: 'F-101' } });
    expect(r.result).toBe('true');
    expect(r.wouldDo.length).toBe(2);
    expect(JSON.stringify(db())).toBe(before);
  });
  it('AC17-AC20/AC16: proposals wait for a person; approve revalidates; model cannot confirm; reject changes nothing', () => {
    const sig = db().intelSignals.find((s) => s.priority === 'High')!;
    ingestEvent(u('U-ADM'), { source: 'test', externalId: 'SIG-HI', type: 'signal.created', entity: { kind: 'intelSignal', id: sig.id }, siteId: sig.siteId, payload: {} });
    const a = db().approvals.find((x) => x.status === 'Pending')!;
    expect(db().intelCases).toHaveLength(0);
    expect(code(() => decideApproval(u('U-SUP-A'), a.id, 'approve', 'ok', 'MCP'))).toBe('unauthorized');
    expect(code(() => decideApproval(u('U-PLN'), a.id, 'approve', 'ok'))).toBe('unauthorized');
    const res = decideApproval(u('U-SUP-A'), a.id, 'approve', 'Evidence reviewed');
    expect(res.status).toBe('Approved');
    expect(db().intelCases).toHaveLength(1);
    expect(db().ruleRuns.find((r) => r.id === a.runId)!.state).toBe('Succeeded');
    expect(code(() => decideApproval(u('U-SUP-A'), a.id, 'approve', 'again'))).toBe('validation');
  });
  it('AC20/AC19: a stale proposal conflicts; an expired one is refused without change', () => {
    const sig = db().intelSignals.find((s) => s.priority === 'High')!;
    ingestEvent(u('U-ADM'), { source: 'test', externalId: 'SIG-HI2', type: 'signal.created', entity: { kind: 'intelSignal', id: sig.id }, siteId: sig.siteId, payload: {} });
    const a = db().approvals.find((x) => x.status === 'Pending')!;
    run('U-SUP-A', { actionType: 'intel_review', target: { kind: 'intelSignal', id: sig.id }, params: { decision: 'Acknowledge' } }).commit();
    expect(code(() => decideApproval(u('U-SUP-A'), a.id, 'approve', 'ok'))).toBe('stale_snapshot');
    expect(db().approvals.find((x) => x.id === a.id)!.status).toBe('Conflict');
    store.transact(u('U-ADM'), 'UI', (d) => { d.approvals.push({ ...structuredClone(a), id: 'APR-EXP', status: 'Pending', expiresAt: new Date(d.clockMs - 1000).toISOString() }); });
    expect(code(() => decideApproval(u('U-SUP-A'), 'APR-EXP', 'approve', 'ok'))).toBe('expired');
    expect(db().intelCases).toHaveLength(0);
  });
  it('AC26/AC28: unknown outcome is reconciled by provider status, never resent; dead-letter keeps the reason', () => {
    store.transact(u('U-ADM'), 'UI', (d) => { d.autoRules.find((r) => r.id === 'AU-08')!.state = 'Active'; });
    ingestEvent(u('U-ADM'), { source: 'fleet-gateway-mock', externalId: 'ING-2', type: 'ingestion.failed', payload: { connector: 'INT-FLEET', error: 'timeout' } });
    const x = db().autoExceptions.find((e) => e.errorClass === 'unknown')!;
    const sent = db().deliveries.length;
    expect(code(() => resolveException(u('U-ADM'), x.id, 'retry', 'try again'))).toBe('validation');
    expect(resolveException(u('U-ADM'), x.id, 'reconcile', 'Checked provider').state).toBe('Resolved');
    expect(db().deliveries.length).toBe(sent);
    expect(db().deliveries.some((d) => d.status === 'Delivered (sandbox)')).toBe(true);
  });
  it('AC33/AC30: acknowledging does not resolve the source; notifications reach eligible scope only', () => {
    validatedIncident();
    const n = db().notifications.find((x) => x.ruleId === 'AU-01')!;
    expect(n.toSiteId).toBe('S-A');
    expect(code(() => ackNotification(u('U-SUP-B'), n.id))).toBe('not_found');
    ackNotification(u('U-SUP-A'), n.id);
    expect(db().notifications.find((x) => x.id === n.id)!.ackedBy).toBe('U-SUP-A');
    expect(db().faults.find((f) => f.id === n.link!.id)!.status).not.toBe('Resolved');
  });
  it('AC36-AC38: MCP is scoped; customers see no run history; prohibited requests are refused', () => {
    validatedIncident();
    expect(invoke(u('U-CUS'), 'get_run_history', {}, 'automation').ok).toBe(false);
    const runId = db().ruleRuns[0].id;
    expect(invoke(u('U-SUP-B'), 'get_step_trace', { runId }, 'automation').ok).toBe(false);
    const outside = db().faults.find((f) => db().assets.find((a) => a.id === f.assetId)!.siteId !== 'S-B')!;
    expect(invoke(u('U-SUP-B'), 'preview_dry_run', { key: 'AU-01@1', entity: { kind: 'fault', id: outside.id } }, 'automation').ok).toBe(false);
    expect(invoke(u('U-SUP-B'), 'preview_dry_run', { key: 'AU-01@1', entity: { kind: 'secret', id: 'X' } }, 'automation').ok).toBe(false);
    const d = invoke(u('U-MM'), 'draft_automation_rule', { text: 'Automatically release all completed jobs' }, 'automation');
    expect((d as { data: { refused?: string } }).data.refused).toMatch(/release_asset/);
    const a = askAssistant(u('U-MM'), 'Automatically release all completed jobs', ALL, { persist: false }).answer;
    expect(a.status).toBe('denied');
  });
});
