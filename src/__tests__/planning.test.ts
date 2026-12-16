/**
 * M06 acceptance tests at the domain, service, MCP and agent layers.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { store } from '../data/store';
import { buildSeed } from '../data/seed';
import { extendWithM06 } from '../data/seed-planning';
import { HOUR, MIN, ms, nowMs, setClock } from '../domain/clock';
import { rosterCounts, type Scope } from '../domain/metrics';
import { buildPlan, capacityOf, conflicts, evaluateSlot, findSlot, liveSlots, netCapacity, overlaps, presence, slotEnd, slotOf, techChecks, today } from '../domain/planning';
import type { DB, User } from '../domain/types';
import { ActionError } from '../services/errors';
import { commitPreview, createPreview } from '../services/operations';
import { invoke } from '../ai/mcp';
import { askCopilot } from '../ai/agents';

const ALL: Scope = { siteIds: ['S-A', 'S-B', 'S-C'], period: 'today' };
const u = (id: string) => store.get().users.find((x) => x.id === id)! as User;
const db = () => store.get();
const wo = (id: string) => db().workOrders.find((w) => w.id === id)!;
const iso = (t: number) => new Date(t).toISOString();
const expectErr = (fn: () => unknown, code: string) => {
  try { fn(); } catch (e) { expect(e).toBeInstanceOf(ActionError); expect((e as ActionError).code).toBe(code); return; }
  throw new Error(`expected ${code}`);
};
const pv = (userId: string, actionType: string, id: string, params: Record<string, unknown> = {}, kind = 'workOrder') =>
  createPreview(u(userId), { actionType: actionType as never, target: { kind: kind as never, id }, params });
const failed = (p: { checks: { ok: boolean; label: string }[] }) => p.checks.filter((c) => !c.ok).map((c) => c.label);
const edit = (fn: (d: DB) => void) => { const d = structuredClone(store.get()); fn(d); store._replace(d); setClock(d.clockMs); };
const passed = (checks: { ok: boolean; label: string }[], re: RegExp) => checks.find((c) => re.test(c.label))?.ok;

beforeEach(() => { const d = buildSeed(Date.now()); store._replace(d); setClock(d.clockMs); });

describe('M06 baseline, capacity and intervals', () => {
  it('AC01: roster reconciles with M01 (12 staff, 7 booked, 3 available, 2 off) and seed is idempotent', () => {
    const r = rosterCounts(db(), ALL);
    expect([r.total, r.occupied, r.available, r.offShift]).toEqual([12, 7, 3, 2]);
    const p = db().technicians.map((t) => presence(db(), t));
    expect(p.filter((x) => x === 'Booked now').length).toBe(7);
    expect(p.filter((x) => x === 'Off shift').length).toBe(2);
    const n = db().rosters.length; extendWithM06(db()); expect(db().rosters.length).toBe(n);
    expect(db().workOrders.length).toBe(32);
    expect(conflicts(db(), u('U-MM')).filter((c) => c.severity === 'Hard').map((c) => c.type)).toEqual(['Outside roster']); // T-10 over capacity, matches the M01 flag
  });
  it('AC15–AC17: 480 roster less 30 break = 450 net; 180 booked = 40%, 270 left; draft separate; zero roster = N/A', () => {
    const c = capacityOf(db(), 'T-02', today());
    expect([c.rosterMin, c.netMin, c.bookedMin, c.remainingMin, c.loadPct]).toEqual([480, 450, 180, 270, 40]);
    const s = ms(slotOf(db(), 'WO-013')!.end);
    const d = capacityOf(db(), 'T-02', today(), [[s, s + 60 * MIN]]);
    expect([d.bookedMin, d.draftMin, d.loadPct]).toEqual([180, 60, 40]);
    const H = HOUR;
    expect(netCapacity([[0, 8 * H]], [[4 * H, 4.5 * H], [4.25 * H, 4.5 * H]], [[0, 2 * H], [1 * H, 3 * H]]).bookedMin).toBe(180); // overlaps counted once
    expect(netCapacity([], [], []).loadPct).toBeNull();
  });
  it('AC09/AC10: adjacent slots allowed; overnight shift spans midnight with correct duration', () => {
    expect(overlaps([0, 10], [10, 20])).toBe(false);
    const end = ms(slotOf(db(), 'WO-011')!.end); // T-03 free after WO-011
    expect(passed(techChecks(db(), wo('WO-007'), 'T-03', end, end + HOUR), /overlapping booking/)).toBe(true);
    const r = db().rosters.find((x) => x.technicianId === 'T-12')!;
    expect(ms(r.end) - ms(r.start)).toBe(8.5 * HOUR);
    expect(new Date(ms(r.end) + 3 * HOUR).getUTCDate()).not.toBe(new Date(ms(r.start) + 3 * HOUR).getUTCDate());
    const e = slotEnd(db(), 'T-12', ms(r.end) - 90 * MIN, 60);
    expect(e).toBe(ms(r.end) - 30 * MIN);
  });
});

describe('M06 eligibility (hard constraints)', () => {
  it('AC05–AC08: valid candidate, missing skill, off shift, other site, overlap', () => {
    const f = findSlot(db(), wo('WO-014'), nowMs(), nowMs() + 6 * HOUR);
    expect(f.slot?.techIds).toEqual(['T-11']);
    const at = f.slot!.start, e = f.slot!.end;
    const fails = (t: string) => techChecks(db(), wo('WO-014'), t, at, e).filter((c) => !c.ok).map((c) => c.label);
    expect(fails('T-11')).toEqual([]);
    expect(fails('T-10')).toContain('No overlapping booking for this technician');
    expect(fails('T-12')).toContain('Rostered for the whole slot');
    expect(fails('T-07')).toContain('Same site as the job');
    expect(fails('T-04')).toEqual(expect.arrayContaining(['Same site as the job']));
    expect(techChecks(db(), wo('WO-007'), 'T-04', nowMs(), nowMs() + HOUR).find((c) => /BTT qualification/.test(c.label))?.ok).toBe(false);
  });
  it('AC04/AC06: unverified qualification and expiry during the slot exclude the candidate', () => {
    const t = nowMs() + 4.5 * HOUR; // T-01 GPU authorisation expires at +5 h
    expect(passed(techChecks(db(), wo('WO-013'), 'T-01', t, t + HOUR), /GPU qualification/)).toBe(false);
    expect(passed(techChecks(db(), wo('WO-013'), 'T-01', nowMs() + 3 * HOUR, nowMs() + 4 * HOUR), /GPU qualification/)).toBe(true);
    expect(techChecks(db(), wo('WO-006'), 'T-08', nowMs(), nowMs() + HOUR).find((c) => /GPU qualification/.test(c.label))?.detail).toMatch(/unverified/);
  });
  it('AC12–AC14: bay capacity, incompatible bay, multi-person staffing', () => {
    const t = nowMs() + HOUR;
    expect(passed(evaluateSlot(db(), wo('WO-007'), ['T-03'], t, t + HOUR, 'BAY-A01').checks, /Bay-01 has free capacity/)).toBe(false);
    expect(passed(evaluateSlot(db(), wo('WO-007'), ['T-03'], t, t + HOUR, 'BAY-A02').checks, /Bay-02 has free capacity/)).toBe(true);
    edit((d) => d.jobReqs.push({ workOrderId: 'WO-013', resourceType: 'Workshop bay', source: 'test' }));
    expect(passed(evaluateSlot(db(), wo('WO-013'), ['T-02'], t, t + HOUR, 'BAY-A02').checks, /compatible/)).toBe(false);
    expect(passed(evaluateSlot(db(), wo('WO-008'), ['T-07'], t, t + HOUR).checks, /headcount/)).toBe(false);
    expect(findSlot(db(), wo('WO-008'), nowMs(), nowMs() + 48 * HOUR).slot).toBeUndefined();
  });
  it('AC27: in-progress jobs are frozen', () => {
    const p = pv('U-MM', 'plan_slot_change', 'WO-015', { technicianIds: ['T-02'], start: iso(nowMs() + 3 * HOUR) });
    expect(failed(p)).toContain('WO-015: Job is in a plannable state');
  });
});

describe('M06 governed changes', () => {
  it('AC19/AC20/AC34/AC18: preview does not mutate; approved slot updates M05 once; replay is a no-op', () => {
    const f = findSlot(db(), wo('WO-014'), nowMs(), nowMs() + 6 * HOUR).slot!;
    const before = { slots: db().planSlots.length, due: wo('WO-014').dueAt, logged: wo('WO-014').loggedHours, labor: db().woLabor.length };
    const p = pv('U-SUP-C', 'plan_slot_change', 'WO-014', { technicianIds: f.techIds, start: iso(f.start), end: iso(f.end) });
    expect(failed(p)).toEqual([]);
    expect(db().planSlots.length).toBe(before.slots);
    const r = commitPreview(u('U-SUP-C'), p.id);
    expect(wo('WO-014').status).toBe('Assigned');
    expect(wo('WO-014').assignedTechnicianId).toBe('T-11');
    expect(slotOf(db(), 'WO-014')!.technicianIds).toEqual(['T-11']);
    expect([wo('WO-014').dueAt, wo('WO-014').loggedHours, db().woLabor.length]).toEqual([before.due, before.logged, before.labor]);
    const notes = db().notifications.filter((n) => n.dedupeKey.startsWith(`slot:${slotOf(db(), 'WO-014')!.id}`)).length;
    expect(notes).toBe(1);
    const again = commitPreview(u('U-SUP-C'), p.id);
    expect(again.replayed).toBe(true);
    expect(db().planSlots.length).toBe(before.slots + 1);
    expect(r.resultRef).toBe('WO-014');
    expect(rosterCounts(db(), ALL).available).toBe(2); // M01 reflects the new booking
  });
  it('AC21: planner cannot publish directly; technician cannot propose', () => {
    const f = findSlot(db(), wo('WO-014'), nowMs(), nowMs() + 6 * HOUR).slot!;
    expectErr(() => commitPreview(u('U-PLN'), pv('U-PLN', 'plan_slot_change', 'WO-014', { technicianIds: f.techIds, start: iso(f.start) }).id), 'unauthorized');
    expectErr(() => commitPreview(u('U-TEC'), pv('U-TEC', 'plan_propose', 'plan', { changes: [] }, 'new').id), 'unauthorized');
    expect(wo('WO-014').status).toBe('Triaged');
  });
  it('AC22/AC23/AC25: batch plan never double-books; stale publish is refused; late slot keeps the due target', () => {
    const plan = buildPlan(db(), u('U-PLN'), { from: nowMs(), to: nowMs() + 30 * HOUR });
    const all = [...liveSlots(db()), ...plan.changes] as { technicianIds: string[]; start?: string; end?: string; workOrderId: string }[];
    for (const a of plan.changes) for (const b of all) if (a !== b && a.workOrderId !== b.workOrderId && a.technicianIds.some((t) => b.technicianIds.includes(t))) expect(overlaps([ms(a.start!), ms(a.end!)], [ms(b.start!), ms(b.end!)])).toBe(false);
    expect(plan.skipped.map((s) => s.workOrderId)).toEqual(expect.arrayContaining(['WO-008', 'WO-006', 'WO-021', 'WO-001']));
    expect(plan.changes.map((c) => c.workOrderId)).toEqual(expect.arrayContaining(['WO-014', 'WO-007']));
    const propose = commitPreview(u('U-PLN'), pv('U-PLN', 'plan_propose', 'plan', { changes: plan.changes, skipped: plan.skipped }, 'new').id);
    expect(wo('WO-014').status).toBe('Triaged'); // nothing assigned before approval
    const pub = pv('U-SUP-C', 'plan_publish', propose.resultRef, {}, 'plan');
    // someone else changes the schedule first
    const t = ms(slotOf(db(), 'WO-013')!.end);
    commitPreview(u('U-MM'), pv('U-MM', 'plan_slot_change', 'WO-013', { technicianIds: ['T-02'], start: iso(t + HOUR) }).id);
    expectErr(() => commitPreview(u('U-SUP-C'), pub.id), 'stale_snapshot');
    expect(wo('WO-014').status).toBe('Triaged');
    // late slot: due target stays, warning shown
    edit((d) => { d.workOrders.find((w) => w.id === 'WO-007')!.dueAt = iso(nowMs() + 30 * MIN); });
    const end = ms(slotOf(db(), 'WO-011')!.end);
    const late = pv('U-SUP-A', 'plan_slot_change', 'WO-007', { technicianIds: ['T-03'], start: iso(end), resourceId: 'BAY-A02' });
    expect(late.warnings.join(' ')).toMatch(/after the due target/);
    const due = wo('WO-007').dueAt;
    commitPreview(u('U-SUP-A'), late.id);
    expect(wo('WO-007').dueAt).toBe(due);
  });
  it('AC29/AC35: approved absence flags slots without reassigning; technician sees and acknowledges only their own', () => {
    const s = slotOf(db(), 'WO-011')!;
    const req = commitPreview(u('U-TEC'), pv('U-TEC', 'roster_exception_request', 'T-03', { kind: 'Absence', start: s.start, end: s.end, reason: 'Medical appointment (demo)' }, 'technician').id);
    expectErr(() => commitPreview(u('U-TEC'), pv('U-TEC', 'roster_exception_request', 'T-01', { kind: 'Absence', start: s.start, end: s.end, reason: 'Not mine to request' }, 'technician').id), 'unauthorized');
    commitPreview(u('U-SUP-A'), pv('U-SUP-A', 'roster_exception_decide', req.resultRef, { decision: 'Approved' }, 'rosterException').id);
    expect(conflicts(db(), u('U-MM')).some((c) => c.type === 'Absence affects slot' && c.workOrderIds.includes('WO-011'))).toBe(true);
    expect(wo('WO-011').assignedTechnicianId).toBe('T-03');
    expect(db().notifications.some((n) => n.ruleId === 'AR-36')).toBe(true);
    const own = commitPreview(u('U-TEC'), pv('U-TEC', 'schedule_ack', slotOf(db(), 'WO-016')!.id, { kind: 'Acknowledged' }, 'planSlot').id);
    expect(own.resultRef).toBe('WO-016');
    expect(wo('WO-016').status).toBe('In Progress');
    expectErr(() => commitPreview(u('U-TEC'), pv('U-TEC', 'schedule_ack', slotOf(db(), 'WO-015')!.id, { kind: 'Acknowledged' }, 'planSlot').id), 'unauthorized');
  });
  it('M05 assignment writes the shared slot (no forked schedule)', () => {
    commitPreview(u('U-SUP-C'), pv('U-SUP-C', 'wo_assign', 'WO-014', { technicianId: 'T-11' }).id);
    expect(slotOf(db(), 'WO-014')?.technicianIds).toEqual(['T-11']);
  });
  it('v15 saves migrate in place', () => {
    const d = buildSeed(Date.now()) as unknown as Record<string, unknown>;
    for (const k of ['rosters', 'quals', 'planResources', 'jobReqs', 'planSlots', 'plans', 'rosterExceptions', 'scheduleAcks']) delete d[k];
    extendWithM06(d as unknown as DB);
    expect((d as unknown as DB).planSlots.length).toBe(11);
  });
});

describe('M06 MCP, RAG and Copilot', () => {
  it('AC33/AC21: MCP preview does not mutate; planner cannot publish via MCP; technician roster is private', () => {
    const n = db().planSlots.length;
    const r = invoke(u('U-PLN'), 'preview_schedule_plan', { submit: true });
    expect(r.ok).toBe(true);
    expect(db().planSlots.length).toBe(n);
    const prop = invoke(u('U-PLN'), 'submit_plan_for_approval', { previewId: (r as any).data.preview.id });
    expect(prop.ok).toBe(true);
    const pubPv = invoke(u('U-PLN'), 'preview_publish_plan', { planId: (prop as any).data.resultRef });
    const denied = invoke(u('U-PLN'), 'approve_publish_plan', { previewId: (pubPv as any).data.id });
    expect(denied.ok).toBe(false);
    if (!denied.ok) expect(denied.error.code).toBe('unauthorized');
    const ros = invoke(u('U-TEC'), 'list_roster', {});
    expect(ros.ok && (ros.data.entries as any[]).every((e) => e.technicianId === 'T-03')).toBe(true);
    expect(invoke(u('U-TEC'), 'get_technician_capacity', { technicianId: 'T-01' }).ok).toBe(false);
    expect(invoke(u('U-SUP-B'), 'get_candidate_eligibility', { jobId: 'WO-014' }).ok).toBe(false);
    // another site's supervisor can neither reject nor see the audit trail of a Site C plan
    const planId = (prop as any).data.resultRef;
    expect(failed(pv('U-SUP-B', 'plan_reject', planId, { note: 'Not my site to reject' }, 'plan'))).toContain('Plan sites inside your scope');
    const act = invoke(u('U-SUP-B'), 'get_schedule_activity', {});
    expect(act.ok && (act.data.audit as any[]).some((a) => a.entityId === planId)).toBe(false);
  });
  it('AC31/AC32: current policy cited; superseded and restricted excluded', () => {
    const r = invoke(u('U-PLN'), 'query_planning_knowledge', { query: 'overtime extend shift roster' });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect((r.data.hits as any[]).some((h) => h.id.startsWith('KB-PLN-009@2'))).toBe(true);
    expect((r.data.hits as any[]).some((h) => h.id.startsWith('KB-PLN-009@1') || h.doc === 'KB-PLN-011')).toBe(false);
  });
  it('AC30: Copilot ranks only after hard constraints and proposes a preview, not a commit', () => {
    const a = askCopilot(u('U-MM'), 'Who is qualified and free for WO-014?', ALL);
    expect(a.summary).toMatch(/T-11/);
    expect(a.facts.some((f) => /excluded/.test(f.text))).toBe(true);
    expect(a.actions[0].actionType).toBe('plan_slot_change');
    expect(wo('WO-014').status).toBe('Triaged');
    expect(askCopilot(u('U-PLN'), 'Can we use overtime to finish today?', ALL).summary).toMatch(/superseded/);
    expect(askCopilot(u('U-PLN'), "Plan today's unassigned work", ALL).summary).toMatch(/What-if plan/);
  });
});
