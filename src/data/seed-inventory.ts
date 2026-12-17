/**
 * M09 fixtures: a labeled opening-balance ledger reconciled from the earlier per-site
 * stock placeholders (no duplicated quantities), fictional stores/bins, 15 generic SKUs,
 * reservations behind the requests that were already 'Reserved', the example part
 * (P-106 at Site A: 12 physical, 10 eligible, 2 quarantined, 3 reserved, 7 available),
 * synthetic usage history, one restricted return, one transfer in transit, one count
 * variance, one internal purchase draft and delegated approval records.
 * The asset/job baseline (40 assets, 32/40 ready, 2 parts-blocked jobs) is unchanged.
 * Part labels and compatibility are demo placeholders, not OEM data.
 */
import { DAY, HOUR } from '../domain/clock';
import { syncInventory } from '../domain/inventory';
import type { AutomationRule, DB, KnowledgeDoc, Part, PartCompatibility, StockBucket, StockMovement, StoreLocation } from '../domain/types';

const STORES: StoreLocation[] = [
  { id: 'STR-A1', siteId: 'S-A', name: 'Main stores A1 (demo)', bins: ['A-01', 'A-02', 'A-03', 'A-Q'], active: true },
  { id: 'STR-B1', siteId: 'S-B', name: 'Main stores B1 (demo)', bins: ['B-01', 'B-02', 'B-Q'], active: true },
  { id: 'STR-C1', siteId: 'S-C', name: 'Main stores C1 (demo)', bins: ['C-01', 'C-02', 'C-Q'], active: true },
];
const STORE_OF: Record<string, string> = { 'S-A': 'STR-A1', 'S-B': 'STR-B1', 'S-C': 'STR-C1' };
const CATEGORY: Record<string, string> = {
  'P-101': 'Drive & transmission', 'P-102': 'Hydraulics', 'P-103': 'Electrical', 'P-104': 'Conveyor', 'P-105': 'Towing hardware', 'P-106': 'Brakes',
  'P-107': 'Filters & consumables', 'P-108': 'Filters & consumables', 'P-109': 'Electrical', 'P-110': 'HVAC', 'P-120': 'Conveyor',
};
export const M09_PARTS: Part[] = [
  { id: 'P-111', partNumber: 'DEMO-STR-MTR', name: 'Starter motor (serialized)', compatibleTypes: ['GPU'], unit: 'ea', reorderPoint: 1, category: 'Electrical', tracking: 'Serial', lifecycle: 'Active', revision: 1, docRef: 'KB-INV-002@1', barcode: 'TCT-P-111' },
  { id: 'P-112', partNumber: 'DEMO-HYD-FLUID', name: 'Hydraulic fluid (lot tracked)', compatibleTypes: ['BLT', 'PST', 'PBT'], unit: 'L', reorderPoint: 20, category: 'Fluids', tracking: 'Lot', lifecycle: 'Active', revision: 1, docRef: 'KB-INV-002@1', barcode: 'TCT-P-112' },
  { id: 'P-113', partNumber: 'DEMO-BRK-PAD-ALT', name: 'Alternative brake pad set (unverified candidate)', compatibleTypes: [], unit: 'set', category: 'Brakes', tracking: 'Bulk', lifecycle: 'Draft (unverified)', revision: 1, barcode: 'TCT-P-113', synonyms: ['brake pads', 'pad kit'] },
  { id: 'P-114', partNumber: 'DEMO-WIPER', name: 'Cab wiper blade', compatibleTypes: ['BTT', 'PBT'], unit: 'ea', category: 'Body', tracking: 'Bulk', lifecycle: 'Active', revision: 1, docRef: 'KB-INV-002@1', barcode: 'TCT-P-114' },
  { id: 'P-115', partNumber: 'DEMO-CNV-ROLL', name: 'Conveyor idler roller', compatibleTypes: ['BLT'], unit: 'ea', reorderPoint: 4, category: 'Conveyor', tracking: 'Bulk', lifecycle: 'Active', revision: 1, docRef: 'KB-INV-002@1', barcode: 'TCT-P-115', synonyms: ['belt roller'] },
];
const M09_STOCK: [part: string, site: string, qty: number][] = [
  ['P-111', 'S-A', 1], ['P-111', 'S-C', 1], ['P-112', 'S-A', 60], ['P-112', 'S-B', 25], ['P-114', 'S-A', 6], ['P-114', 'S-B', 2], ['P-115', 'S-A', 5], ['P-115', 'S-C', 3],
];

