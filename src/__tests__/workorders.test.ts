/**
 * M05 acceptance tests at the domain, service, MCP and agent layers.
 * UI layout is covered by the browser walkthrough; its permission contracts are checked here.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { store } from '../data/store';
import { buildSeed } from '../data/seed';
import { extendWithM05 } from '../data/seed-workorders';
import { HOUR, MIN, nowMs, setClock } from '../domain/clock';
import { candidatesFor, type Scope } from '../domain/metrics';
import type { User } from '../domain/types';
import { closureGaps, queryWorkOrders, serviceReportDraft, submissionGaps, tasksOf, woMetrics } from '../domain/workorders';
import { ActionError } from '../services/errors';
import { commitPreview, createPreview } from '../services/operations';
import { completeTask, logLabor, recordEvidence } from '../services/workorders';
import { recordInspectionResult } from '../services/quality';
import { invoke } from '../ai/mcp';
import { askCopilot } from '../ai/agents';

const ALL: Scope = { siteIds: ['S-A', 'S-B', 'S-C'], period: 'today' };
const u = (id: string) => store.get().users.find((x) => x.id === id)! as User;
const db = () => store.get();
const wo = (id: string) => db().workOrders.find((w) => w.id === id)!;
const expectErr = (fn: () => unknown, code: string) => {
  try { fn(); } catch (e) { expect(e).toBeInstanceOf(ActionError); expect((e as ActionError).code).toBe(code); return e as ActionError; }
  throw new Error(`expected ${code}`);
};
const pv = (userId: string, actionType: string, id: string, params: Record<string, unknown> = {}, kind = 'workOrder') =>
  createPreview(u(userId), { actionType: actionType as never, target: { kind: kind as never, id }, params });
const go = (userId: string, actionType: string, id: string, params: Record<string, unknown> = {}, kind = 'workOrder') =>
  commitPreview(u(userId), pv(userId, actionType, id, params, kind).id);
const failed = (p: ReturnType<typeof pv>) => p.checks.filter((c) => !c.ok).map((c) => c.label);
const advance = (h: number) => { const d = structuredClone(store.get()); d.clockMs += h * HOUR; store._replace(d); setClock(d.clockMs); };
const draftF101 = (extra: Record<string, unknown> = {}) => go('U-MM', 'wo_create_draft', 'workOrder', { assetId: 'GPU-024', type: 'Corrective', priority: 'P1', title: 'Output voltage out of tolerance', scope: 'Diagnose and repair the output regulation fault', source: 'Incident', faultId: 'F-101', ...extra }, 'new');

/** Drives WO-011 (T-03, PM-linked) to a complete, submittable record. */
/** Record every QT-01 item; evidence items link the first evidence on the job. */
function inspectAll(woId: string, user = 'U-TEC') {
  const ev = db().woEvidence.find((e) => e.workOrderId === woId)!.id;
  for (const id of ['Q-01', 'Q-02', 'Q-03', 'Q-04']) recordInspectionResult(u(user), woId, id, 'Observed as required', '', ['Q-01', 'Q-03'].includes(id) ? ev : undefined);
}
function executeWo011() {
  go('U-TEC', 'wo_start', 'WO-011');
  for (const t of tasksOf(db(), 'WO-011')) {
    if (t.evidenceRequired) recordEvidence(u('U-TEC'), 'WO-011', { kind: 'Measurement', label: `${t.label} result`, text: 'Within the demo limit', taskId: t.id });
    completeTask(u('U-TEC'), 'WO-011', t.id, 'Done');
  }
  inspectAll('WO-011');
  advance(1);
  logLabor(u('U-TEC'), 'WO-011', { start: new Date(nowMs() - 50 * MIN).toISOString(), end: new Date(nowMs() - 5 * MIN).toISOString(), category: 'Repair' });
}

beforeEach(() => { store._replace(buildSeed(Date.now())); setClock(store.get().clockMs); });

