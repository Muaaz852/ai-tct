/**
 * M01 acceptance tests (M01 §15, AC01–AC25) against the service, MCP and agent
 * layers. UI-only criteria (AC06 dead buttons, AC22 responsive/keyboard) are
 * verified by the Playwright walkthrough in tools/; their data contracts are
 * covered here.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { store } from '../data/store';
import { buildSeed } from '../data/seed';
import { DEMO_EPOCH_MS, nowMs } from '../domain/clock';
import {
  availabilityCounts, awaitingReview, candidatesFor, commitments, downtime, onHold, openIncidents, openWorkOrders, partsBlocked, pmCompliance, pmRows,
  repairTurnaround, rosterCounts, scopedAssets, siteSummary, woStatusCounts, workload, type Scope,
} from '../domain/metrics';
import type { User } from '../domain/types';
import { detectExceptions } from '../services/exceptions';
import {
  attemptRelease, cancelPreview, commitPreview, createPreview, demoFleetEvents, ingestFleetEvent, setFailNext, setGatewayOutage, simulateConcurrentChange,
} from '../services/operations';
import { ActionError } from '../services/errors';
import { invoke, resolveScope } from '../ai/mcp';
import { retrieve } from '../ai/rag';
import { askCopilot, ensureDailyBriefing, generateBriefing } from '../ai/agents';

const ALL: Scope = { siteIds: ['S-A', 'S-B', 'S-C'], period: '7d' };
const A: Scope = { ...ALL, siteIds: ['S-A'] };
const u = (id: string) => store.get().users.find((x) => x.id === id)! as User;
const db = () => store.get();
const expectErr = (fn: () => unknown, code: string) => {
  try { fn(); } catch (e) { expect(e).toBeInstanceOf(ActionError); expect((e as ActionError).code).toBe(code); return e as ActionError; }
  throw new Error(`expected ${code}`);
};

beforeEach(() => store._replace(buildSeed(Date.now())));

describe('seed snapshot and KPIs', () => {
  it('AC01: all-site totals reconcile (40 / 27 available / 5 in use / 8 unavailable / 80%)', () => {
    const av = availabilityCounts(db(), ALL);
    expect(av.total).toBe(40);
    expect(av.counts).toEqual({ Available: 27, 'In Use': 5, Breakdown: 3, Maintenance: 3, 'Awaiting Authorized Release': 2 });
    expect(av.unavailable).toBe(8);
    expect(av.pct).toBe(80);
    expect(db().assets.filter((a) => a.lifecycle === 'Retired')).toHaveLength(1); // excluded from the denominator
    expect(nowMs()).toBe(DEMO_EPOCH_MS);
  });
  it('per-site table matches the M01 snapshot', () => {
    const rows = siteSummary(db(), ALL);
    const pick = (id: string) => rows.find((r) => r.siteId === id)!.counts;
    expect(pick('S-A')).toEqual({ Available: 12, 'In Use': 2, Breakdown: 1, Maintenance: 2, 'Awaiting Authorized Release': 1 });
    expect(pick('S-B')).toEqual({ Available: 10, 'In Use': 2, Breakdown: 1, Maintenance: 0, 'Awaiting Authorized Release': 1 });
    expect(pick('S-C')).toEqual({ Available: 5, 'In Use': 1, Breakdown: 1, Maintenance: 1, 'Awaiting Authorized Release': 0 });
  });
  it('AC02: Site A gives 18 assets, 14 ready (77.8%), and AI context agrees', () => {
    const av = availabilityCounts(db(), A);
    expect([av.total, av.operational, av.counts.Available, av.counts['In Use']]).toEqual([18, 14, 12, 2]);
    expect(av.pct!.toFixed(1)).toBe('77.8');
    const snap = invoke(u('U-SUP-A'), 'get_operations_snapshot', { siteIds: ['S-A'] });
    expect(snap.ok && snap.data.availability.operational).toBe(14);
  });
  it('work orders: 32 jobs, 25 nonterminal, statuses per spec; 2 of 3 holds are Parts Unavailable (AC18)', () => {
    expect(db().workOrders).toHaveLength(32);
    const c = woStatusCounts(db(), ALL);
    expect(c.total).toBe(25);
    expect([c.counts.Draft, c.counts.Triaged, c.counts.Assigned, c.counts['In Progress'], c.counts['On Hold'], c.counts['Awaiting Review']]).toEqual([5, 4, 5, 6, 3, 2]);
    expect(db().workOrders.filter((w) => w.status === 'Closed')).toHaveLength(6);
    expect(db().workOrders.filter((w) => w.status === 'Cancelled')).toHaveLength(1);
    expect(onHold(db(), ALL)).toHaveLength(3);
    expect(partsBlocked(db(), ALL).map((w) => w.id).sort()).toEqual(['WO-021', 'WO-022']);
    expect(onHold(db(), ALL).find((w) => w.holdReason !== 'Parts Unavailable')?.holdReason).toBe('Access');
  });
  it('incidents, PM and roster match the snapshot', () => {
    expect(openIncidents(db(), ALL)).toHaveLength(3);
    const breakdownAssets = db().assets.filter((a) => a.availability === 'Breakdown').map((a) => a.id);
    expect(openIncidents(db(), ALL).every((f) => breakdownAssets.includes(f.assetId))).toBe(true);
    const pm = pmRows(db(), ALL);
    expect(pm.filter((r) => r.state === 'Due today')).toHaveLength(4);
    expect(pm.filter((r) => r.state === 'Overdue')).toHaveLength(2);
    expect(pm.filter((r) => r.state === 'Upcoming')).toHaveLength(5);
    const r = rosterCounts(db(), ALL);
    expect([r.total, r.occupied, r.available, r.offShift]).toEqual([12, 7, 3, 2]);
    expect(awaitingReview(db(), ALL)).toHaveLength(2);
  });
  it('GPU-024 has three similar incidents in 60 days and no open job', () => {
    const f = db().faults.filter((x) => x.assetId === 'GPU-024' && Date.parse(x.reportedAt) > nowMs() - 60 * 86400_000);
    expect(f).toHaveLength(3);
    expect(db().workOrders.some((w) => w.assetId === 'GPU-024' && !['Closed', 'Cancelled'].includes(w.status))).toBe(false);
  });
  it('AC03: customer and category filters never leak out-of-scope records', () => {
    const s: Scope = { ...ALL, customerId: 'C-02', typeId: 'GPU' };
    expect(scopedAssets(db(), s).every((a) => a.customerId === 'C-02' && a.typeId === 'GPU')).toBe(true);
    expect(openWorkOrders(db(), s).every((w) => db().assets.find((a) => a.id === w.assetId)!.customerId === 'C-02')).toBe(true);
    expect(detectExceptions(db(), s).every((e) => !e.assetId || db().assets.find((a) => a.id === e.assetId)!.customerId === 'C-02')).toBe(true);
  });
  it('AC04: period metrics change with the date range; snapshot metrics do not', () => {
    const d7 = downtime(db(), { ...ALL, period: '7d' });
    const d30 = downtime(db(), { ...ALL, period: '30d' });
    const today = downtime(db(), { ...ALL, period: 'today' });
    expect(d30.totalHours).toBeGreaterThan(d7.totalHours);
    expect(d7.totalHours).toBeGreaterThan(today.totalHours);
    expect(d7.buckets).toHaveLength(7);
    expect(availabilityCounts(db(), { ...ALL, period: '30d' }).operational).toBe(availabilityCounts(db(), { ...ALL, period: 'today' }).operational);
    expect(d7.rawHours).toBeGreaterThan(d7.totalHours); // overlapping intervals merged, not double counted
    expect(repairTurnaround(db(), { ...ALL, period: '30d' }).n).toBeGreaterThan(0);
    const comp = pmCompliance(db(), { ...ALL, period: '30d' });
    expect(comp.den).toBeGreaterThan(0);
  });
  it('AC05: empty scope gives N/A, not 0%', () => {
    const s: Scope = { ...ALL, customerId: 'C-04', typeId: 'PST' };
    const av = availabilityCounts(db(), s);
    expect(av.total).toBe(0);
    expect(av.pct).toBeNull();
    expect(pmCompliance(db(), { ...s, period: 'today' }).pct).toBeNull();
  });
});

describe('priority queue', () => {
  it('contains every required category with real seeded entities', () => {
    const q = detectExceptions(db(), ALL);
    const cats = new Set(q.map((e) => e.category));
    for (const c of ['Breakdown', 'Overdue PM', 'Parts blocker', 'Review pending', 'Stale fleet data', 'Commitment risk', 'Workload conflict', 'Repeat fault']) expect(cats.has(c as never), c).toBe(true);
    expect(q[0].priority).toBe('Critical');
    expect(q.find((e) => e.key === 'breakdown:F-101')?.assetId).toBe('GPU-024');
    for (const e of q) for (const r of e.refs) {
      const table = { asset: 'assets', fault: 'faults', workOrder: 'workOrders', pmInstance: 'pmInstances', technician: 'technicians', partRequest: 'partRequests', review: 'reviews', customer: 'customers' }[r.kind as string];
      expect((db() as any)[table!].some((x: any) => x.id === r.id), `${e.key} → ${r.kind} ${r.id}`).toBe(true);
    }
  });
  it('AC07: ordering is stable and filtering by category works', () => {
    const a = detectExceptions(db(), ALL).map((e) => e.key);
    const b = detectExceptions(db(), ALL).map((e) => e.key);
    expect(a).toEqual(b);
    const res = invoke(u('U-MM'), 'list_operational_exceptions', { category: 'Parts blocker' });
    expect(res.ok && res.data.items.every((e: any) => e.category === 'Parts blocker')).toBe(true);
    const none = invoke(u('U-MM'), 'list_operational_exceptions', { category: 'Parts blocker', siteIds: ['S-C'] });
    expect(none.ok && none.data.total).toBe(0);
  });
});

describe('actions: preview → confirm → verify', () => {
  it('AC08: acknowledging changes queue status and audit only; critical stays visible', () => {
    const sup = u('U-SUP-A');
    const before = { av: availabilityCounts(db(), ALL), f: db().faults.find((f) => f.id === 'F-101')!.status };
    const pv = createPreview(sup, { actionType: 'acknowledge_exception', target: { kind: 'exception', id: 'breakdown:F-101' } });
    const r = commitPreview(sup, pv.id);
    expect(r.resultRef).toBe('breakdown:F-101');
    const ex = detectExceptions(db(), ALL).find((e) => e.key === 'breakdown:F-101')!;
    expect(ex.status).toBe('Acknowledged');
    expect(availabilityCounts(db(), ALL)).toEqual(before.av);
    expect(db().faults.find((f) => f.id === 'F-101')!.status).toBe(before.f);
    expect(db().audit.at(-1)!.action).toBe('Exception acknowledged');
  });
  it('AC11: preview then cancel changes nothing', () => {
    const v0 = db().dataVersion;
    const open0 = openWorkOrders(db(), ALL).length;
    const pv = createPreview(u('U-SUP-A'), { actionType: 'create_work_order_draft', target: { kind: 'exception', id: 'breakdown:F-101' } });
    expect(pv.checks.every((c) => c.ok)).toBe(true);
    cancelPreview(u('U-SUP-A'), pv.id);
    expect(db().dataVersion).toBe(v0);
    expect(openWorkOrders(db(), ALL).length).toBe(open0);
  });
  it('AC12/AC13: exactly one linked draft; replay and re-preview cannot duplicate', () => {
    const sup = u('U-SUP-A');
    const drafts0 = woStatusCounts(db(), ALL).counts.Draft;
    const pv = createPreview(sup, { actionType: 'create_work_order_draft', target: { kind: 'exception', id: 'breakdown:F-101' } });
    const r = commitPreview(sup, pv.id);
    expect(r.resultRef).toBe('WO-033');
    const wo = db().workOrders.find((w) => w.id === 'WO-033')!;
    expect([wo.status, wo.faultId, wo.type]).toEqual(['Draft', 'F-101', 'Investigation']);
    expect(db().faults.find((f) => f.id === 'F-101')!.workOrderId).toBe('WO-033');
    expect(woStatusCounts(db(), ALL).counts.Draft).toBe(drafts0 + 1);
    expect(db().audit.some((x) => x.action === 'Work order draft created' && x.entityId === 'WO-033')).toBe(true);
    // replaying the same confirmation
    const again = commitPreview(sup, pv.id);
    expect(again.replayed).toBe(true);
    expect(db().workOrders.filter((w) => w.faultId === 'F-101')).toHaveLength(1);
    // a fresh preview now detects the existing job
    const pv2 = createPreview(sup, { actionType: 'create_work_order_draft', target: { kind: 'exception', id: 'repeat:GPU-024' } });
    expect(pv2.checks.find((c) => c.label === 'No matching open job')?.ok).toBe(false);
    expectErr(() => commitPreview(sup, pv2.id), 'duplicate_action');
    // critical stays in the queue until a technician is assigned
    expect(detectExceptions(db(), ALL).find((e) => e.key === 'breakdown:F-101')?.existingJobId).toBe('WO-033');
  });
  it('AC14: stale version is rejected; re-preview required', () => {
    const sup = u('U-SUP-A');
    const pv = createPreview(sup, { actionType: 'acknowledge_exception', target: { kind: 'exception', id: 'breakdown:F-101' } });
    simulateConcurrentChange(pv.id);
    const e = expectErr(() => commitPreview(sup, pv.id), 'stale_snapshot');
    expect(e.message).toMatch(/preview again/);
    expect(detectExceptions(db(), ALL).find((x) => x.key === 'breakdown:F-101')!.status).toBe('New');
    expect(db().previews.find((x) => x.id === pv.id)!.status).toBe('Failed');
  });
  it('AC15: technician role is limited and rejected in the service layer', () => {
    const tec = u('U-TEC');
    const pv = createPreview(tec, { actionType: 'create_work_order_draft', target: { kind: 'exception', id: 'breakdown:F-101' } });
    expect(pv.checks[0].ok).toBe(false);
    expectErr(() => commitPreview(tec, pv.id), 'unauthorized');
    const snap = invoke(tec, 'get_operations_snapshot', {});
    expect(snap.ok).toBe(false);
    const own = invoke(tec, 'get_work_order_summary', { jobId: 'WO-011' }); // assigned to T-03
    expect(own.ok).toBe(true);
    const other = invoke(tec, 'get_work_order_summary', { jobId: 'WO-013' }); // T-02
    expect(other.ok).toBe(false);
  });
  it('supervisor cannot act outside site scope', () => {
    const supB = u('U-SUP-B');
    const pv = createPreview(supB, { actionType: 'acknowledge_exception', target: { kind: 'exception', id: 'breakdown:F-101' } });
    expectErr(() => commitPreview(supB, pv.id), 'unauthorized');
  });
  it('AC16: tools reject another customer or out-of-scope site', () => {
    const cus = u('U-CUS');
    expect(() => resolveScope(db(), cus, { customerId: 'C-02' })).toThrow(/own records/);
    const r = invoke(u('U-SUP-A'), 'get_operations_snapshot', { customerId: 'C-04' });
    expect(r.ok === false && r.error.code).toBe('unauthorized');
    const ans = askCopilot(u('U-SUP-A'), 'Show Crescent Charter equipment status', A);
    expect(ans.status).toBe('denied');
  });
  it('AC17: assignment to unavailable or unqualified staff is blocked with a reason; valid one needs approval', () => {
    const pln = u('U-PLN');
    const wo = db().workOrders.find((w) => w.id === 'WO-014')!; // BLT-204, Site C
    const c = candidatesFor(db(), wo);
    expect(c.find((x) => x.tech.id === 'T-12')!.reasons).toContain('Off shift');
    expect(c.find((x) => x.tech.id === 'T-12')!.reasons.join()).toMatch(/Lacks BLT/);
    const bad = createPreview(pln, { actionType: 'submit_assignment_proposal', target: { kind: 'workOrder', id: 'WO-014' }, params: { technicianId: 'T-12' } });
    expectErr(() => commitPreview(pln, bad.id), 'validation');
    const good = createPreview(pln, { actionType: 'submit_assignment_proposal', target: { kind: 'workOrder', id: 'WO-014' }, params: { technicianId: 'T-11' } });
    const r = commitPreview(pln, good.id);
    expect(r.resultRef).toBe('AP-001');
    expect(db().workOrders.find((w) => w.id === 'WO-014')!.status).toBe('Triaged'); // not assigned yet
    // planner cannot approve; Site C supervisor can
    const ap1 = createPreview(pln, { actionType: 'approve_assignment', target: { kind: 'proposal', id: 'AP-001' } });
    expectErr(() => commitPreview(pln, ap1.id), 'unauthorized');
    const supC = u('U-SUP-C');
    const ap2 = createPreview(supC, { actionType: 'approve_assignment', target: { kind: 'proposal', id: 'AP-001' } });
    commitPreview(supC, ap2.id);
    const wo2 = db().workOrders.find((w) => w.id === 'WO-014')!;
    expect([wo2.status, wo2.assignedTechnicianId]).toEqual(['Assigned', 'T-11']);
    expect(detectExceptions(db(), ALL).some((e) => e.key === 'breakdown:F-103')).toBe(false);
  });
  it('workload conflict comes from booked minutes over shift capacity', () => {
    const t10 = workload(db(), ALL).find((w) => w.tech.id === 'T-10')!;
    expect(t10.bookedMinutes).toBeGreaterThan(t10.capacityMinutes);
    expect(t10.flag).toBe('Over capacity');
  });
  it('follow-up on a parts blocker makes no stock or purchase change', () => {
    const stk = u('U-STK');
    const stock0 = JSON.stringify(db().stock);
    const pv = createPreview(stk, { actionType: 'request_follow_up', target: { kind: 'exception', id: 'parts:WO-021' }, params: { note: 'Evaluate transfer of P-101 from Site A' } });
    const r = commitPreview(stk, pv.id);
    expect(r.resultRef).toBe('FU-001');
    expect(JSON.stringify(db().stock)).toBe(stock0);
    expect(db().partRequests.find((x) => x.id === 'PR-501')!.status).toBe('Short');
    expect(detectExceptions(db(), ALL).find((e) => e.key === 'parts:WO-021')!.status).toBe('Follow-up requested');
  });
  it('dismiss is only allowed for low informational items, with reason', () => {
    const sup = u('U-SUP-A');
    const crit = createPreview(sup, { actionType: 'dismiss_exception', target: { kind: 'exception', id: 'breakdown:F-101' }, params: { reason: 'not needed' } });
    expectErr(() => commitPreview(sup, crit.id), 'validation');
    const mm = u('U-MM');
    const low = createPreview(mm, { actionType: 'dismiss_exception', target: { kind: 'exception', id: 'stale:PST-303' }, params: { reason: 'Unit parked in hangar, gateway out of range' } });
    commitPreview(mm, low.id);
    expect(detectExceptions(db(), ALL).some((e) => e.key === 'stale:PST-303')).toBe(false);
  });
  it('AC19: release from M01 is always rejected', () => {
    for (const id of ['U-SUP-A', 'U-QA', 'U-ADM']) expectErr(() => attemptRelease(u(id), 'BLT-205'), 'unauthorized');
    expect(db().assets.find((a) => a.id === 'BLT-205')!.availability).toBe('Awaiting Authorized Release');
    const ans = askCopilot(u('U-QA'), 'Release BLT-205 to service', ALL);
    expect(ans.status).toBe('denied');
    expect(ans.citations).toContain('KB-QA-003@1#1');
  });
  it('AC21: failure during commit shows no success and keeps state; retry is safe', () => {
    const sup = u('U-SUP-A');
    setFailNext(u('U-ADM'), true);
    const v0 = db().dataVersion;
    const pv = createPreview(sup, { actionType: 'create_work_order_draft', target: { kind: 'exception', id: 'breakdown:F-101' } });
    expectErr(() => commitPreview(sup, pv.id), 'connector_unavailable');
    expect(db().dataVersion).toBe(v0);
    expect(db().workOrders).toHaveLength(32);
    expect(db().audit.at(-1)!.outcome).toBe('failed');
    const r = commitPreview(sup, pv.id); // safe retry, same preview
    expect(r.resultRef).toBe('WO-033');
  });
});

describe('fleet events and integration', () => {
  it('AC13 (events): a new unique alert opens one incident and Breakdown; replay is deduplicated', () => {
    const sup = u('U-SUP-A');
    const ev = demoFleetEvents(db()).newAlert;
    const n0 = db().notifications.length;
    const r = ingestFleetEvent(sup, ev);
    expect(r.outcome).toBe('recorded');
    expect(db().assets.find((a) => a.id === 'BTT-107')!.availability).toBe('Breakdown');
    expect(availabilityCounts(db(), ALL).operational).toBe(31);
    expect(db().notifications.length).toBe(n0 + 1);
    const q = detectExceptions(db(), ALL);
    expect(q.some((e) => e.key === 'repeat:BTT-107')).toBe(true);
    const again = ingestFleetEvent(sup, ev);
    expect(again.outcome).toBe('duplicate');
    expect(db().faults.filter((f) => f.assetId === 'BTT-107' && f.status === 'Open')).toHaveLength(1);
    expect(db().notifications.length).toBe(n0 + 1);
    expect(ingestFleetEvent(sup, demoFleetEvents(db()).unmapped).outcome).toBe('rejected');
  });
  it('AC20: gateway outage is visible, logged, and changes no status', () => {
    const before = availabilityCounts(db(), ALL);
    setGatewayOutage(u('U-ADM'), true);
    const r = ingestFleetEvent(u('U-SUP-A'), demoFleetEvents(db()).newAlert);
    expect(r.outcome).toBe('rejected');
    expect(availabilityCounts(db(), ALL)).toEqual(before);
    expect(detectExceptions(db(), ALL).some((e) => e.key === 'fleet:gateway')).toBe(true);
    const st = invoke(u('U-ADM'), 'get_fleet_sync_status', {});
    expect(st.ok && st.data.connection.health).toBe('Down');
  });
});

describe('AI: RAG, briefing, copilot', () => {
  it('RAG excludes the obsolete revision and reports the conflict', () => {
    const r = retrieve(db(), 'breakdown escalated site supervisor hours', { role: 'supervisor' });
    expect(r.hits[0].doc.revision).toBe('1');
    expect(r.excludedObsolete.some((h) => h.doc.revision === '0')).toBe(true);
    expect(r.conflicts.length).toBeGreaterThan(0);
  });
  it('briefing numbers are computed from records', () => {
    const b = generateBriefing(u('U-MM'), ALL);
    if ('error' in b) throw new Error(b.error);
    expect(b.headline).toContain('32 of 40 equipment units are operational (80% readiness)');
    expect(b.headline).toContain('Three assets are recorded in Breakdown status');
    expect(b.headline).toContain('GPU-024 has three logged similar faults');
    expect(b.headline).toContain('Two jobs are on hold because required parts are unavailable');
    expect(b.headline).toContain('Four PM instances are due today and two are overdue');
    expect(b.priorities[0].refs.length).toBeGreaterThan(0);
    // regenerate after a change reflects new data
    ingestFleetEvent(u('U-SUP-A'), demoFleetEvents(db()).newAlert);
    const b2 = generateBriefing(u('U-MM'), ALL);
    if ('error' in b2) throw new Error(b2.error);
    expect(b2.headline).toContain('31 of 40');
    expect(b2.dataVersion).toBeGreaterThan(b.dataVersion);
  });
  it('daily briefing automation is idempotent per day and scope', () => {
    const a = ensureDailyBriefing(u('U-SUP-A'), A)!;
    const b = ensureDailyBriefing(u('U-SUP-A'), A)!;
    expect(a.id).toBe(b.id);
    expect(db().briefings).toHaveLength(1);
  });
  it('AC09: Copilot on GPU-024 cites records and policy, separates facts from recommendation', () => {
    const ans = askCopilot(u('U-SUP-A'), 'Why is GPU-024 unavailable?', ALL);
    expect(ans.status).toBe('answered');
    const ids = ans.facts.flatMap((f) => f.refs.map((r) => r.id));
    for (const id of ['GPU-024', 'F-101', 'F-088', 'F-096']) expect(ids).toContain(id);
    expect(ans.citations.some((c) => c.startsWith('KB-'))).toBe(true);
    expect(ans.recommendation).toBeTruthy();
    expect(ans.actions[0].actionType).toBe('create_work_order_draft');
    expect(ans.mcpCallIds.length).toBeGreaterThan(0);
  });
  it('AC10: unsupported technical question returns an honest limitation', () => {
    const ans = askCopilot(u('U-SUP-A'), 'What are the OEM repair steps to fix GPU-024 voltage regulator?', ALL);
    expect(ans.status).toBe('limited');
    expect(ans.summary).toMatch(/no verified OEM/);
    expect(ans.citations).toHaveLength(0);
  });
  it('Copilot intents: readiness, PM, parts, candidates, scoped reviews', () => {
    const sup = u('U-MM');
    expect(askCopilot(sup, 'Which sites have the lowest GSE readiness?', ALL).summary).toMatch(/Demo Site C .*75\.0%/);
    expect(askCopilot(sup, 'What preventive maintenance is overdue today?', ALL).summary).toMatch(/Two PM instances are overdue and four are due today/);
    expect(askCopilot(sup, 'Which jobs are blocked by spare parts?', ALL).summary).toMatch(/Two jobs/);
    const cand = askCopilot(sup, 'Which technicians are qualified and available for WO-014?', ALL);
    expect(cand.actions[0]?.params?.technicianIds).toEqual(['T-11']); // M06 planning answers candidate questions with a slot preview
    expect(askCopilot(u('U-SUP-A'), 'Show pending quality reviews at Demo Site B.', A).status).toBe('denied');
    expect(askCopilot(u('U-SUP-B'), 'Show pending quality reviews at Demo Site B.', { ...ALL, siteIds: ['S-B'] }).status).toBe('answered');
    expect(askCopilot(sup, 'What is the weather tomorrow?', ALL).status).toBe('unsupported');
  });
  it('MCP read tools do not mutate operational data', () => {
    const v0 = db().dataVersion;
    for (const t of ['get_operations_snapshot', 'list_operational_exceptions', 'get_pm_due_list', 'get_inventory_blockers', 'get_pending_reviews', 'get_service_commitment_risks', 'get_fleet_sync_status', 'get_downtime_summary'])
      expect(invoke(u('U-MM'), t, {}).ok, t).toBe(true);
    expect(db().dataVersion).toBe(v0);
    expect(db().mcpLog.length).toBeGreaterThanOrEqual(8);
  });
});

describe('persistence and reset', () => {
  it('AC23/AC24: state persists through the store and reset restores seed and clock', () => {
    const sup = u('U-SUP-A');
    const pv = createPreview(sup, { actionType: 'create_work_order_draft', target: { kind: 'exception', id: 'breakdown:F-101' } });
    commitPreview(sup, pv.id);
    expect(db().workOrders).toHaveLength(33);
    expect(openWorkOrders(db(), ALL)).toHaveLength(26);
    store.reset();
    expect(db().workOrders).toHaveLength(32);
    expect(nowMs()).toBe(DEMO_EPOCH_MS);
    expect(availabilityCounts(db(), ALL).pct).toBe(80);
  });
  it('commitments use demo example values only', () => {
    expect(db().slaPolicies.every((p) => p.exampleOnly)).toBe(true);
    expect(commitments(db(), ALL).length).toBeGreaterThan(0);
  });
});