const COMPAT = (at: number): PartCompatibility[] => {
  const iso = new Date(at - 200 * DAY).toISOString();
  const a = (id: string, partId: string, typeId: PartCompatibility['typeId'], sec: number): PartCompatibility => ({ id, partId, typeId, status: 'Approved for demo', docRef: `KB-INV-002@1 §${sec}`, authority: 'Technical Services Manager (demo)', effectiveFrom: iso });
  return [
    a('PC-001', 'P-106', 'BTT', 2), a('PC-002', 'P-106', 'PBT', 2), a('PC-003', 'P-101', 'BTT', 1), a('PC-004', 'P-105', 'PBT', 3), a('PC-005', 'P-104', 'BLT', 4), a('PC-006', 'P-103', 'GPU', 5),
    // Proposed only: an AI or catalog match is not an approval.
    { id: 'PC-007', partId: 'P-113', typeId: 'BTT', status: 'Proposed', docRef: 'Supplier leaflet (untrusted upload, demo)', authority: '—', restrictions: 'Not reviewed', effectiveFrom: iso },
  ];
};

const AUD: KnowledgeDoc['audience'] = ['ops_manager', 'maint_manager', 'supervisor', 'planner', 'technician', 'storekeeper', 'quality', 'admin'];
const kdoc = (id: string, title: string, revision: string, status: KnowledgeDoc['status'], docType: KnowledgeDoc['docType'], chunks: [string, string][], at: number, supersededBy?: string): KnowledgeDoc => ({
  id, title, category: 'Inventory procedure', docType, revision, status, effectiveFrom: new Date(at - 120 * DAY).toISOString(), supersededBy, appliesTo: ['ALL'], audience: AUD,
  indexStatus: status === 'Approved (demo)' ? 'Indexed' : 'Removed from index', owner: 'Stores Manager (demo)', source: 'Synthetic approved-for-demo record (not TCT, OEM or supplier material)', synthetic: true,
  chunks: chunks.map(([heading, text], i) => ({ id: `${id}@${revision}#${i + 1}`, heading, text })),
});
export const M09_KNOWLEDGE = (at: number): KnowledgeDoc[] => [
  kdoc('KB-INV-001', 'Demo stores policy: reservations, issue, returns and counts', '1', 'Approved (demo)', 'Policy', [
    ['Reservations', 'Reserve only eligible, internally owned stock for an approved job requirement. Reserving does not change physical stock. Release unused reservations with a reason; never move a reservation between jobs without both owners being told.'],
    ['Issue and returns', 'Issue against a reservation to the receiving job. Returned units go to inspection pending until a condition reviewer records a disposition. Damaged or unknown-condition returns stay unavailable.'],
    ['Counts and adjustments', 'Counts compare against a snapshot; movements after the snapshot are reconciled, not overwritten. Adjustments need a reason and approval by someone other than the counter.'],
    ['Purchasing', 'Stores may draft an internal purchase request from a verified shortage. Approval is internal only; it is not a purchase order, payment or supplier commitment. Cost, quote and lead time stay unknown until a documented source exists.'],
  ], at),
  kdoc('KB-INV-002', 'Demo parts applicability matrix', '1', 'Approved (demo)', 'Parts catalog', [
    ['§1 Drive bearing kit', 'Demo part P-101 (DEMO-DRV-BRG) is listed for demo baggage tractors (BTT).'],
    ['§2 Brake pad set', 'Demo part P-106 (DEMO-BRK-PAD) is listed for demo baggage tractors (BTT) and pushback tractors (PBT). No equivalent part is approved.'],
    ['§3 Shear pin set', 'Demo part P-105 (DEMO-SHEAR-SET) is listed for demo pushback tractors (PBT).'],
    ['§4 Conveyor belt', 'Demo part P-104 (DEMO-BELT-8) is listed for demo belt loaders (BLT).'],
    ['§5 Output contactor', 'Demo part P-103 (DEMO-OUT-CTR) is listed for demo ground power units (GPU).'],
  ], at),
  kdoc('KB-INV-003', 'Superseded supplier cross-reference list', '0', 'Obsolete', 'Parts catalog', [
    ['Cross references', 'Superseded list; not an approved source for compatibility.'],
  ], at, 'KB-INV-002'),
];

