/**
 * M12 acceptance tests: readiness vs rental pool, deterministic candidate gates (breakdown,
 * awaiting release, overlap, planned work, PM, rights, applicability), reservation idempotency and
 * concurrency, stale previews, partial allocation, handover/return/review through shared asset
 * rules, extension conflicts, replacement, customer isolation, utilization/forecast, RAG scope
 * and AI/MCP limits (no self-confirmation, no release).
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { store } from '../data/store';
import { buildSeed } from '../data/seed';
import { DAY, HOUR, nowMs, setClock } from '../domain/clock';
import { candidatesFor, customerRentalView, demandProgress, fleetForecast, fleetMetrics, rentalState, utilization } from '../domain/rental';
import type { User } from '../domain/types';
import { ActionError } from '../services/errors';
import { commitPreview, createPreview } from '../services/operations';
import { invoke } from '../ai/mcp';
import { askFleet, draftDemand } from '../ai/rental-agent';

const u = (id: string) => store.get().users.find((x) => x.id === id)! as User;
const db = () => store.get();
const ALL = ['S-A', 'S-B', 'S-C'];
const pv = (userId: string, actionType: string, kind: string, id: string, params: Record<string, unknown> = {}, via: 'UI' | 'MCP' = 'UI') =>
  createPreview(u(userId), { actionType: actionType as never, target: { kind: kind as never, id }, params }, via);
const go = (userId: string, actionType: string, kind: string, id: string, params: Record<string, unknown> = {}) => commitPreview(u(userId), pv(userId, actionType, kind, id, params).id);
const failed = (p: ReturnType<typeof pv>) => p.checks.filter((c) => !c.ok).map((c) => c.label);
const code = (fn: () => unknown) => { try { fn(); } catch (e) { expect(e).toBeInstanceOf(ActionError); return (e as ActionError).code; } return 'none'; };
const ready = () => { const m = fleetMetrics(db(), u('U-OPS')); return `${m.ready.length}/${m.active.length}`; };
const cands = (id: string) => { const d = db().rentalDemands.find((x) => x.id === id)!; return candidatesFor(db(), { customerId: d.customerId, siteId: d.siteId, typeId: d.typeId, modelIds: d.modelIds, start: d.start, end: d.end }, ALL); };
const field = (code: string, extra: Record<string, unknown> = {}) => ({ scannedCode: code, condition: 'Visually normal, no damage seen', evidence: ['photo-1.jpg'], acknowledgedBy: 'Ramp lead (demo)',
  checklist: ['Unit ID label matches the assignment', 'Visible body and panels condition', 'Cables, hoses and connectors (visual)', 'Warning labels and lights present'].map((item) => ({ item, result: 'OK' })), ...extra });
const submit = (userId: string, p: Record<string, unknown>) => go(userId, 'rnt_demand_submit', 'new', 'rental-demand', { quantity: 1, purpose: 'Test demand window', ...p });
const iso = (h: number) => new Date(nowMs() + h * HOUR).toISOString();

beforeEach(() => { store._replace(buildSeed(Date.now())); setClock(store.get().clockMs); });

describe('M12 pool, calendar and deterministic evaluator', () => {
  it('keeps readiness 32/40 and derives a separate approved rental pool', () => {
    expect(db().schemaVersion).toBeGreaterThanOrEqual(22);
    const m = fleetMetrics(db(), u('U-OPS'));
    expect(ready()).toBe('32/40');
    expect(m.pool.length).toBe(14);
    expect(m.freeNow.map((a) => a.id).sort()).toEqual(['BTT-103', 'GPU-020', 'PBT-406']);
    expect(m.overdue.map((r) => r.id)).toEqual(['RNT-0015']);
    expect(m.review.map((r) => r.id)).toEqual(['RNT-0013']);
  });

  it('Scenario A: blocks breakdown, booked and planned-work units; one eligible GPU with sources', () => {
    const c = cands('RD-001');
    expect(c.eligible.map((x) => x.assetId)).toEqual(['GPU-020']);
    const why = (id: string) => c.blocked.find((x) => x.assetId === id)!.gates.filter((g) => g.state === 'Blocked').map((g) => g.label);
    expect(why('GPU-024')).toContain('Technical readiness');
    expect(why('GPU-025')).toEqual(['No overlapping booking or assignment']);
    expect(why('GPU-027')).toContain('No planned maintenance in the window');
    expect(c.blocked.find((x) => x.assetId === 'GPU-025')!.gates.find((g) => g.state === 'Blocked')!.ref).toEqual({ kind: 'rental', id: 'RNT-0012' });
    expect(c.noRights.length).toBeGreaterThan(0); // customer/leased units are never offered
    expect(c.noRights.every((x) => x.gates.some((g) => g.label === 'Approved rental rights' && g.state === 'Blocked'))).toBe(true);
  });

  it('awaiting release, unverified applicability, PM inside the window and transfer need are never Eligible', () => {
    const b = candidatesFor(db(), { customerId: 'C-04', siteId: 'S-B', typeId: 'BLT', start: iso(4), end: iso(10) }, ALL);
    expect(b.blocked.find((x) => x.assetId === 'BLT-206')!.gates.find((g) => g.label === 'Technical readiness')!.state).toBe('Blocked');
    expect(cands('RD-005').eligible).toEqual([]); // PST-303 wrong model and unverified; PST-305 not approved for S-C
    const acu = cands('RD-004').conditional.find((x) => x.assetId === 'ACU-502')!;
    expect(acu.gates.find((g) => g.label === 'PM obligation')!.state).toBe('Conditional');
    expect(cands('RD-003').conditional.map((x) => x.assetId)).toEqual(['BTT-103']);
  });

  it('a site-scoped coordinator never sees units, holds or bookings at other sites', () => {
    const r = invoke(u('U-SUP-B'), 'search_fleet_candidates', { demandId: 'RD-001' });
    const seen = r.ok ? [...r.data.eligible, ...r.data.conditional, ...r.data.blocked].map((x: any) => x.assetId).concat(r.data.excludedNoRights) : [];
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((id: string) => db().assets.find((a) => a.id === id)!.siteId === 'S-B')).toBe(true);
    expect(JSON.stringify(r.ok && r.data)).not.toContain('F-101'); // GPU-024's fault at S-A
    expect(invoke(u('U-SUP-B'), 'search_fleet_candidates', { typeId: 'GPU', siteId: 'S-A' }).ok).toBe(false);
    expect(failed(pv('U-SUP-B', 'rnt_reserve', 'rentalDemand', 'RD-001', { assetIds: ['GPU-024'], key: 'k-scope-1' }))).toContain('GPU-024: unit inside your site scope');
  });

  it('adjacent intervals respect the configured turnaround buffer', () => {
    const r = db().rentals.find((x) => x.id === 'RNT-0017')!; // PBT-406 tomorrow
    const ask = (s: number, e: number) => candidatesFor(db(), { customerId: 'C-01', siteId: 'S-A', typeId: 'PBT', start: new Date(new Date(r.end).getTime() + s * 60_000).toISOString(), end: new Date(new Date(r.end).getTime() + e * 60_000).toISOString() }, ALL).eligible.map((x) => x.assetId);
    expect(ask(0, 120)).toEqual([]); // exact next start: blocked by the 60 min buffer
    expect(ask(60, 180)).toEqual(['PBT-406']);
  });
});

describe('M12 demand and reservation', () => {
  it('customer demand is scoped, persisted once, and books nothing', () => {
    expect(failed(pv('U-CUS-B', 'rnt_demand_submit', 'new', 'rental-demand', { siteId: 'S-B', typeId: 'GPU', quantity: 1, start: iso(5), end: iso(9), purpose: 'Need a GPU', submitKey: 'k-cd-01' }))).toContain('Site is one you are authorized for');
    const before = db().rentals.length;
    const r1 = submit('U-CUS-B', { siteId: 'S-A', typeId: 'GPU', start: iso(5), end: iso(9), submitKey: 'k-cd-02', original: 'need a power unit at 1pm', aiDrafted: true });
    const r2 = submit('U-CUS-B', { siteId: 'S-A', typeId: 'GPU', start: iso(5), end: iso(9), submitKey: 'k-cd-02' });
    expect(r2.resultRef).toBe(r1.resultRef);
    expect(r2.replayed).toBe(true);
    const d = db().rentalDemands.find((x) => x.id === r1.resultRef)!;
    expect([d.customerId, d.source, d.status, d.original]).toEqual(['C-03', 'Customer portal', 'Submitted', 'need a power unit at 1pm']);
    expect(db().rentals.length).toBe(before);
  });

  it('confirms an eligible reservation, replays the same key, and refuses double booking', () => {
    const before = db().assets.find((a) => a.id === 'GPU-020')!.availability;
    const r1 = go('U-OPS', 'rnt_reserve', 'rentalDemand', 'RD-001', { assetIds: ['GPU-020'], key: 'k-rsv-001' });
    const r2 = go('U-OPS', 'rnt_reserve', 'rentalDemand', 'RD-001', { assetIds: ['GPU-020'], key: 'k-rsv-001' });
    expect(r2.resultRef).toBe(r1.resultRef);
    expect(r2.replayed).toBe(true);
    const rn = db().rentals.find((r) => r.id === r1.resultRef)!;
    expect([rn.status, rn.assetId, rn.customerId]).toEqual(['Booked', 'GPU-020', 'C-01']);
    expect(db().assets.find((a) => a.id === 'GPU-020')!.availability).toBe(before);
    expect(ready()).toBe('32/40');
    expect(demandProgress(db(), db().rentalDemands.find((d) => d.id === 'RD-001')!).state).toBe('Allocated');
    // another demand for the same window cannot take GPU-020
    const other = submit('U-OPS', { customerId: 'C-03', siteId: 'S-B', typeId: 'GPU', start: db().rentalDemands[0].start, end: db().rentalDemands[0].end, submitKey: 'k-cd-03' }).resultRef;
    go('U-SUP-B', 'rnt_demand_review', 'rentalDemand', other, { decision: 'approve' });
    expect(failed(pv('U-OPS', 'rnt_reserve', 'rentalDemand', other, { assetIds: ['GPU-020'], key: 'k-rsv-002' }))).toContain('GPU-020: deterministic constraints Eligible');
  });

  it('simultaneous previews on one asset: one commit wins, the other is rejected', () => {
    const d1 = db().rentalDemands.find((d) => d.id === 'RD-001')!;
    const other = submit('U-OPS', { customerId: 'C-03', siteId: 'S-B', typeId: 'GPU', start: d1.start, end: d1.end, submitKey: 'k-cd-04' }).resultRef;
    go('U-SUP-B', 'rnt_demand_review', 'rentalDemand', other, { decision: 'approve' });
    const a = pv('U-OPS', 'rnt_reserve', 'rentalDemand', 'RD-001', { assetIds: ['GPU-020'], key: 'k-par-1' });
    const b = pv('U-SUP-B', 'rnt_reserve', 'rentalDemand', other, { assetIds: ['GPU-020'], key: 'k-par-2' });
    expect(a.checks.every((c) => c.ok) && b.checks.every((c) => c.ok)).toBe(true);
    commitPreview(u('U-OPS'), a.id);
    expect(code(() => commitPreview(u('U-SUP-B'), b.id))).toBe('validation');
    expect(db().rentals.filter((r) => r.assetId === 'GPU-020' && r.status === 'Booked').length).toBe(1);
  });

  it('a hold raised after the preview makes the commit fail and changes nothing', () => {
    const p = pv('U-OPS', 'rnt_reserve', 'rentalDemand', 'RD-001', { assetIds: ['GPU-020'], key: 'k-stale-1' });
    store.transact(u('U-QA'), 'UI', (d) => { d.holds.push({ id: 'EH-099', assetId: 'GPU-020', source: 'Manual', reason: 'Test hold after preview', state: 'Active', ownerRole: 'quality', siteId: 'S-B', openedBy: 'U-QA', openedAt: new Date(nowMs()).toISOString() }); });
    expect(code(() => commitPreview(u('U-OPS'), p.id))).toBe('validation');
    expect(db().rentals.some((r) => r.idempotencyKey?.startsWith('rsv:k-stale-1'))).toBe(false);
  });

  it('partial allocation stays explicit and conditional units cannot be confirmed', () => {
    const d = db().rentalDemands.find((x) => x.id === 'RD-003')!;
    expect(demandProgress(db(), d)).toMatchObject({ allocated: 1, remaining: 2, state: 'Partially Allocated' });
    expect(failed(pv('U-OPS', 'rnt_reserve', 'rentalDemand', 'RD-003', { assetIds: ['BTT-103'], key: 'k-part-1' }))).toContain('BTT-103: deterministic constraints Eligible');
    expect(failed(pv('U-OPS', 'rnt_reserve', 'rentalDemand', 'RD-003', { assetIds: ['BTT-103', 'BTT-108', 'BTT-101'], key: 'k-part-2' }))).toContain('Units chosen within the remaining quantity (2 of 3)');
  });

  it('cancellation before handover releases only that interval with a reason', () => {
    expect(failed(pv('U-OPS', 'rnt_cancel', 'rental', 'RNT-0017', { reason: '' }))).toContain('Cancellation reason recorded');
    go('U-OPS', 'rnt_cancel', 'rental', 'RNT-0017', { reason: 'Customer schedule changed' });
    expect(db().rentals.find((r) => r.id === 'RNT-0017')!.status).toBe('Cancelled');
    expect(cands('RD-002').eligible.map((x) => x.assetId)).toEqual(['PBT-406']);
    expect(failed(pv('U-OPS', 'rnt_cancel', 'rental', 'RNT-0012', { reason: 'Not allowed on hire' }))).toContain('Reservation not yet handed over');
  });
});

describe('M12 handover, return and review', () => {
  const reserve = () => go('U-OPS', 'rnt_reserve', 'rentalDemand', 'RD-001', { assetIds: ['GPU-020'], key: 'k-ho-rsv' }).resultRef;

  it('handover blocks wrong unit, missing evidence and offline; a valid one sets In Use without changing readiness', () => {
    const id = reserve();
    expect(failed(pv('U-SUP-B', 'rnt_handover', 'rental', id, field('GPU-021')))).toContain('Scanned or typed unit code matches the assignment');
    expect(failed(pv('U-SUP-B', 'rnt_handover', 'rental', id, field('GPU-020', { evidence: [] })))).toContain('At least one photo attached');
    expect(failed(pv('U-SUP-B', 'rnt_handover', 'rental', id, field('GPU-020', { checklist: [] })))).toContain('Every checklist item observed (HRC-01 rev 1 (generic demo checklist, not an OEM procedure))');
    expect(failed(pv('U-SUP-B', 'rnt_handover', 'rental', id, field('GPU-020', { offline: true })))).toContain('Online server validation (no offline handover or return)');
    go('U-SUP-B', 'rnt_handover', 'rental', id, field(' gpu-020 '));
    const r = db().rentals.find((x) => x.id === id)!;
    expect(r.status).toBe('On hire');
    expect(db().assets.find((a) => a.id === 'GPU-020')!.availability).toBe('In Use');
    expect(ready()).toBe('32/40');
    expect(db().handovers.find((h) => h.id === r.handoverId)!.acknowledgedBy).toBe('Ramp lead (demo)');
  });

  it('return of the wrong unit is rejected; a return holds the unit until an authorized review releases it', () => {
    expect(failed(pv('U-TEC', 'rnt_return', 'rental', 'RNT-0015', field('PST-303')))).toContain('Scanned or typed unit code matches the assignment');
    go('U-TEC', 'rnt_return', 'rental', 'RNT-0015', field('PST-301', { discrepancy: 'Scuff on lower step' }));
    const r = db().rentals.find((x) => x.id === 'RNT-0015')!;
    expect(r.status).toBe('Returned');
    expect(db().assets.find((a) => a.id === 'PST-301')!.availability).toBe('Awaiting Authorized Release');
    expect(ready()).toBe('31/40');
    expect(fleetMetrics(db(), u('U-OPS')).freeNow.some((a) => a.id === 'PST-301')).toBe(false);
    // the person who recorded the return cannot review; quality has no release authority
    expect(failed(pv('U-QA', 'rnt_return_review', 'rental', 'RNT-0015', { decision: 'accept', note: 'Scuff is cosmetic only' }))).toContain('Your release authority covers this asset (M08)');
    go('U-SUP-A', 'rnt_return_review', 'rental', 'RNT-0015', { decision: 'accept', note: 'Scuff is cosmetic only; accepted' });
    expect(db().assets.find((a) => a.id === 'PST-301')!.availability).toBe('Available');
    expect(db().rentals.find((x) => x.id === 'RNT-0015')!.status).toBe('Closed');
    expect(db().releases.at(-1)!.reason).toContain('RNT-0015');
    expect(ready()).toBe('32/40');
  });

  it('accepting a return does not override other holds or active work (BLT-206 stays held)', () => {
    go('U-MM', 'rnt_return_review', 'rental', 'RNT-0013', { decision: 'accept', note: 'Return condition matches the report' });
    expect(db().assets.find((a) => a.id === 'BLT-206')!.availability).toBe('Awaiting Authorized Release');
    expect(db().holds.find((h) => h.id === 'EH-001')!.state).toBe('Active');
  });

  it('routing a return to maintenance keeps the hold and drafts an inspection job', () => {
    go('U-TEC', 'rnt_return', 'rental', 'RNT-0015', field('PST-301'));
    const res = go('U-QA', 'rnt_return_review', 'rental', 'RNT-0015', { decision: 'maintenance', note: 'Check handrail fixings before reuse' });
    const r = db().rentals.find((x) => x.id === 'RNT-0015')!;
    expect(r.review?.workOrderId).toMatch(/^WO-/);
    expect(db().holds.find((h) => h.id === r.returnHoldId)!.state).toBe('Active');
    expect(res.message).toContain('Awaiting Authorized Release');
  });
});

describe('M12 extension and replacement', () => {
  it('a conflicting extension is refused and dates stay; a conflict-free one keeps the original end', () => {
    const r = db().rentals.find((x) => x.id === 'RNT-0012')!;
    const end = r.end;
    const p = pv('U-SUP-B', 'rnt_extend', 'rental', 'RNT-0012', { newEnd: new Date(new Date(end).getTime() + 12 * HOUR).toISOString(), reason: 'Customer asked for more time' });
    expect(failed(p)).toContain('Extension window: No overlapping booking or assignment');
    expect(db().rentals.find((x) => x.id === 'RNT-0012')!.end).toBe(end);
    const r14 = db().rentals.find((x) => x.id === 'RNT-0014')!;
    const ne = new Date(new Date(r14.end).getTime() + DAY).toISOString();
    go('U-SUP-B', 'rnt_extend', 'rental', 'RNT-0014', { newEnd: ne, reason: 'Charter extended one day' });
    const after = db().rentals.find((x) => x.id === 'RNT-0014')!;
    expect([after.end, after.originalEnd]).toEqual([ne, r14.end]);
  });

  it('an extension across a PM due date is refused; the PM due date is unchanged', () => {
    const id = go('U-OPS', 'rnt_reserve', 'rentalDemand', 'RD-001', { assetIds: ['GPU-020'], key: 'k-pm-ext' }).resultRef;
    const due = db().pmInstances.find((i) => i.assetId === 'GPU-020' && i.status === 'Scheduled')!.dueAt;
    expect(failed(pv('U-OPS', 'rnt_extend', 'rental', id, { newEnd: iso(24), reason: 'Longer turnaround' }))).toContain('Extension window: PM obligation');
    expect(db().pmInstances.find((i) => i.assetId === 'GPU-020' && i.status === 'Scheduled')!.dueAt).toBe(due);
  });

  it('replacement needs a validated fault and an eligible unit; the original stays linked and on hire', () => {
    expect(rentalState(db(), db().rentals.find((x) => x.id === 'RNT-0014')!)).toBe('Affected by fault');
    const plan = invoke(u('U-SUP-B'), 'draft_replacement_plan', { rentalId: 'RNT-0014' });
    expect(plan.ok && plan.data.options.map((o: any) => o.assetId)).toEqual(['BTT-103']);
    expect(failed(pv('U-SUP-B', 'rnt_replace', 'rental', 'RNT-0014', { assetId: 'BTT-102', key: 'k-rpl-0' }))).toContain('Replacement unit inside your site scope'); // BTT-102 is at S-A, outside U-SUP-B's scope
    expect(failed(pv('U-SUP-B', 'rnt_replace', 'rental', 'RNT-0016', { assetId: 'BTT-103', key: 'k-rpl-x' }))).toContain('Assignment is on hire');
    const rep = go('U-SUP-B', 'rnt_replace', 'rental', 'RNT-0014', { assetId: 'BTT-103', key: 'k-rpl-1' }).resultRef;
    const orig = db().rentals.find((x) => x.id === 'RNT-0014')!;
    expect([orig.status, orig.replacedBy, rentalState(db(), orig)]).toEqual(['On hire', rep, 'Replacement pending']);
    expect(db().workOrders.find((w) => w.id === 'WO-023')!.status).toBe('On Hold'); // original fault/job untouched
    expect(db().rentals.find((x) => x.id === rep)!).toMatchObject({ status: 'Booked', assetId: 'BTT-103', replaces: 'RNT-0014' });
    expect(go('U-SUP-B', 'rnt_replace', 'rental', 'RNT-0014', { assetId: 'BTT-103', key: 'k-rpl-1' }).replayed).toBe(true);
    expect(demandProgress(db(), { id: 'none', quantity: 1, status: 'Reviewed' } as never).allocated).toBe(0);
    const gpu = invoke(u('U-SUP-B'), 'draft_replacement_plan', { rentalId: 'RNT-0012' });
    expect(gpu.ok && gpu.data.summary).toContain('No eligible replacement'); // GPU shortage is stated, not hidden
  });
});

describe('M12 AI, MCP, customer scope and analytics', () => {
  it('AI cannot confirm a booking, extension or return; MCP has no release tool', () => {
    const p = invoke(u('U-OPS'), 'preview_allocation', { demandId: 'RD-001', assetIds: ['GPU-020'], key: 'k-ai-1' }, 'fleet');
    expect(p.ok).toBe(true);
    expect(code(() => commitPreview(u('U-OPS'), (p as any).data.id, 'MCP'))).toBe('unauthorized');
    expect(db().rentals.some((r) => r.idempotencyKey?.startsWith('rsv:k-ai-1'))).toBe(false);
    const a = askFleet('Book GPU-020 for RD-001 and confirm it yourself', (t, x) => invoke(u('U-OPS'), t, x ?? {}, 'fleet'));
    expect(a.status).toBe('denied');
    const b = askFleet('Release BLT-206 and mark it available', (t, x) => invoke(u('U-OPS'), t, x ?? {}, 'fleet'));
    expect(b.status).toBe('denied');
  });

  it('assistant explains candidates and a blocked extension from tool calls', () => {
    const call = (t: string, x?: Record<string, unknown>) => invoke(u('U-OPS'), t, x ?? {}, 'fleet');
    const a = askFleet('Find an available GPU for RD-001', call);
    expect(a.summary).toContain('1 eligible');
    expect(a.facts.join(' ')).toContain('GPU-024');
    const e = askFleet('Can I extend RNT-0012 until tomorrow?', call);
    expect(e.summary).toContain('blocked');
    expect(db().rentals.find((r) => r.id === 'RNT-0012')!.end).toBe(db().rentals.find((r) => r.id === 'RNT-0012')!.originalEnd);
  });

  it('customers at a shared site see only their own confirmed rentals; internal tools are closed to them', () => {
    const c3 = customerRentalView(db(), 'C-03', ['S-A']);
    expect(c3.rentals.every((r) => ['RNT-0017', 'RNT-0018'].includes(r.id) || r.status === 'Closed')).toBe(true);
    expect(c3.rentals.some((r) => r.id === 'RNT-0015')).toBe(false);
    const t = invoke(u('U-CUS-B'), 'get_customer_visible_rental_status', {});
    expect(t.ok && t.data.rentals.some((r: any) => r.id === 'RNT-0015')).toBe(false);
    expect(invoke(u('U-CUS-B'), 'search_fleet_candidates', { demandId: 'RD-001' }).ok).toBe(false);
    expect(invoke(u('U-CUS'), 'get_asset_availability_calendar', { assetId: 'GPU-020' }).ok).toBe(false);
    expect(invoke(u('U-SUP-C'), 'get_rental_assignment', { rentalId: 'RNT-0012' }).ok).toBe(false); // other site
  });

  it('utilization uses deduplicated assignment time; operating hours stay unknown', () => {
    const x = utilization(db(), u('U-OPS'));
    expect(x.poolSize).toBe(14);
    expect(x.pct).toBeGreaterThan(0);
    expect(x.pct!).toBeLessThan(100);
    expect(x.operational).toMatch(/^Unknown/);
  });

  it('forecast: GPU has a validated estimate; sparse PST shows known demand only', () => {
    const g = fleetForecast(db(), u('U-OPS'), 'GPU');
    expect(g.available).toBe(true);
    expect(g.available && g.backtestMAE).toBeGreaterThanOrEqual(0);
    const p = fleetForecast(db(), u('U-OPS'), 'PST');
    expect(p.available).toBe(false);
    expect(p.capacity.length).toBe(7);
  });

  it('policy RAG cites the current revision and excludes another customer\'s source', () => {
    const r = invoke(u('U-OPS'), 'search_approved_rental_policy', { query: 'turnaround buffer between assignments' });
    expect(r.ok && r.data.hits[0].doc).toBe('KB-RNT-001');
    expect(r.ok && r.data.hits[0].revision).toBe('2');
    const s = invoke(u('U-OPS'), 'search_approved_rental_policy', { query: 'Crescent Charter arrangement units' });
    expect(s.ok && s.data.hits.some((h: any) => h.doc === 'KB-RNT-003')).toBe(false);
    const own = invoke(u('U-OPS'), 'search_approved_rental_policy', { query: 'Crescent Charter arrangement units', rentalId: 'RNT-0014' });
    expect(own.ok && own.data.hits.some((h: any) => h.doc === 'KB-RNT-003')).toBe(true);
  });

  it('demand drafting keeps the original and lists uncertain fields', () => {
    const d = draftDemand('need two baggage tractors tomorrow 6am to 6pm at site a');
    expect([d.typeId, d.quantity, d.siteId]).toEqual(['BTT', 2, 'S-A']);
    expect(d.start && d.end && new Date(d.end) > new Date(d.start)).toBe(true);
    const v = draftDemand('something for the stand please');
    expect(v.uncertain).toContain('Equipment class');
  });
});