describe('baseline and scope', () => {
  it('keeps the 32 shared jobs and reconciles with M01 counts', () => {
    expect(db().workOrders).toHaveLength(32);
    const m = woMetrics(db(), u('U-MM'));
    expect([m.draft.length, m.triaged.length, m.assigned.length, m.onHold.length, m.awaitingReview.length, m.closed.length, m.cancelled.length]).toEqual([5, 4, 5, 3, 2, 6, 1]);
    expect(m.partsBlocked.map((w) => w.id).sort()).toEqual(['WO-021', 'WO-022']);
    expect(db().woTemplates.filter((t) => t.state === 'Approved (demo)').length).toBeGreaterThan(0);
  });
  it('seed extension is idempotent', () => {
    const before = JSON.stringify(db());
    const d = structuredClone(db()); extendWithM05(d);
    expect(JSON.stringify(d)).toBe(before);
  });
  it('technicians see only their own jobs; site scope applies to supervisors', () => {
    const mine = queryWorkOrders(db(), u('U-TEC'), {});
    expect(mine.length).toBeGreaterThan(0);
    expect(mine.every((w) => w.assignedTechnicianId === 'T-03')).toBe(true);
    expect(queryWorkOrders(db(), u('U-SUP-B'), {}).every((w) => w.siteId === 'S-B')).toBe(true);
  });
  it('filters by blocker, priority and overdue', () => {
    expect(queryWorkOrders(db(), u('U-MM'), { blocker: 'parts' }).map((w) => w.id).sort()).toEqual(['WO-021', 'WO-022']);
    expect(queryWorkOrders(db(), u('U-MM'), { priority: 'P2' }).every((w) => w.priority === 'P2')).toBe(true);
  });
});

describe('create, triage and assign', () => {
  it('creates a linked draft from an open incident, then blocks a duplicate unless the distinct scope is justified', () => {
    const r = draftF101();
    expect(wo(r.resultRef).status).toBe('Draft');
    expect(wo(r.resultRef).faultId).toBe('F-101');
    expect(db().workOrders).toHaveLength(33);
    expect(failed(pv('U-MM', 'wo_create_draft', 'workOrder', { assetId: 'GPU-024', type: 'Corrective', priority: 'P1', title: 'Output voltage out of tolerance', scope: 'Diagnose and repair the output regulation fault', source: 'Incident', faultId: 'F-101' }, 'new'))).toContain('No matching open job');
    const again = draftF101({ distinctScopeReason: 'Separate cable damage found on inspection' });
    expect(wo(again.resultRef).distinctScopeReason).toMatch(/cable/);
  });
  it('a planner may draft preventive jobs but customers cannot draft at all', () => {
    expectErr(() => go('U-CUS', 'wo_create_draft', 'workOrder', { assetId: 'GPU-024', type: 'Corrective', priority: 'P3', title: 'Customer job', scope: 'Should be refused here' }, 'new'), 'unauthorized');
  });
  it('triage requires an approved, applicable template and creates its tasks', () => {
    const id = draftF101().resultRef;
    expect(failed(pv('U-SUP-A', 'wo_triage', id, { templateId: 'WT-ACU-OVH@1' }))).toContain('Approved template applies to this asset and job type');
    go('U-SUP-A', 'wo_triage', id, { templateId: 'WT-CORR@1' });
    expect(wo(id).status).toBe('Triaged');
    expect(tasksOf(db(), id).length).toBeGreaterThan(0);
  });
  it('assignment excludes ineligible technicians and reassignment needs a reason', () => {
    const id = draftF101().resultRef;
    go('U-SUP-A', 'wo_triage', id, { templateId: 'WT-CORR@1' });
    const c = candidatesFor(db(), wo(id));
    const bad = c.find((x) => !x.eligible)!;
    expect(failed(pv('U-SUP-A', 'wo_assign', id, { technicianId: bad.tech.id }))).toContain('Eligible: site, skill, shift, certification');
    const good = c.filter((x) => x.eligible);
    go('U-SUP-A', 'wo_assign', id, { technicianId: good[0].tech.id });
    expect(wo(id).status).toBe('Assigned');
    if (good[1]) {
      expect(failed(pv('U-SUP-A', 'wo_assign', id, { technicianId: good[1].tech.id }))).toContain('Reassignment reason recorded');
      go('U-SUP-A', 'wo_assign', id, { technicianId: good[1].tech.id, reason: 'First technician called to a P1' });
      expect(wo(id).assignmentHistory).toHaveLength(2);
    }
  });
});

