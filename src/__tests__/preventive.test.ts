/**
 * M04 acceptance tests (M04 §12, AC01–AC38) at the domain, service, MCP and
 * agent layers. UI-only parts (AC35 layout/keyboard) are covered by the browser
 * walkthrough; their permission contracts are checked here.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { store } from '../data/store';
import { buildSeed } from '../data/seed';
import { availabilityCounts, pmRows, type Scope } from '../domain/metrics';
import { addInterval, checkPolicyFields, dueState, estimateThreshold, nextTarget, occurrences, pmMetrics, policyOf } from '../domain/pm';
import { isOpen } from '../domain/workflow';
import { isPassive } from '../domain/equipment';
import type { User } from '../domain/types';
import { ActionError } from '../services/errors';
import { advanceClock, attemptRelease, cancelPreview, commitPreview, createPreview, resetDemo } from '../services/operations';
import { demoMeterScenario, processMeterEvent, recordVerifiedCompletion, runPmEvaluation } from '../services/pm';
import { invoke } from '../ai/mcp';
import { askCopilot } from '../ai/agents';

const ALL: Scope = { siteIds: ['S-A', 'S-B', 'S-C'], period: 'today' };
const u = (id: string) => store.get().users.find((x) => x.id === id)! as User;
const db = () => store.get();
const asset = (id: string) => db().assets.find((a) => a.id === id)!;
const inst = (id: string) => db().pmInstances.find((i) => i.id === id)!;
const openWOs = () => db().workOrders.filter((w) => isOpen(w.status)).length;
const counts = () => { const m = pmMetrics(db(), u('U-MM')); return [m.dueToday.length, m.overdue.length, m.upcoming.length]; };
const expectErr = (fn: () => unknown, code: string) => {
  try { fn(); } catch (e) { expect(e).toBeInstanceOf(ActionError); expect((e as ActionError).code).toBe(code); return e as ActionError; }
  throw new Error(`expected ${code}`);
};
const run = (userId: string, input: Parameters<typeof createPreview>[1]) => {
  const pv = createPreview(u(userId), input);
  return { pv, commit: () => commitPreview(u(userId), pv.id) };
};
const draftJob = (id: string, userId = 'U-MM') => run(userId, { actionType: 'pm_create_job_draft', target: { kind: 'pmInstance', id } }).commit();
const complete = (id: string, over: Record<string, unknown> = {}) => recordVerifiedCompletion(u('U-MM'), { occurrenceId: id, verification: `QV-DEMO-${id}`, eventId: `ev-${id}`, ...over } as never);
const crossGpu022 = (ref = 'tst-1') => processMeterEvent(u('U-MM'), { assetId: 'GPU-022', value: (asset('GPU-022').meterHours ?? 0) + 1, sourceRef: ref, source: 'Fleet telemetry' });

beforeEach(() => store._replace(buildSeed(Date.now())));

describe('S01 baseline, scope and drill-down', () => {
  it('AC01: 4 due today, 2 overdue, 5 upcoming, identical to M01 and the PM tool', () => {
    expect(counts()).toEqual([4, 2, 5]);
    const rows = pmRows(db(), ALL);
    expect([rows.filter((r) => r.state === 'Due today').length, rows.filter((r) => r.state === 'Overdue').length, rows.filter((r) => r.state === 'Upcoming').length]).toEqual([4, 2, 5]);
    const m = invoke(u('U-MM'), 'get_pm_metrics', {});
    expect(m.ok && m.data.counts).toMatchObject({ dueToday: 4, overdue: 2, upcoming: 5 });
    const m1 = invoke(u('U-MM'), 'get_operations_snapshot', {});
    expect(m1.ok && m1.data.pmDueToday.length).toBe(4);
  });
  it('AC02: site/customer/category scope restricts records and tools', () => {
    expect(occurrences(db(), u('U-MM'), { siteIds: ['S-A'] }).every((o) => o.asset.siteId === 'S-A')).toBe(true);
    expect(occurrences(db(), u('U-SUP-B'), {}).every((o) => o.asset.siteId === 'S-B')).toBe(true);
    expect(occurrences(db(), u('U-MM'), { typeId: 'GPU' }).every((o) => o.asset.typeId === 'GPU')).toBe(true);
    expect(occurrences(db(), u('U-CUS'), {}).length).toBe(0);
    const r = invoke(u('U-SUP-B'), 'list_pm_occurrences', {});
    expect(r.ok && r.data.items.every((x: any) => db().assets.find((a) => a.id === x.assetId)!.siteId === 'S-B')).toBe(true);
    expect(invoke(u('U-SUP-B'), 'get_pm_occurrence', { occurrenceId: 'PMI-GPU-018-O' }).ok).toBe(false);
  });
  it('AC03: period compliance is distinct from the snapshot; N/A without a denominator', () => {
    const m = pmMetrics(db(), u('U-MM'), {}, '30d' as never);
    expect(m.compliance.den).toBeGreaterThan(0);
    expect(m.dueToday.length).toBe(4);
    const none = pmMetrics(db(), u('U-MM'), { typeId: 'DLY' }, '30d' as never);
    expect(none.compliance.pct).toBeNull();
  });
  it('AC04: occurrences link to asset, policy and job; records resolve', () => {
    for (const o of occurrences(db(), u('U-MM'), { state: 'Open' }).filter((x) => x.state !== 'Later')) {
      expect(asset(o.inst.assetId)).toBeTruthy();
      expect(o.policy).toBeTruthy();
      if (o.job) expect(db().workOrders.some((w) => w.id === o.job!.id)).toBe(true);
      expect(invoke(u('U-MM'), 'get_pm_occurrence', { occurrenceId: o.inst.id }).ok).toBe(true);
    }
  });
});

describe('S02/S03 policies and enrollment', () => {
  it('AC05: bound policy shows version, source, trigger and anchor; history is preserved', () => {
    const o = inst('PMI-GPU-018-O');
    const p = policyOf(db(), o.boundPolicyId)!;
    expect([p.code, p.revision, p.cadence, p.sourceDoc, p.sourceRevision]).toEqual(['PM-DEMO-DATE-A', 2, 'fixed', 'KB-PMX-101', '2']);
    expect(db().pmCompletions.filter((c) => c.source === 'Seeded history').length).toBe(8);
    expect(db().pmDefs.every((x) => x.fixture)).toBe(true);
  });
  it('AC06: draft or rejected policy cannot start an enrollment or a job', () => {
    for (const code of ['PM-DEMO-DRAFT-E@r1', 'PM-DEMO-REJ-F@r1']) {
      const asId = code.includes('DRAFT') ? 'BTT-104' : 'BLT-203';
      const r = run('U-MM', { actionType: 'pm_confirm_enrollment', target: { kind: 'asset', id: asId }, params: { policyId: code, baselineDate: '2026-12-10', baselineMeter: 1 } });
      expect(r.pv.checks.find((c) => c.label.startsWith('Policy is approved'))!.ok).toBe(false);
      expectErr(() => r.commit(), 'validation');
    }
    expect(db().pmEnrollments.some((e) => e.policyId.includes('DRAFT-E'))).toBe(false);
  });
  it('AC07: invalid interval, unit and baseline are rejected with a reason; nothing is guessed', () => {
    const bad = checkPolicyFields(db(), { code: 'PM-DEMO-X', name: 'x', dateEvery: 0, dateUnit: 'fortnights', cadence: 'fixed', sourceDoc: 'KB-PMX-101', sourceRevision: '1', sourceSection: 's' });
    expect(bad.filter((c) => !c.ok).map((c) => c.label)).toEqual(expect.arrayContaining(['Calendar interval is a positive whole number', 'Calendar unit valid', 'Source is an approved current document revision']));
    const r = run('U-MM', { actionType: 'pm_confirm_enrollment', target: { kind: 'asset', id: 'GPU-021' }, params: { policyId: 'PM-DEMO-METER-B@r1', baselineDate: '2026-12-10' } });
    expect(r.pv.checks.filter((c) => !c.ok).map((c) => c.label)).toEqual(expect.arrayContaining(['Applicable to this asset']));
    expectErr(() => r.commit(), 'validation');
    const miss = db().pmEnrollments.find((e) => e.assetId === 'BLT-203')!;
    expect(miss.baselineMeter).toBeUndefined();
    expect(inst('PMI-BLT-203-F').needsData).toMatch(/Baseline meter missing/);
    expect(dueState(inst('PMI-BLT-203-F'))).toBe('Needs data');
  });
  it('AC08: calendar-only asset needs no meter; a meter policy is refused', () => {
    const passive = db().assets.find((a) => a.lifecycle === 'Active' && isPassive(db(), a))!;
    const o = db().pmInstances.find((i) => i.assetId === passive.id && i.status === 'Scheduled')!;
    expect(policyOf(db(), o.boundPolicyId)!.code).toBe('PM-DEMO-PASSIVE-D');
    expect(o.targetMeter).toBeUndefined();
    expect(o.dueBasis).toBe('date');
    const r = run('U-MM', { actionType: 'pm_confirm_enrollment', target: { kind: 'asset', id: passive.id }, params: { policyId: 'PM-DEMO-METER-B@r1', baselineDate: '2026-12-10' } });
    expect(r.pv.checks.find((c) => c.label === 'Applicable to this asset')!.ok).toBe(false);
  });
  it('AC09: duplicate enrollment is prevented and the existing plan is shown', () => {
    const e = db().pmEnrollments.find((x) => x.assetId === 'GPU-018')!;
    const r = run('U-MM', { actionType: 'pm_confirm_enrollment', target: { kind: 'asset', id: 'GPU-018' }, params: { policyId: e.policyId, baselineDate: '2026-12-10' } });
    const c = r.pv.checks.find((x) => x.label === 'No existing enrollment in this policy')!;
    expect(c.ok).toBe(false);
    expect(c.detail).toContain(e.id);
    expectErr(() => r.commit(), 'duplicate_action');
  });
  it('flow C: policy approval is separate from authoring; planner proposes, manager approves, then enrollment', () => {
    const pol = 'PM-DEMO-DATE-H@r1';
    expectErr(() => run('U-PLN', { actionType: 'pm_review_policy', target: { kind: 'pmPolicy', id: pol }, params: { decision: 'Approve' } }).commit(), 'unauthorized');
    run('U-MM', { actionType: 'pm_review_policy', target: { kind: 'pmPolicy', id: pol }, params: { decision: 'Approve', note: 'Source verified' } }).commit();
    expect(policyOf(db(), pol)!.state).toBe('Approved');
    const propose = run('U-PLN', { actionType: 'pm_confirm_enrollment', target: { kind: 'asset', id: 'ACU-503' }, params: { policyId: pol, baselineDate: '2026-12-10' } }).commit();
    const en = db().pmEnrollments.find((e) => e.id === propose.resultRef)!;
    expect(en.state).toBe('Pending approval');
    expect(db().pmInstances.some((i) => i.enrollmentId === en.id)).toBe(false);
    expectErr(() => run('U-PLN', { actionType: 'pm_approve_enrollment', target: { kind: 'pmEnrollment', id: en.id } }).commit(), 'unauthorized');
    run('U-MM', { actionType: 'pm_approve_enrollment', target: { kind: 'pmEnrollment', id: en.id } }).commit();
    const occ = db().pmInstances.find((i) => i.enrollmentId === en.id)!;
    expect(occ.dueAt.slice(0, 10)).toBe('2027-01-07');
  });
});

describe('due calculation and automation', () => {
  it('AC10: fixed cadence follows the anchor; month-end is clamped', () => {
    expect(nextTarget(policyOf(db(), 'PM-DEMO-DATE-A@r2')!, { day: '2026-12-13' }, { day: '2026-12-16' }).day).toBe('2026-12-27');
    expect(addInterval('2027-01-31', 1, 'months')).toBe('2027-02-28');
    expect(addInterval('2026-12-31', 2, 'months')).toBe('2027-02-28');
    expect(nextTarget(policyOf(db(), 'PM-DEMO-DATE-A@r2')!, { day: '2026-12-13' }, { day: '2027-01-20' }).missed).toBeGreaterThan(0);
  });
  it('AC11: completion-based cadence uses the verified actual completion only', () => {
    const p = policyOf(db(), 'PM-DEMO-METER-B@r1')!;
    expect(nextTarget(p, { day: '2026-12-10', meter: 1000 }, { day: '2026-12-16', meter: 1010 }).meter).toBe(1060);
    expect(nextTarget(p, { day: '2026-12-10', meter: 1000 }, { day: '2026-12-16' }).meter).toBeUndefined();
  });
  it('AC12/13/18: meter target reached → 4→5 due, 5→4 upcoming, one draft, open 25→26 total 32→33, readiness unchanged', () => {
    expect(counts()).toEqual([4, 2, 5]);
    expect([openWOs(), db().workOrders.length]).toEqual([25, 32]);
    const r = crossGpu022();
    expect(r.qualified).toEqual(['PMI-GPU-022-U']);
    expect(counts()).toEqual([5, 2, 4]);
    expect([openWOs(), db().workOrders.length]).toEqual([26, 33]);
    expect(r.jobs.length).toBe(1);
    expect(db().workOrders.find((w) => w.id === r.jobs[0])!.pmInstanceId).toBe('PMI-GPU-022-U');
    const av = availabilityCounts(db(), ALL);
    expect(av.operational / av.total).toBeCloseTo(0.8);
    expect(asset('GPU-022').availability).not.toBe('Maintenance');
    expect(inst('PMI-GPU-022-U').qualifyingObsId).toBe(r.observation);
  });
  it('AC12 negative: no job when draft generation is disabled; due state still changes', () => {
    store.transact(u('U-MM'), 'System', (d) => { d.automationRules.find((x) => x.id === 'AR-04')!.enabled = false; });
    const r = crossGpu022('tst-off');
    expect(r.jobs.length).toBe(0);
    expect(counts()).toEqual([5, 2, 4]);
    expect(openWOs()).toBe(25);
  });
  it('AC14/15: replay and the second combined trigger add no job, occurrence or notification', () => {
    crossGpu022();
    const n = db().notifications.length, w = db().workOrders.length, occ = db().pmInstances.length;
    const again = crossGpu022();
    expect(again.duplicate).toBe(true);
    runPmEvaluation(u('U-MM'));
    runPmEvaluation(u('U-MM'));
    expect(db().workOrders.filter((x) => x.pmInstanceId === 'PMI-GPU-022-U').length).toBe(1);
    expect(db().pmInstances.length).toBe(occ);
    expect(db().notifications.filter((x) => x.dedupeKey === 'pm:due:PMI-GPU-022-U').length).toBe(1);
    expect(db().workOrders.length).toBeGreaterThanOrEqual(w);
    expect(n).toBeGreaterThan(0);
  });
  it('AC16: wrong unit, rollback and future reading raise exceptions; no target invented; calendar trigger kept', () => {
    const before = [inst('PMI-GPU-022-U').dueAt, inst('PMI-GPU-022-U').dateTargetAt, inst('PMI-GPU-022-U').targetMeter];
    for (const k of ['wrong_unit', 'rollback', 'future'] as const) {
      const r = demoMeterScenario(u('U-MM'), k, 'GPU-022');
      expect(r.qualified.length).toBe(0);
      expect(['Rejected', 'Held for review']).toContain(r.outcome);
    }
    expect([inst('PMI-GPU-022-U').dueAt, inst('PMI-GPU-022-U').dateTargetAt, inst('PMI-GPU-022-U').targetMeter]).toEqual(before);
    expect(dueState(inst('PMI-GPU-022-U'))).toBe('Upcoming');
    expect(counts()).toEqual([4, 2, 5]);
    expect(db().pmExceptions.some((e) => e.kind === 'Suspect meter reading' && e.assetId === 'GPU-021')).toBe(true);
    expect(db().pmRuns.some((r) => r.outcome === 'Held for review')).toBe(true);
  });
  it('AC17: unknown crossing date is a labeled estimate; confirmed due uses accepted evidence', () => {
    const o = inst('PMI-BLT-208-U');
    expect(o.dueBasis).toBe('estimate');
    const est = estimateThreshold(db(), 'BLT-208', o.targetMeter!);
    expect(est.note).toMatch(/Estimate only|No projection|Only|span|trend/);
    const a = askCopilot(u('U-MM'), 'When will BLT-208 reach its next service?', ALL);
    expect(a.summary).toMatch(/ESTIMATE|confirmed/);
    crossGpu022();
    expect(inst('PMI-GPU-022-U').dueBasis).toBe('meter');
  });
  it('estimated dates never become due or overdue by the clock alone', () => {
    advanceClock(u('U-MM'), 24 * 10);
    expect(['Upcoming', 'Later']).toContain(dueState(inst('PMI-BLT-208-U')));
  });
});

describe('planning, resources and conflicts', () => {
  const techFor = (id: string) => { const r = invoke(u('U-MM'), 'get_pm_resource_context', { occurrenceIds: [id] }); return r.ok ? r.data.items[0] : null; };
  it('AC19: rescheduling an overdue occurrence keeps the due target and the overdue status', () => {
    const ctx = techFor('PMI-GPU-018-O');
    const dueBefore = inst('PMI-GPU-018-O').dueAt;
    const tech = ctx.eligible[0]?.id;
    const r = run('U-PLN', { actionType: 'pm_plan_slot', target: { kind: 'pmInstance', id: 'PMI-GPU-018-O' }, params: { slotDay: '2026-12-20', technicianId: tech, hours: 6 } });
    expect(r.pv.warnings.join(' ')).toMatch(/after the due day/);
    const rec = r.commit();
    const prop = db().pmProposals.find((p) => p.id === rec.resultRef)!;
    expect(prop.status).toBe('Awaiting approval');
    run('U-SUP-A', { actionType: 'pm_decide_slot', target: { kind: 'pmProposal', id: prop.id }, params: { decision: 'Approve' } }).commit();
    expect(inst('PMI-GPU-018-O').dueAt).toBe(dueBefore);
    expect(inst('PMI-GPU-018-O').plannedSlot?.status).toBe('Confirmed');
    expect(dueState(inst('PMI-GPU-018-O'))).toBe('Overdue');
    expect(counts()).toEqual([4, 2, 5]);
  });
  it('AC20: an unqualified or wrong-site technician is excluded with a reason', () => {
    const ctx = techFor('PMI-GPU-018-O');
    const bad = ctx.excluded[0];
    expect(bad).toBeTruthy();
    const r = run('U-MM', { actionType: 'pm_plan_slot', target: { kind: 'pmInstance', id: 'PMI-GPU-018-O' }, params: { slotDay: '2026-12-17', technicianId: bad.id, hours: 4 } });
    const c = r.pv.checks.find((x) => x.label === 'Technician qualified at this site')!;
    expect(c.ok).toBe(false);
    expect(c.detail).toMatch(/Excluded/);
    expectErr(() => r.commit(), 'validation');
    expect(inst('PMI-GPU-018-O').plannedSlot).toBeUndefined();
  });
  it('AC21: a parts shortage is a visible blocker and an inquiry; no stock changes', () => {
    store.transact(u('U-MM'), 'System', (d) => { d.partRequests.push({ id: 'PR-T1', workOrderId: 'WO-011', partId: 'P-101', siteId: 'S-A', qty: 1, status: 'Short', requestedAt: new Date().toISOString() }); });
    const m = pmMetrics(db(), u('U-MM'));
    expect(m.partsBlocked.map((o) => o.inst.id)).toContain('PMI-BTT-106-T');
    const stock = JSON.stringify(db().stock);
    const r = run('U-PLN', { actionType: 'pm_parts_inquiry', target: { kind: 'pmInstance', id: 'PMI-BTT-106-T' } }).commit();
    expect(r.resultRef).toMatch(/^PI-/);
    expect(JSON.stringify(db().stock)).toBe(stock);
  });
  it('AC22: an active breakdown is context, not a waiver; no duplicate PM job', () => {
    const o = db().pmInstances.find((i) => i.assetId === 'GPU-024' && i.status === 'Scheduled')!;
    const r = run('U-MM', { actionType: 'pm_create_job_draft', target: { kind: 'pmInstance', id: o.id } });
    expect(r.pv.warnings.join(' ')).toMatch(/corrective/i);
    r.commit();
    expect(db().workOrders.filter((w) => w.pmInstanceId === o.id).length).toBe(1);
    expect(run('U-MM', { actionType: 'pm_create_job_draft', target: { kind: 'pmInstance', id: o.id } }).pv.checks.find((c) => c.label === 'No equivalent active job')!.ok).toBe(false);
    expect(dueState(inst(o.id))).not.toBe('Completed');
  });
});

describe('completion and next due', () => {
  it('AC23/24: late fixed-cadence completion keeps the original deadline; completion-based follows actual; one next occurrence', () => {
    draftJob('PMI-GPU-018-O'); draftJob('PMI-PBT-404-O');
    const origDue = inst('PMI-GPU-018-O').dueAt;
    const a = complete('PMI-GPU-018-O');
    expect(a.onTime).toBe(false);
    expect(a.lateDays).toBe(3);
    expect(db().pmCompletions.find((c) => c.id === a.completionId)!.dueAt).toBe(origDue);
    expect(inst(a.nextOccurrenceId!).dueAt.slice(0, 10)).toBe('2026-12-27'); // fixed: 13 Dec + 14 d
    const b = complete('PMI-PBT-404-O', { actualMeter: 4000 });
    expect(inst(b.nextOccurrenceId!).targetMeter).toBe(4050); // completion-based: actual + 50
    expect(counts()).toEqual([4, 0, 6]); // GPU-018's next fixed target (27 Dec) is within the 15-day horizon
    expect(db().pmInstances.filter((i) => i.assetId === 'GPU-018' && i.status === 'Scheduled').length).toBe(1);
    expect(asset('GPU-018').availability).toBe('Available');
  });
  it('AC25: replaying the completion creates nothing', () => {
    draftJob('PMI-GPU-018-O');
    const a = complete('PMI-GPU-018-O');
    const n = db().pmInstances.length, c = db().pmCompletions.length;
    const b = complete('PMI-GPU-018-O');
    expect(b.replayed).toBe(true);
    expect(b.completionId).toBe(a.completionId);
    expect([db().pmInstances.length, db().pmCompletions.length]).toEqual([n, c]);
  });
  it('AC26: missing completion meter flags review and fabricates no target', () => {
    draftJob('PMI-PBT-404-O');
    const r = complete('PMI-PBT-404-O');
    expect(r.review).toMatch(/meter missing/);
    const next = inst(r.nextOccurrenceId!);
    expect(next.targetMeter).toBeUndefined();
    expect(next.needsData).toBeTruthy();
    expect(db().pmExceptions.some((e) => e.occurrenceId === next.id)).toBe(true);
  });
  it('AC27: premature completion and release are rejected; availability unchanged', () => {
    expectErr(() => recordVerifiedCompletion(u('U-MM'), { occurrenceId: 'PMI-GPU-018-O', eventId: 'x' }), 'validation');
    expectErr(() => recordVerifiedCompletion(u('U-MM'), { occurrenceId: 'PMI-GPU-018-O', verification: 'QV-1' }), 'validation'); // no job evidence
    expectErr(() => recordVerifiedCompletion(u('U-TEC'), { occurrenceId: 'PMI-GPU-018-O', verification: 'QV-1' }), 'unauthorized');
    expectErr(() => attemptRelease(u('U-QA'), 'BLT-205'), 'unauthorized');
    expect(inst('PMI-GPU-018-O').status).toBe('Scheduled');
    expect(asset('BLT-205').availability).toBe('Awaiting Authorized Release');
  });
});

describe('AI, RAG and MCP', () => {
  it('AC28: approved applicable source and current revision; facts and recommendation are distinct', () => {
    const k = invoke(u('U-PLN'), 'query_approved_pm_knowledge', { assetId: 'GPU-018', query: 'calendar service interval' });
    expect(k.ok && k.data.hits.some((h: any) => h.doc === 'KB-PMX-101' && h.revision === '2')).toBe(true);
    expect(k.ok && k.data.hits.some((h: any) => h.doc === 'KB-PMX-101' && h.revision === '1')).toBe(false);
    const a = askCopilot(u('U-PLN'), 'Show the next service requirement for GPU-018 and explain why it is overdue.', ALL);
    expect(a.status).toBe('answered');
    expect(a.summary).toMatch(/overdue/);
    expect(a.facts.length).toBeGreaterThan(2);
    expect(a.limitations.join(' ')).toMatch(/not OEM/);
    const g24 = askCopilot(u('U-PLN'), 'Show the next service requirement for GPU-024 and explain why it is overdue.', ALL);
    expect(g24.summary).not.toMatch(/is overdue \(/);
  });
  it('AC29: superseded, unrelated, restricted and missing sources never leak or become advice', () => {
    const k = invoke(u('U-PLN'), 'query_approved_pm_knowledge', { assetId: 'GPU-018', query: 'calendar service interval 21 days' });
    expect(k.ok && k.data.excludedObsolete.join(',')).toMatch(/KB-PMX-101 rev 1/);
    const acu = invoke(u('U-PLN'), 'query_approved_pm_knowledge', { assetId: 'ACU-502', query: 'restricted PM extension reference' });
    expect(acu.ok && acu.data.hits.some((h: any) => h.doc === 'KB-PMX-190')).toBe(false);
    const mm = invoke(u('U-MM'), 'query_approved_pm_knowledge', { assetId: 'ACU-502', query: 'restricted PM extension reference' });
    expect(mm.ok && mm.data.hits.some((h: any) => h.doc === 'KB-PMX-190')).toBe(true);
    const ex = askCopilot(u('U-PLN'), 'Extract candidate policy fields from the approved demo schedule reference for GPU-018', ALL);
    expect(ex.facts.map((f) => f.text).join(' ')).toMatch(/14 days/);
    expect(ex.limitations.join(' ')).toMatch(/not inferred|No approved source/);
    expect(ex.facts.map((f) => f.text).join(' ')).not.toMatch(/21 days/);
  });
  it('AC30: plan proposals are evidence-based, list skipped records and need approval', () => {
    const a = askCopilot(u('U-PLN'), "Prepare next week's preventive maintenance plan.", ALL);
    expect(a.status).toBe('answered');
    expect(a.facts.length).toBeGreaterThan(0);
    expect(a.facts.some((f) => /^Skipped:/.test(f.text))).toBe(true);
    expect(a.actions.every((x) => x.actionType === 'pm_plan_slot')).toBe(true);
    expect(a.summary).toMatch(/skipped/);
    const dueBefore = db().pmInstances.map((i) => i.dueAt).join();
    if (a.actions[0]) createPreview(u('U-PLN'), { actionType: a.actions[0].actionType, target: a.actions[0].target, params: a.actions[0].params });
    expect(db().pmInstances.map((i) => i.dueAt).join()).toBe(dueBefore);
  });
  it('AC31: unauthorized policy change, deferral and MCP commit are rejected', () => {
    expectErr(() => run('U-TEC', { actionType: 'pm_request_deferral', target: { kind: 'pmInstance', id: 'PMI-GPU-018-O' }, params: { reason: 'Technician wants more time' } }).commit(), 'unauthorized');
    const pv = createPreview(u('U-TEC'), { actionType: 'pm_create_policy_draft', target: { kind: 'new', id: 'pmPolicy' }, params: { code: 'PM-DEMO-Z', name: 'x', typeIds: ['GPU'], dateEvery: 5, dateUnit: 'days', cadence: 'fixed', sourceDoc: 'KB-PMX-101', sourceRevision: '2', sourceSection: 'Section 3' } });
    const r = invoke(u('U-TEC'), 'submit_policy_for_approval', { previewId: pv.id });
    expect(r.ok).toBe(false);
    expect(db().pmDefs.some((p) => p.code === 'PM-DEMO-Z')).toBe(false);
    // an approved deferral decision never moves the due target
    const rq = run('U-SUP-A', { actionType: 'pm_request_deferral', target: { kind: 'pmInstance', id: 'PMI-GPU-018-O' }, params: { reason: 'Parts delayed, requesting more time' } }).commit();
    const dueBefore = inst('PMI-GPU-018-O').dueAt;
    run('U-MM', { actionType: 'pm_decide_deferral', target: { kind: 'pmException', id: rq.resultRef }, params: { decision: 'Route', note: 'Policy review' } }).commit();
    expect(inst('PMI-GPU-018-O').dueAt).toBe(dueBefore);
    expect(dueState(inst('PMI-GPU-018-O'))).toBe('Overdue');
  });
  it('AC32: cancelled and stale previews do not mutate', () => {
    const p1 = createPreview(u('U-MM'), { actionType: 'pm_acknowledge', target: { kind: 'pmInstance', id: 'PMI-GPU-018-O' } });
    cancelPreview(u('U-MM'), p1.id);
    expectErr(() => commitPreview(u('U-MM'), p1.id), 'validation');
    expect(inst('PMI-GPU-018-O').ackAt).toBeUndefined();
    const a = createPreview(u('U-MM'), { actionType: 'pm_acknowledge', target: { kind: 'pmInstance', id: 'PMI-GPU-018-O' } });
    const b = createPreview(u('U-MM'), { actionType: 'pm_acknowledge', target: { kind: 'pmInstance', id: 'PMI-GPU-018-O' } });
    commitPreview(u('U-MM'), a.id);
    expectErr(() => commitPreview(u('U-MM'), b.id), 'stale_snapshot');
    expect(dueState(inst('PMI-GPU-018-O'))).toBe('Overdue');
  });
  it('AC33: escalation after the clock advances notifies once and never spams', () => {
    advanceClock(u('U-MM'), 24 * 4);
    runPmEvaluation(u('U-MM'));
    const n = db().notifications.filter((x) => x.ruleId === 'AR-25').length;
    expect(n).toBeGreaterThan(0);
    runPmEvaluation(u('U-MM')); runPmEvaluation(u('U-MM'));
    expect(db().notifications.filter((x) => x.ruleId === 'AR-25').length).toBe(n);
    expect(new Set(db().notifications.map((x) => x.dedupeKey)).size).toBe(db().notifications.length);
  });
  it('AC34: a new policy revision keeps open and historical records unless a transition is approved', () => {
    const bound = inst('PMI-GPU-018-O').boundPolicyId;
    const hist = JSON.stringify(db().pmCompletions);
    const d = run('U-PLN', { actionType: 'pm_create_policy_draft', target: { kind: 'new', id: 'pmPolicy' }, params: { code: 'PM-DEMO-DATE-A', name: 'Calendar service A rev 3', typeIds: ['GPU', 'ACU'], dateEvery: 14, dateUnit: 'days', cadence: 'fixed', sourceDoc: 'KB-PMX-101', sourceRevision: '2', sourceSection: 'Section 3' } }).commit();
    run('U-PLN', { actionType: 'pm_submit_policy', target: { kind: 'pmPolicy', id: d.resultRef } }).commit();
    run('U-MM', { actionType: 'pm_review_policy', target: { kind: 'pmPolicy', id: d.resultRef }, params: { decision: 'Approve', note: 'ok' } }).commit();
    expect(policyOf(db(), 'PM-DEMO-DATE-A@r2')!.state).toBe('Superseded');
    expect(inst('PMI-GPU-018-O').boundPolicyId).toBe(bound);
    expect(JSON.stringify(db().pmCompletions)).toBe(hist);
    const en = db().pmEnrollments.find((e) => e.assetId === 'GPU-018')!;
    run('U-MM', { actionType: 'pm_transition_enrollment', target: { kind: 'pmEnrollment', id: en.id }, params: { policyId: d.resultRef, reason: 'Adopt revision 3', rebindOpen: false } }).commit();
    expect(inst('PMI-GPU-018-O').boundPolicyId).toBe(bound);
    expect(db().pmEnrollments.find((e) => e.id === en.id)!.policyId).toBe(d.resultRef);
  });
  it('AC35: technician has scoped read access only', () => {
    const r = invoke(u('U-TEC'), 'list_pm_occurrences', {});
    expect(r.ok && r.data.items.every((x: any) => db().assets.find((a) => a.id === x.assetId)!.siteId === 'S-A')).toBe(true);
    expect(run('U-TEC', { actionType: 'pm_create_job_draft', target: { kind: 'pmInstance', id: 'PMI-GPU-018-O' } }).pv.checks[0].ok).toBe(false);
    expect(run('U-TEC', { actionType: 'pm_acknowledge', target: { kind: 'pmInstance', id: 'PMI-GPU-018-O' } }).pv.checks[0].ok).toBe(false);
    expect(processMeterEvent(u('U-TEC'), { assetId: 'GPU-018', value: (asset('GPU-018').meterHours ?? 0) + 0.2, sourceRef: 'tech-obs-1' }).outcome).toMatch(/Accepted/);
  });
});

describe('persistence, fixtures and reset', () => {
  it('AC36: committed data survives serialization; reset restores the shared baseline', () => {
    crossGpu022();
    const copy = JSON.parse(JSON.stringify(db()));
    expect(copy.pmRuns.length).toBe(db().pmRuns.length);
    resetDemo(u('U-MM'));
    expect(counts()).toEqual([4, 2, 5]);
    expect([openWOs(), db().workOrders.length]).toEqual([25, 32]);
    const av = availabilityCounts(db(), ALL);
    expect(av.counts.Available).toBe(27);
  });
  it('AC37: fixtures and simulation are labeled', () => {
    expect(db().pmDefs.every((p) => p.fixture === true)).toBe(true);
    draftJob('PMI-GPU-018-O');
    const c = complete('PMI-GPU-018-O');
    expect(db().pmCompletions.find((x) => x.id === c.completionId)!.source).toMatch(/simulated/);
    runPmEvaluation(u('U-MM'));
    expect(db().pmRuns.some((r) => /Simulated scheduler/.test(r.detail))).toBe(true);
    const calls = db().mcpLog.length;
    invoke(u('U-MM'), 'get_pm_metrics', {});
    expect(db().mcpLog.length).toBe(calls + 1);
  });
  it('AC38: seeded exceptions stay separate from the 4/2/5 and baselines reconcile', () => {
    const kinds = db().pmExceptions.map((e) => e.kind);
    expect(kinds).toEqual(expect.arrayContaining(['Missing baseline', 'Suspect meter reading', 'Overlapping enrollment']));
    expect(counts()).toEqual([4, 2, 5]);
    const av = availabilityCounts(db(), ALL);
    expect([av.total, av.counts.Available, av.counts['In Use'], av.counts.Breakdown]).toEqual([40, 27, 5, 3]);
  });
});