export const M09_RULES: AutomationRule[] = [
  { id: 'AR-60', name: 'Part request routing', module: 'M09', trigger: 'Part request submitted', conditions: 'No matching open request for the job and part', action: 'Route to site stores once; flag duplicates', approver: 'None (internal notification)', enabled: true, idempotency: 'inv-req:{requestId}', retry: 'n/a' },
  { id: 'AR-61', name: 'Shortage detected', module: 'M09', trigger: 'Request outstanding after reservation', conditions: 'Eligible available below outstanding need', action: 'Flag job blocker owner; notify planner and supervisor', approver: 'M05 validates holds; no resume', enabled: true, idempotency: 'inv-short:{requestId}:{qty}', retry: 'n/a' },
  { id: 'AR-62', name: 'Issue posted', module: 'M09', trigger: 'Issue movement committed', conditions: 'Unique idempotency key', action: 'Update job part refs and recompute gap; notify technician', approver: 'Storekeeper (human)', enabled: true, idempotency: 'inv-issue:{movementId}', retry: 'n/a' },
  { id: 'AR-63', name: 'Receipt or transfer received', module: 'M09', trigger: 'Receipt posted', conditions: 'Eligible condition', action: 'Recalculate supply; never auto-issue, resume or release', approver: 'None', enabled: true, idempotency: 'inv-rcv:{receiptId}', retry: 'n/a' },
  { id: 'AR-64', name: 'Count variance', module: 'M09', trigger: 'Count recorded with variance', conditions: 'Counted ≠ expected at snapshot', action: 'Request independent adjustment review', approver: 'Stores approval authority', enabled: true, idempotency: 'inv-count:{countId}', retry: 'n/a' },
];