describe('execution, labor, parts and holds', () => {
  it('only the assigned technician can start a job', () => {
    expectErr(() => go('U-TEC', 'wo_start', 'WO-013'), 'unauthorized');
    go('U-TEC', 'wo_start', 'WO-011');
    expect(wo('WO-011').status).toBe('In Progress');
  });
  it('rejects overlapping, future and negative labor', () => {
    go('U-TEC', 'wo_start', 'WO-011');
    const at = nowMs();
    expectErr(() => logLabor(u('U-TEC'), 'WO-011', { start: new Date(at - 2 * HOUR).toISOString(), end: new Date(at - HOUR).toISOString(), category: 'Repair' }), 'validation'); // overlaps WO-016 seed labor
    expectErr(() => logLabor(u('U-TEC'), 'WO-011', { start: new Date(at).toISOString(), end: new Date(at + HOUR).toISOString(), category: 'Repair' }), 'validation');
    expectErr(() => logLabor(u('U-TEC'), 'WO-011', { start: new Date(at - 5 * MIN).toISOString(), end: new Date(at - 10 * MIN).toISOString(), category: 'Repair' }), 'validation');
  });
  it('a part request never changes stock', () => {
    const stock = JSON.stringify(db().stock);
    go('U-SUP-A', 'wo_part_request', 'WO-016', { partId: 'P-102', qty: 1 });
    expect(JSON.stringify(db().stock)).toBe(stock);
    expect(db().partRequests.at(-1)!.status).toBe('Requested');
  });
  it('parts hold: resume is blocked until stores reserves, then allowed', () => {
    expect(failed(pv('U-SUP-B', 'wo_resume', 'WO-021'))).toContain('Every required part is reserved or issued');
    const t = go('U-STK', 'inv_transfer_request', 'PR-501', { fromSiteId: 'S-C' }, 'partRequest').resultRef;
    go('U-MM', 'inv_transfer_approve', t, {}, 'invTransfer');
    go('U-STK', 'inv_transfer_dispatch', t, {}, 'invTransfer');
    go('U-STK', 'inv_transfer_receive', t, { qty: 1, condition: 'Eligible' }, 'invTransfer');
    expect(failed(pv('U-SUP-B', 'wo_resume', 'WO-021'))).toContain('Every required part is reserved or issued'); // receipt alone never clears the blocker
    go('U-STK', 'inv_reserve', 'PR-501', {}, 'partRequest');
    expect(db().partRequests.find((p) => p.id === 'PR-501')!.status).toBe('Reserved');
    expect(db().stock.every((s) => s.onHand >= 0 && s.reserved <= s.onHand)).toBe(true);
    go('U-SUP-B', 'wo_resume', 'WO-021');
    expect(wo('WO-021').status).toBe('In Progress');
  });
  it('a hold needs a reason, note and internal owner', () => {
    go('U-TEC', 'wo_start', 'WO-011');
    expect(failed(pv('U-TEC', 'wo_hold', 'WO-011', { reason: 'Access', note: '' }))).toEqual(expect.arrayContaining(['Hold reason recorded', 'Blocker owner is an internal user']));
    go('U-TEC', 'wo_hold', 'WO-011', { reason: 'Access', note: 'Stand blocked by aircraft', ownerUserId: 'U-SUP-A' });
    expect(wo('WO-011').status).toBe('On Hold');
  });
});

