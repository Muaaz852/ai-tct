/**
 * M09 acceptance tests: ledger-derived balances, the scenario 1 arithmetic (reserve →
 * issue → return → disposition), scenario 2 (internal purchase request on a held job),
 * scenario 3 (transfer without premature blocker clearance), and the denials:
 * MCP/AI cannot issue or approve, over-reserve, stale previews, duplicate receipts and
 * serials, unauthorized adjustment, forecast availability, scope.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { store } from '../data/store';
import { buildSeed } from '../data/seed';
import { extendWithM09 } from '../data/seed-inventory';
import { setClock } from '../domain/clock';
import { balances, forecast, invMetrics, ledgerCheck, requestQty } from '../domain/inventory';
import { availabilityCounts, type Scope } from '../domain/metrics';
import type { User } from '../domain/types';
import { ActionError } from '../services/errors';
import { commitPreview, createPreview } from '../services/operations';
import { createPurchaseDraft, recordCount } from '../services/inventory';
import { invoke } from '../ai/mcp';
import { askCopilot } from '../ai/agents';
import { purchaseDraft } from '../ai/inventory-agent';

const ALL: Scope = { siteIds: ['S-A', 'S-B', 'S-C'], period: 'today' };
const u = (id: string) => store.get().users.find((x) => x.id === id)! as User;
const db = () => store.get();
const expectErr = (fn: () => unknown, code: string) => {
  try { fn(); } catch (e) { expect(e).toBeInstanceOf(ActionError); expect((e as ActionError).code).toBe(code); return e as ActionError; }
  throw new Error(`expected ${code}`);
};
const pv = (userId: string, actionType: string, id: string, params: Record<string, unknown> = {}, kind = 'partRequest') =>
  createPreview(u(userId), { actionType: actionType as never, target: { kind: kind as never, id }, params });
const go = (userId: string, actionType: string, id: string, params: Record<string, unknown> = {}, kind = 'partRequest') =>
  commitPreview(u(userId), pv(userId, actionType, id, params, kind).id);
const failed = (p: ReturnType<typeof pv>) => p.checks.filter((c) => !c.ok).map((c) => c.label);
const bal = (part: string, site: string) => { const b = balances(db(), part, site); return [b.physical, b.eligible, b.reserved, b.available]; };
const ready = () => { const c = availabilityCounts(db(), ALL); return `${c.operational}/${c.total}`; };
const rsvOf = (req: string) => db().reservations.find((r) => r.requestId === req && (r.status === 'Active' || r.status === 'Partially Consumed'))!;

beforeEach(() => { store._replace(buildSeed(Date.now())); setClock(store.get().clockMs); });

describe('M09 baseline', () => {
  it('AC01: example part 12/10/3/7, two parts-blocked jobs, readiness unchanged, ledger reconciles, seed idempotent', () => {
    expect(bal('P-106', 'S-A')).toEqual([12, 10, 3, 7]);
    expect(balances(db(), 'P-106', 'S-A').restricted).toBe(2);
    const m = invMetrics(db(), u('U-MM'));
    expect(m.partsBlocked.map((w) => w.id).sort()).toEqual(['WO-021', 'WO-022']);
    expect(ready()).toBe('32/40');
    expect(ledgerCheck(db())).toEqual([]);
    const before = JSON.stringify(db().movements.length);
    const d = structuredClone(db()); extendWithM09(d);
    expect(JSON.stringify(d.movements.length)).toBe(before);
  });
  it('AC02/AC07: site-scoped supervisor sees only own site; customer is denied without detail', () => {
    const r = invoke(u('U-SUP-A'), 'get_stock_snapshot', { partId: 'P-106' });
    expect(r.ok && r.data.sites.map((s: { siteId: string }) => s.siteId)).toEqual(['S-A']);
    expect(invoke(u('U-SUP-A'), 'get_part_request', { requestId: 'PR-502' }).ok).toBe(false);
    expect(invoke(u('U-CUS'), 'get_stock_snapshot', { partId: 'P-106' }).ok).toBe(false);
  });
  it('AC07: discrepancy review and purchase drafts never show out-of-scope sites', () => {
    expectErr(() => go('U-STK', 'inv_adjust', 'CNT-001', { decision: 'approve', reason: 'Recount confirmed shortfall' }, 'stockCount'), 'unauthorized');
    const all = invoke(u('U-MM'), 'draft_discrepancy_review', {});
    expect(all.ok && all.data.refusedAttempts.length).toBeGreaterThan(0);
    const a = invoke(u('U-SUP-A'), 'draft_discrepancy_review', {});
    expect(a.ok && a.data.refusedAttempts.length).toBe(0);
    expect(purchaseDraft(db(), 'PR-501', u('U-SUP-B'))!.justification).not.toMatch(/Demo Site C/);
  });
  it('AC34/AC35/AC36: missing reorder policy stays a gap; sparse history → forecast unavailable; P-107 has a backtested baseline', () => {
    expect(db().parts.find((p) => p.id === 'P-114')!.reorderPoint).toBeUndefined();
    const sparse = forecast(db(), 'P-106', 'S-A');
    expect(sparse.available).toBe(false);
    expect(sparse.knownDemand).toBeGreaterThan(0);
    const ok = forecast(db(), 'P-107', 'S-A');
    expect(ok.available).toBe(true);
    expect(ok.perWeek).toBeGreaterThan(0);
    expect(ok.maeMethod).toBeDefined();
  });
});

describe('Scenario 1: reserve → issue → return → disposition (P-106 at S-A, PR-508 on WO-012)', () => {
  it('AC11/AC17/AC22/AC23: persisted arithmetic matches the spec at every step; job not resumed or released', () => {
    go('U-STK', 'inv_reserve', 'PR-508', { qty: 2 });
    expect(bal('P-106', 'S-A')).toEqual([12, 10, 5, 5]);
    const r = rsvOf('PR-508');
    expect(failed(pv('U-STK', 'inv_issue', r.id, { workOrderId: 'WO-011', scan: 'P-106' }, 'reservation'))).toContain('Receiving job verified');
    expect(failed(pv('U-STK', 'inv_issue', r.id, { workOrderId: 'WO-012', scan: 'P-101' }, 'reservation'))).toContain('Part identity verified (scan or manual code)');
    const iss = go('U-STK', 'inv_issue', r.id, { workOrderId: 'WO-012', scan: db().parts.find((p) => p.id === 'P-106')!.partNumber }, 'reservation');
    expect(bal('P-106', 'S-A')).toEqual([10, 8, 3, 5]);
    expect(db().partRequests.find((x) => x.id === 'PR-508')!.status).toBe('Issued');
    expect(failed(pv('U-STK', 'inv_return', iss.resultRef, { qty: 3, condition: 'Inspection pending', reason: 'Unused spare' }, 'movement'))).toContain('Quantity within the outstanding issue');
    go('U-STK', 'inv_return', iss.resultRef, { qty: 1, condition: 'Inspection pending', reason: 'Unused spare' }, 'movement');
    expect(bal('P-106', 'S-A')).toEqual([11, 8, 3, 5]);
    const pend = db().buckets.find((b) => b.partId === 'P-106' && b.siteId === 'S-A' && b.condition === 'Inspection pending' && b.qty > 0)!;
    expect(failed(pv('U-STK', 'inv_disposition', pend.id, { qty: 1, outcome: 'Eligible', reason: 'Visual check passed, packaging intact' }, 'bucket')).length).toBeGreaterThan(0);
    go('U-QA', 'inv_disposition', pend.id, { qty: 1, outcome: 'Eligible', reason: 'Visual check passed, packaging intact' }, 'bucket');
    expect(bal('P-106', 'S-A')).toEqual([11, 9, 3, 6]);
    expect(requestQty(db(), db().partRequests.find((x) => x.id === 'PR-508')!).net).toBe(1);
    expect(db().workOrders.find((w) => w.id === 'WO-012')!.status).toBe('Assigned');
    expect(ready()).toBe('32/40');
    expect(ledgerCheck(db())).toEqual([]);
  });
  it('AC12/AC15/AC19: over-reserve blocked; stale preview refused; replay returns the same receipt', () => {
    expect(failed(pv('U-STK', 'inv_reserve', 'PR-508', { qty: 9 }))).toContain('Whole-unit quantity within outstanding need');
    const foreign = db().buckets.find((b) => b.partId === 'P-108' && b.condition === 'Eligible' && b.qty > 0)!.id;
    expect(failed(pv('U-STK', 'inv_reserve', 'PR-508', { qty: 1, bucketId: foreign }))).toContain('Chosen bucket holds this part at the job site');
    const stale = pv('U-STK', 'inv_reserve', 'PR-508', { qty: 2 });
    go('U-STK', 'inv_release', rsvOf('PR-506').id, { reason: 'Scope changed on WO-011' }, 'reservation');
    expectErr(() => commitPreview(u('U-STK'), stale.id), 'stale_snapshot');
    expect(bal('P-106', 'S-A')[2]).toBe(1);
    const p = pv('U-STK', 'inv_reserve', 'PR-508', { qty: 2 });
    const a = commitPreview(u('U-STK'), p.id);
    const b = commitPreview(u('U-STK'), p.id);
    expect(b.replayed).toBe(true);
    expect(b.resultRef).toBe(a.resultRef);
    expect(bal('P-106', 'S-A')[2]).toBe(3);
  });
  it('AC40: MCP can preview but never confirm an issue; Copilot cannot reserve or buy', () => {
    go('U-STK', 'inv_reserve', 'PR-508', { qty: 2 });
    const r = rsvOf('PR-508');
    const p = invoke(u('U-STK'), 'preview_issue', { reservationId: r.id, jobId: 'WO-012', scan: 'P-106' });
    expect(p.ok).toBe(true);
    expectErr(() => commitPreview(u('U-STK'), p.ok ? p.data.id : '', 'MCP'), 'unauthorized');
    expect(invoke(u('U-STK'), 'confirm_reservation', { previewId: p.ok ? p.data.id : '' }).ok).toBe(false);
    expect(bal('P-106', 'S-A')).toEqual([12, 10, 5, 5]);
  });
});

describe('Scenario 2: internal purchase request for the WO-022 gap', () => {
  it('AC33/AC37/AC38/AC39: gap 1, unknowns stay unknown, independent approval, internal only, job stays on hold', () => {
    const d = purchaseDraft(db(), 'PR-502')!;
    expect(d.qty).toBe(1);
    expect(d.unknowns.join(' ')).toMatch(/Cost \/ quote: unknown/);
    expectErr(() => createPurchaseDraft(u('U-STK'), { partId: 'P-105', siteId: 'S-B', qty: 3, sourceRequestIds: ['PR-502'], justification: 'x', aiDrafted: true }), 'validation');
    const pr = createPurchaseDraft(u('U-STK'), { partId: d.partId, siteId: d.siteId, qty: d.qty, sourceRequestIds: ['PR-502'], justification: d.justification, aiDrafted: true });
    expect(pr.cost).toBe('Unknown');
    go('U-STK', 'inv_pr_submit', pr.id, {}, 'purchaseRequest');
    expect(failed(pv('U-SUP-B', 'inv_pr_decide', pr.id, { decision: 'approve', note: 'Gap verified' }, 'purchaseRequest'))).toContain('Your procurement approval authority covers this site');
    go('U-MM', 'inv_pr_decide', pr.id, { decision: 'approve', note: 'Gap verified against WO-022' }, 'purchaseRequest');
    expect(db().purchaseRequests.find((x) => x.id === pr.id)!.status).toBe('Approved Internal Request');
    expect(db().partRequests.find((x) => x.id === 'PR-502')!.status).toBe('Purchase requested');
    expect(db().workOrders.find((w) => w.id === 'WO-022')!.status).toBe('On Hold');
    const dup = createPurchaseDraft(u('U-STK'), { partId: 'P-105', siteId: 'S-B', qty: 1, sourceRequestIds: [], justification: 'Buffer', aiDrafted: false });
    expect(failed(pv('U-STK', 'inv_pr_submit', dup.id, {}, 'purchaseRequest'))).toContain('No overlapping internal request, or overlap acknowledged');
    expect(ready()).toBe('32/40');
  });
});

describe('Scenario 3: transfer for WO-021 (P-101 from Site C)', () => {
  it('AC24/AC25/AC26: approval reserves source, dispatch moves to transit once, partial receipt keeps discrepancy, no premature resume', () => {
    const c0 = bal('P-101', 'S-C');
    const t = go('U-STK', 'inv_transfer_request', 'PR-501', { fromSiteId: 'S-C' }).resultRef;
    expect(failed(pv('U-STK', 'inv_transfer_approve', t, {}, 'invTransfer')).length).toBeGreaterThan(0);
    go('U-MM', 'inv_transfer_approve', t, {}, 'invTransfer');
    expect(bal('P-101', 'S-C')[3]).toBe(c0[3] - 1);
    go('U-STK', 'inv_transfer_dispatch', t, {}, 'invTransfer');
    expect(bal('P-101', 'S-C')[0]).toBe(c0[0] - 1);
    expect(balances(db(), 'P-101', 'S-B').inTransitIn).toBe(1);
    go('U-STK', 'inv_transfer_receive', t, { qty: 1, condition: 'Eligible' }, 'invTransfer');
    expect(bal('P-101', 'S-B')[3]).toBe(1);
    expect(db().workOrders.find((w) => w.id === 'WO-021')!.status).toBe('On Hold');
    expect(db().partRequests.find((x) => x.id === 'PR-501')!.status).toBe('Short');
    go('U-STK', 'inv_reserve', 'PR-501');
    expect(db().partRequests.find((x) => x.id === 'PR-501')!.status).toBe('Reserved');
    expect(ledgerCheck(db())).toEqual([]);
  });
  it('AC26: partial receipt needs a discrepancy note and leaves the rest in transit (seeded ITR-001)', () => {
    expect(failed(pv('U-STK', 'inv_transfer_receive', 'ITR-001', { qty: 1, condition: 'Eligible' }, 'invTransfer'))).toContain('Shortfall noted as a discrepancy');
    go('U-STK', 'inv_transfer_receive', 'ITR-001', { qty: 1, condition: 'Eligible', discrepancy: 'One unit missing from crate' }, 'invTransfer');
    const t = db().invTransfers.find((x) => x.id === 'ITR-001')!;
    expect(t.status).toBe('Partially Received');
    expect(balances(db(), 'P-108', 'S-B').inTransitIn).toBe(1);
  });
});

describe('Receipts, counts and adjustments', () => {
  it('AC27/AC28/AC29: duplicate receipt refused; tracked receipt enters inspection pending; duplicate serial refused', () => {
    go('U-STK', 'inv_receipt', 'P-115', { siteId: 'S-A', source: 'Demo receipt DR-01', expectedQty: 2, receivedQty: 2, condition: 'Eligible' }, 'part');
    expect(failed(pv('U-STK', 'inv_receipt', 'P-115', { siteId: 'S-A', source: 'demo receipt dr-01', expectedQty: 2, receivedQty: 2, condition: 'Eligible' }, 'part'))).toContain('Not already received from this source');
    const serial = db().buckets.find((b) => b.partId === 'P-111' && b.serial && b.qty > 0)!.serial!;
    expect(failed(pv('U-STK', 'inv_receipt', 'P-111', { siteId: 'S-A', source: 'Demo receipt DR-02', expectedQty: 1, receivedQty: 1, serial, condition: 'Inspection pending' }, 'part'))).toContain('Serial not already in stock');
    expect(failed(pv('U-STK', 'inv_receipt', 'P-111', { siteId: 'S-A', source: 'Demo receipt DR-03', expectedQty: 1, receivedQty: 1, serial: 'SN-NEW-9', condition: 'Eligible' }, 'part'))).toContain('Tracked parts enter inspection pending first');
    expect(ledgerCheck(db())).toEqual([]);
  });
  it('AC31/AC32: counter cannot approve own variance; independent approver posts a reasoned movement', () => {
    const c = db().counts.find((x) => x.id === 'CNT-001')!;
    const b0 = db().buckets.find((b) => b.partId === c.partId && b.storeId === c.storeId && b.bin === c.bin)!.qty;
    expectErr(() => go('U-STK', 'inv_adjust', 'CNT-001', { decision: 'approve', reason: 'Recount confirmed shortfall' }, 'stockCount'), 'unauthorized');
    go('U-MM', 'inv_adjust', 'CNT-001', { decision: 'approve', reason: 'Recount confirmed one unit missing' }, 'stockCount');
    expect(db().buckets.find((b) => b.partId === c.partId && b.storeId === c.storeId && b.bin === c.bin)!.qty).toBe(b0 - 1);
    expect(db().counts.find((x) => x.id === 'CNT-001')!.status).toBe('Adjusted');
    expect(ledgerCheck(db())).toEqual([]);
    expectErr(() => recordCount(u('U-STK'), 'CNT-001', 3), 'validation');
  });
});

describe('Copilot (simulated Inventory Agent)', () => {
  it('AC04/AC06: alternative part is refused without an approved applicability record', () => {
    const a = askCopilot(u('U-MM'), 'Can we use P-113 as an alternative brake pad on PBT-401?', ALL);
    expect(a.intent).toBe('inv_alternative');
    expect(a.summary).toMatch(/not verified/i);
  });
  it('shortage outlook and purchase draft are answered from tools, with nothing saved', () => {
    expect(askCopilot(u('U-MM'), 'Which parts may run short next week?', ALL).intent).toBe('inv_outlook');
    const n = db().purchaseRequests.length;
    const p = askCopilot(u('U-STK'), 'Prepare a purchase request for WO-022', ALL);
    expect(p.intent).toBe('inv_purchase_draft');
    expect(db().purchaseRequests.length).toBe(n);
    expect(askCopilot(u('U-STK'), 'What is blocking WO-021?', ALL).actions.some((x) => x.actionType === 'inv_transfer_request')).toBe(true);
  });
});