export function extendWithM09(db: DB) {
  if (db.stores?.length) return;
  const at = db.clockMs;
  const iso = (h: number) => new Date(at + h * HOUR).toISOString();
  const opening = iso(-90 * 24);
  db.stores = structuredClone(STORES);
  db.buckets = []; db.movements = []; db.reservations = []; db.invTransfers = []; db.invReceipts = []; db.counts = []; db.purchaseRequests = [];
  db.partCompat = COMPAT(at);
  db.invAuthorities = [
    { id: 'IA-01', userId: 'U-MM', kind: 'Stores approval', siteIds: ['S-A', 'S-B', 'S-C'], validFrom: iso(-300 * 24), expiresAt: iso(200 * 24), synthetic: true },
    { id: 'IA-02', userId: 'U-MM', kind: 'Procurement approval', siteIds: ['S-A', 'S-B', 'S-C'], validFrom: iso(-300 * 24), expiresAt: iso(200 * 24), synthetic: true },
    { id: 'IA-03', userId: 'U-QA', kind: 'Condition disposition', siteIds: ['S-A', 'S-B', 'S-C'], validFrom: iso(-300 * 24), expiresAt: iso(200 * 24), synthetic: true },
    { id: 'IA-04', userId: 'U-SUP-B', kind: 'Procurement approval', siteIds: ['S-B'], validFrom: iso(-400 * 24), expiresAt: iso(-10 * 24), synthetic: true },
  ];
  db.parts = db.parts.map((p) => ({ category: CATEGORY[p.id] ?? 'General', tracking: 'Bulk' as const, lifecycle: 'Active' as const, revision: 1, docRef: 'KB-INV-002@1', barcode: `TCT-${p.id}`, ...p }));
  for (const p of M09_PARTS) if (!db.parts.some((x) => x.id === p.id)) db.parts.push(structuredClone(p));
  db.knowledge = [...db.knowledge, ...M09_KNOWLEDGE(at)];
  db.automationRules = [...db.automationRules, ...structuredClone(M09_RULES)];

  // Example part and partial-shortage fixtures replace only untouched placeholders.
  const row = (partId: string, siteId: string) => db.stock.find((s) => s.partId === partId && s.siteId === siteId);
  const pr502 = db.partRequests.find((r) => r.id === 'PR-502');
  if (pr502 && pr502.status === 'Short' && pr502.qty === 1 && row('P-105', 'S-B')?.onHand === 0) {
    pr502.qty = 2; row('P-105', 'S-B')!.onHand = 1;
    const w = db.workOrders.find((x) => x.id === 'WO-022');
    if (w?.holdNote?.includes('not in stock')) w.holdNote = 'Tow bar shear pin set P-105: 2 sets needed, 1 eligible at Site B. Deferred defect; spare pins fitted.';
  }
  const jobOpen = (id: string) => { const w = db.workOrders.find((x) => x.id === id); return w && !['Closed', 'Cancelled'].includes(w.status) ? w : undefined; };
  const addReq = (id: string, woId: string, qty: number, status: 'Reserved' | 'Requested', h: number) => {
    const w = jobOpen(woId);
    if (w && w.siteId === 'S-A' && !db.partRequests.some((r) => r.id === id)) db.partRequests.push({ id, workOrderId: woId, partId: 'P-106', siteId: 'S-A', qty, status, requestedAt: iso(h), requestedBy: 'U-SUP-A', reason: 'Approved job requirement (demo fixture)' });
  };
  addReq('PR-506', 'WO-011', 2, 'Reserved', -20); addReq('PR-507', 'WO-007', 1, 'Reserved', -10); addReq('PR-508', 'WO-012', 2, 'Requested', -4);

  let bk = 0; let mv = 0; let rsv = 0;
  const bucket = (b: Omit<StockBucket, 'id' | 'version' | 'storeId' | 'ownership'> & { ownership?: string }) => {
    const x: StockBucket = { id: `BK-${String(++bk).padStart(4, '0')}`, storeId: STORE_OF[b.siteId], ownership: 'TCT internal', version: 1, ...b };
    db.buckets.push(x); return x;
  };
  const move = (m: Omit<StockMovement, 'id' | 'unit' | 'idempotencyKey' | 'synthetic'>) => {
    const id = `MV-${String(++mv).padStart(5, '0')}`;
    db.movements.push({ id, unit: db.parts.find((p) => p.id === m.partId)?.unit ?? 'ea', idempotencyKey: `seed:${id}`, synthetic: true, ...m });
    return id;
  };

  // Synthetic issue history (weekly), so a baseline forecast has data; posted out of the opening bucket.
  const HISTORY: Record<string, number[]> = { 'P-107|S-A': [3, 2, 4, 3, 2, 3, 4, 2, 3, 3, 2, 3], 'P-108|S-A': [1, 2, 1, 2, 1, 1, 2, 1, 2, 1, 1, 2], 'P-106|S-A': [0, 0, 0, 0, 0, 0, 0, 2, 0, 0, 0, 0] };
  const issued: Record<string, { qty: number; at: string; woId?: string; reqId?: string }[]> = {};
  for (const [k, ws] of Object.entries(HISTORY)) issued[k] = ws.map((q, i) => ({ qty: q, at: iso(-(12 - i) * 7 * 24 + 30) })).filter((x) => x.qty > 0);
  const pr504 = db.partRequests.find((r) => r.id === 'PR-504' && r.status === 'Issued');
  if (pr504) (issued[`${pr504.partId}|${pr504.siteId}`] ??= []).push({ qty: pr504.qty, at: pr504.requestedAt, woId: pr504.workOrderId, reqId: pr504.id });
  issued['P-102|S-A'] = [{ qty: 2, at: iso(-5 * 24), woId: 'WO-029' }];

  const rows = [...db.stock.map((s) => ({ partId: s.partId, siteId: s.siteId, qty: s.onHand })), ...M09_STOCK.map(([partId, siteId, qty]) => ({ partId, siteId, qty }))];
  for (const { partId, siteId, qty: current } of rows) {
    const out = issued[`${partId}|${siteId}`] ?? [];
    const returned = partId === 'P-102' && siteId === 'S-A' ? 1 : 0;
    if (partId === 'P-106' && siteId === 'S-A') {
      // Example part: 12 physical = A-01 (6) + A-02 (4) eligible + 2 quarantined.
      const a1 = bucket({ partId, siteId, bin: 'A-01', condition: 'Eligible', qty: 6 });
      move({ type: 'Opening balance', partId, qty: 6 + out.reduce((n, x) => n + x.qty, 0), toBucketId: a1.id, siteId, reason: 'Labeled opening balance (M09 bootstrap, reconciled from M05 placeholder)', actor: 'U-STK', at: opening });
      const a2 = bucket({ partId, siteId, bin: 'A-02', condition: 'Eligible', qty: 4 });
      move({ type: 'Opening balance', partId, qty: 4, toBucketId: a2.id, siteId, reason: 'Labeled opening balance (M09 bootstrap)', actor: 'U-STK', at: opening });
      const q = bucket({ partId, siteId, bin: 'A-Q', condition: 'Quarantine', qty: 2, reason: 'Packaging damaged on receipt; awaiting condition review (demo)' });
      move({ type: 'Opening balance', partId, qty: 2, toBucketId: q.id, siteId, reason: 'Labeled opening balance: quarantined stock (M09 bootstrap)', actor: 'U-STK', at: opening });
      for (const x of out) move({ type: 'Issue', partId, qty: x.qty, fromBucketId: a1.id, siteId, workOrderId: x.woId, requestId: x.reqId, reason: 'Synthetic historical usage (demo)', actor: 'U-STK', at: x.at });
      continue;
    }
    const sum = out.reduce((n, x) => n + x.qty, 0);
    const binNo = siteId.slice(-1);
    const b = bucket({ partId, siteId, bin: `${binNo}-0${(parseInt(partId.slice(-2), 10) % 3) + 1}`, condition: 'Eligible', qty: current, ...(partId === 'P-112' ? { lot: `LOT-${siteId}-2611` } : {}), ...(partId === 'P-111' ? { serial: `SN-DEMO-${siteId.slice(-1)}01` } : {}) });
    move({ type: 'Opening balance', partId, qty: current + sum, toBucketId: b.id, siteId, reason: 'Labeled opening balance (M09 bootstrap, reconciled from M05 placeholder)', actor: 'U-STK', at: opening });
    for (const x of out) move({ type: 'Issue', partId, qty: x.qty, fromBucketId: b.id, siteId, workOrderId: x.woId, requestId: x.reqId, reason: x.reqId ? `Issued against ${x.reqId}` : 'Synthetic historical usage (demo)', actor: 'U-STK', at: x.at });
    if (returned) {
      const r = bucket({ partId, siteId, bin: 'A-Q', condition: 'Inspection pending', qty: 1, reason: 'Unused unit returned from WO-029; condition not yet reviewed' });
      const src = db.movements.find((m) => m.partId === 'P-102' && m.type === 'Issue' && m.workOrderId === 'WO-029')!;
      move({ type: 'Return', partId, qty: 1, toBucketId: r.id, siteId, workOrderId: 'WO-029', sourceIssueId: src.id, reason: 'Unused, packaging opened (demo)', actor: 'U-STK', at: iso(-2 * 24) });
    }
  }

  // Reservations for requests that were already 'Reserved' before M09 (no new stock, no double count).
  for (const r of db.partRequests.filter((x) => x.status === 'Reserved')) {
    const b = db.buckets.find((x) => x.partId === r.partId && x.siteId === r.siteId && x.condition === 'Eligible');
    if (!b) continue;
    db.reservations.push({ id: `RSV-${String(++rsv).padStart(4, '0')}`, partId: r.partId, bucketId: b.id, siteId: r.siteId, requestId: r.id, workOrderId: r.workOrderId, qty: r.qty, remaining: r.qty, status: 'Active', createdBy: 'U-STK', createdAt: r.requestedAt });
  }

  // One transfer already in transit: 2 air filters from Site A to Site B (dispatch posted).
  const af = db.buckets.find((b) => b.partId === 'P-108' && b.siteId === 'S-A');
  if (af && af.qty >= 2) {
    af.qty -= 2;
    db.invTransfers.push({ id: 'ITR-001', partId: 'P-108', fromStoreId: 'STR-A1', toStoreId: 'STR-B1', qty: 2, receivedQty: 0, status: 'In Transit', requestedBy: 'U-STK', requestedAt: iso(-26), approvedBy: 'U-MM', dispatchedBy: 'U-STK', dispatchedAt: iso(-3), transitEstimate: 'Unknown (no documented route time)', reason: 'Site B below example reorder point (demo)', version: 3 });
    move({ type: 'Transfer dispatch', partId: 'P-108', qty: 2, fromBucketId: af.id, siteId: 'S-A', transferId: 'ITR-001', reason: 'Dispatched to STR-B1', actor: 'U-STK', at: iso(-3) });
  }
  // A count with a variance awaiting independent review.
  const cf = db.buckets.find((b) => b.partId === 'P-108' && b.siteId === 'S-C');
  if (cf) db.counts.push({ id: 'CNT-001', storeId: 'STR-C1', siteId: 'S-C', partId: 'P-108', bin: cf.bin, snapshotAt: iso(-5), expected: cf.qty, counted: cf.qty - 1, countedBy: 'U-STK', countedAt: iso(-4), status: 'Counted', reason: 'One carton found opened and empty (demo)' });
  db.purchaseRequests.push({ id: 'PRQ-001', partId: 'P-109', siteId: 'S-B', qty: 1, sourceRequestIds: [], justification: 'Site B holds no voltage regulator modules; example reorder point is 1 (demo policy). No open job demand.', status: 'Draft', cost: 'Unknown', leadTime: 'Unknown', createdBy: 'U-STK', createdAt: iso(-30), revision: 1, aiDrafted: false, inputsSnapshot: 'P-109 S-B available 0, reorder point 1 (demo)', version: 1 });
  db.counters.BK = bk; db.counters.MV = mv; db.counters.RSV = rsv; db.counters.ITR = 1; db.counters.CNT = 1; db.counters.PRQ = 1; db.counters.RCV = 0;
  syncInventory(db);
}