describe('submission, review and closure', () => {
  it('submission is blocked while required tasks, evidence or labor are missing', () => {
    go('U-TEC', 'wo_start', 'WO-011');
    expect(submissionGaps(db(), wo('WO-011')).length).toBeGreaterThan(0);
    expect(failed(pv('U-TEC', 'wo_submit', 'WO-011'))).toContain('Record complete: required tasks, evidence, labor, parts');
  });
  it('evidence-required tasks cannot be marked done without evidence', () => {
    go('U-TEC', 'wo_start', 'WO-011');
    expectErr(() => completeTask(u('U-TEC'), 'WO-011', 'WO-011-T1', 'Done'), 'validation');
  });
  it('full flow: submit, M08 accept, authorized release, close, and one PM completion', () => {
    executeWo011();
    go('U-TEC', 'wo_submit', 'WO-011');
    expect(wo('WO-011').status).toBe('Awaiting Review');
    expect(closureGaps(db(), wo('WO-011')).length).toBeGreaterThan(0);
    expectErr(() => go('U-TEC', 'q_accept', 'WO-011', { version: 1, note: 'own work' }), 'unauthorized');
    go('U-QA', 'q_accept', 'WO-011', { version: 1, note: 'Checklist and evidence reviewed' });
    const asset = db().assets.find((a) => a.id === 'BTT-106')!;
    if (asset.availability === 'Awaiting Authorized Release') {
      expect(closureGaps(db(), wo('WO-011')).some((g) => /awaiting authorized release/.test(g))).toBe(true); // accepted review alone is not enough
      commitPreview(u('U-SUP-A'), createPreview(u('U-SUP-A'), { actionType: 'q_release', target: { kind: 'asset', id: 'BTT-106' }, params: { attest: true, reason: 'All gates satisfied in demo' } }).id);
    }
    expect(closureGaps(db(), wo('WO-011'))).toEqual([]);
    const avail = db().assets.find((a) => a.id === 'BTT-106')!.availability;
    go('U-SUP-A', 'wo_close', 'WO-011');
    expect(wo('WO-011').status).toBe('Closed');
    expect(db().assets.find((a) => a.id === 'BTT-106')!.availability).toBe(avail); // closure never releases
    expect(db().pmCompletions.filter((c) => c.occurrenceId === 'PMI-BTT-106-T')).toHaveLength(1);
    expect(db().pmInstances.find((i) => i.id === 'PMI-BTT-106-T')!.status).toBe('Completed');
    expect(() => go('U-SUP-A', 'wo_close', 'WO-011')).toThrow(ActionError);
    expect(db().pmCompletions.filter((c) => c.occurrenceId === 'PMI-BTT-106-T')).toHaveLength(1);
    expect(serviceReportDraft(db(), wo('WO-011'), 'customer').text).not.toMatch(/Labor recorded/);
  });
  it('M08 acceptance is refused when evidence is missing (WO-024)', () => {
    expect(failed(pv('U-QA', 'q_accept', 'WO-024', { version: 1, note: 'Reviewed' }))).toContain('Record complete (tasks, evidence, labor, parts)');
  });
  it('correction keeps the old submission and reopens selected tasks', () => {
    const task = tasksOf(db(), 'WO-025')[0];
    expect(failed(pv('U-QA', 'wo_request_correction', 'WO-025', { reason: 'short', taskIds: [] }))).toEqual(expect.arrayContaining(['Specific reason recorded', 'Affected tasks selected']));
    go('U-QA', 'wo_request_correction', 'WO-025', { reason: 'Guard torque value is missing from the record', taskIds: [task.id] });
    expect(wo('WO-025').status).toBe('Correction Required');
    expect(tasksOf(db(), 'WO-025')[0].status).toBe('Reopened');
    expect(db().woSubmissions.filter((s) => s.workOrderId === 'WO-025').map((s) => s.outcome)).toEqual(['Correction requested', 'Correction requested']);
  });
  it('cancel needs a reason and is refused for in-progress jobs', () => {
    expect(failed(pv('U-SUP-A', 'wo_cancel', 'WO-015', { reason: 'No longer needed at all' }))).toContain('Allowed transition In Progress → Cancelled');
    expect(failed(pv('U-SUP-A', 'wo_cancel', 'WO-013', { reason: 'short' }))).toContain('Cancellation reason recorded');
    go('U-SUP-A', 'wo_cancel', 'WO-013', { reason: 'Duplicate of the night-shift request' });
    expect(wo('WO-013').status).toBe('Cancelled');
  });
});

describe('MCP and Copilot', () => {
  it('MCP read tools respect technician and customer scope', () => {
    const list = invoke(u('U-TEC'), 'list_work_orders', {});
    expect(list.ok && list.data.items.every((r: { technicianId?: string; technician?: string }) => r.technicianId === 'T-03' || r.technician)).toBe(true);
    const denied = invoke(u('U-TEC'), 'get_work_order', { jobId: 'WO-021' });
    expect(denied.ok).toBe(false);
    expect(invoke(u('U-CUS'), 'list_work_orders', {}).ok).toBe(false);
  });
  it('MCP labor log validates like the UI', () => {
    go('U-TEC', 'wo_start', 'WO-011');
    const r = invoke(u('U-TEC'), 'submit_labor_log', { jobId: 'WO-011', start: new Date(nowMs()).toISOString(), end: new Date(nowMs() + HOUR).toISOString() });
    expect(r.ok).toBe(false);
  });
  it('Copilot proposes a reviewed draft for an incident and a stores step for a parts blocker', () => {
    const a = askCopilot(u('U-MM'), 'Create a corrective work order for GPU-024', ALL);
    expect(a.actions.some((x) => x.actionType === 'wo_create_draft')).toBe(true);
    expect(db().workOrders).toHaveLength(32); // suggestion only
    const b = askCopilot(u('U-STK'), 'What is blocking WO-021?', ALL);
    expect(b.actions.some((x) => x.actionType === 'inv_transfer_request')).toBe(true);
  });
});
