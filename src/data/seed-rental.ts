/**
 * M12 synthetic rental fixtures. Only an explicitly selected subset (14 of 40 active assets) has
 * approved-for-demo rental rights; the rest have none. Existing rentals RNT-0012/0014 are kept and
 * enriched; new fixtures follow existing asset state (PST-301 is already In Use, BLT-206 already
 * Awaiting Authorized Release with EH-001), so M01 readiness stays 32/40. Demand history is
 * synthetic. No prices, contracts, deposits or real customers. Idempotent.
 */
import { DAY, HOUR } from '../domain/clock';
import type { AutomationRule, DB, EquipmentTypeId, KnowledgeDoc, Rental, RentalDemand, RentalEligibility } from '../domain/types';

export const M12_RULES: AutomationRule[] = [
  { id: 'AR-90', name: 'Rental demand received', module: 'M12', trigger: 'RentalDemandSubmitted', conditions: 'Valid customer/site scope; unique key', action: 'Persist demand, acknowledge, route to coordinator', approver: 'None (no booking)', enabled: true, idempotency: 'rd:{submitKey}', retry: 'Safe retry returns the same reference' },
  { id: 'AR-91', name: 'Allocation confirmed', module: 'M12', trigger: 'AllocationConfirmed', conditions: 'Deterministic evaluator Eligible at commit', action: 'Persist reservation, refresh capacity', approver: 'Fleet coordinator (human)', enabled: true, idempotency: 'rsv:{key}', retry: 'Replay returns original receipt' },
  { id: 'AR-92', name: 'Handover recorded', module: 'M12', trigger: 'HandoverRecorded', conditions: 'Identity scan, checklist, evidence, no hold', action: 'Assignment active; asset In Use via shared service', approver: 'Field user (human)', enabled: true, idempotency: 'ho:{rentalId}', retry: 'n/a' },
  { id: 'AR-93', name: 'Return overdue', module: 'M12', trigger: 'ReturnOverdue', conditions: 'On hire past confirmed end, no return', action: 'Flag outstanding custody and affected bookings', approver: 'None (alert only)', enabled: true, idempotency: 'overdue:{rentalId}', retry: 'Deduplicated' },
  { id: 'AR-94', name: 'Return routed to review', module: 'M12', trigger: 'ReturnRecorded', conditions: 'Matching asset scan', action: 'Return hold and review task; no automatic availability', approver: 'Release reviewer (human)', enabled: true, idempotency: 'ret:{rentalId}', retry: 'n/a' },
  { id: 'AR-95', name: 'Fault on hired asset', module: 'M12', trigger: 'NewBreakdown/Hold on an on-hire asset', conditions: 'Validated M03/M08 record', action: 'Mark assignment affected; propose eligible replacement', approver: 'Fleet coordinator (human)', enabled: true, idempotency: 'affected:{rentalId}', retry: 'n/a' },
];
const INTERNAL: KnowledgeDoc['audience'] = ['ops_manager', 'maint_manager', 'supervisor', 'planner', 'quality', 'technician', 'admin'];
const doc = (id: string, revision: string, status: KnowledgeDoc['status'], title: string, chunks: [string, string][], at: number, extra: Partial<KnowledgeDoc> = {}): KnowledgeDoc => ({
  id, title, category: 'Operational policy', docType: 'Policy', revision, status, effectiveFrom: new Date(at - (revision === '1' ? 200 : 40) * DAY).toISOString(), appliesTo: ['ALL'], audience: INTERNAL,
  indexStatus: 'Indexed', owner: 'Fleet coordination (demo)', source: 'Approved-for-demo rental policy (fictional; not TCT terms)', synthetic: true,
  chunks: chunks.map(([heading, text], i) => ({ id: `${id}@${revision}#${i + 1}`, heading, text })), ...extra,
});

export function extendWithM12(db: DB) {
  if (db.rentalDemands?.length) return;
  const at = db.clockMs;
  const iso = (h: number) => new Date(at + h * HOUR).toISOString();
  const loc = (day: number, hourLocal: number) => new Date(at + day * DAY + (hourLocal - 8) * HOUR).toISOString(); // demo clock is 08:00 Riyadh
  const from = iso(-120 * 24), to = iso(365 * 24);
  const el = (n: number, assetId: string, customerIds: RentalEligibility['customerIds'], siteIds: string[], applicability: RentalEligibility['applicability'] = 'Verified', note?: string): RentalEligibility =>
    ({ id: `RE-${String(n).padStart(2, '0')}`, assetId, customerIds, siteIds, applicability, policyRef: 'KB-RNT-001 rev 2', validFrom: from, validTo: to, note });
  db.rentalEligibility = [
    el(1, 'GPU-020', 'ANY', ['S-A', 'S-B']), el(2, 'GPU-027', 'ANY', ['S-A', 'S-B']), el(3, 'GPU-024', 'ANY', ['S-A', 'S-B']),
    el(4, 'GPU-025', ['C-01'], ['S-B'], 'Verified', 'Demo arrangement: unit hired back to the owner operation'),
    el(5, 'PBT-406', 'ANY', ['S-A', 'S-B']), el(6, 'ACU-502', 'ANY', ['S-A']), el(7, 'PST-305', 'ANY', ['S-B']),
    el(8, 'PST-303', 'ANY', ['S-C'], 'Unverified', 'Configuration applicability not yet verified (demo)'),
    el(9, 'PST-301', ['C-01'], ['S-A']), el(10, 'BTT-102', 'ANY', ['S-A', 'S-B']), el(11, 'BTT-103', 'ANY', ['S-A', 'S-B']),
    el(12, 'BTT-108', ['C-04'], ['S-B']), el(13, 'BLT-202', 'ANY', ['S-B']), el(14, 'BLT-206', ['C-04'], ['S-B']),
  ];
  db.rentalDemands = [];
  db.handovers = [];
  let rd = 0, ho = 0;
  const demand = (x: Omit<RentalDemand, 'id' | 'requested' | 'version' | 'history' | 'createdBy'> & { createdBy?: string; requested?: RentalDemand['requested'] }) => {
    const d: RentalDemand = { id: `RD-${String(++rd).padStart(3, '0')}`, createdBy: x.createdBy ?? 'U-OPS', version: 1, requested: x.requested ?? { typeId: x.typeId, modelIds: x.modelIds, quantity: x.quantity, start: x.start, end: x.end },
      history: [{ at: x.createdAt, by: x.createdBy ?? 'U-OPS', note: `Submitted (${x.source})` }, ...(x.reviewedAt ? [{ at: x.reviewedAt, by: x.reviewedBy ?? 'U-OPS', note: x.status === 'Rejected' ? `Rejected: ${x.reason}` : 'Reviewed; requirements approved' }] : [])], ...x };
    db.rentalDemands.push(d);
    return d;
  };
  const hist = (r: Rental, note: string, h: number, by = 'U-OPS') => { (r.history ??= []).push({ at: iso(h), by, note }); };
  const handover = (r: Rental, kind: 'Handover' | 'Return', when: string, by: string, condition: string, extra: Partial<DB['handovers'][number]> = {}) => {
    const id = `HO-${String(++ho).padStart(3, '0')}`;
    db.handovers.push({ id, rentalId: r.id, assetId: r.assetId, kind, at: when, by, scannedCode: r.assetId, checklistRef: 'HRC-01 rev 1 (generic demo checklist, not an OEM procedure)',
      checklist: ['Unit ID label matches the assignment', 'Visible body and panels condition', 'Cables, hoses and connectors (visual)', 'Warning labels and lights present'].map((item) => ({ item, result: 'OK' as const })),
      condition, evidence: [`${r.assetId}-${kind.toLowerCase()}-front.jpg (synthetic)`], acknowledgedBy: 'Customer ramp lead (synthetic acknowledgment)', synthetic: true, ...extra });
    if (kind === 'Handover') r.handoverId = id; else r.returnId = id;
  };

  // Scenario A and the other live fixtures
  const d1 = demand({ customerId: 'C-01', siteId: 'S-B', typeId: 'GPU', quantity: 1, start: loc(0, 10), end: loc(0, 14), purpose: 'Turnaround power support at remote stands (demo)', source: 'Internal', status: 'Reviewed', createdAt: iso(-3), reviewedBy: 'U-SUP-B', reviewedAt: iso(-2) });
  const d2 = demand({ customerId: 'C-03', siteId: 'S-A', typeId: 'PBT', quantity: 1, start: loc(1, 9), end: loc(1, 17), purpose: 'Additional pushback capacity for a schedule peak (demo)', source: 'Internal', status: 'Reviewed', createdAt: iso(-30), reviewedBy: 'U-OPS', reviewedAt: iso(-28) });
  const d3 = demand({ customerId: 'C-03', siteId: 'S-A', typeId: 'BTT', quantity: 3, start: loc(1, 6), end: loc(1, 18), purpose: 'Baggage tractors for a charter wave (demo)', source: 'Internal', status: 'Reviewed', createdAt: iso(-20), reviewedBy: 'U-OPS', reviewedAt: iso(-18) });
  demand({ customerId: 'C-01', siteId: 'S-A', typeId: 'ACU', quantity: 1, start: loc(0, 12), end: loc(0, 20), purpose: 'Cabin cooling for a long ground time at stand 6 (demo)', source: 'Customer portal', original: 'need an aircon unit at stand 6 from noon till 8pm today pls', aiDrafted: true, status: 'Submitted', createdAt: iso(-1), createdBy: 'U-CUS' });
  demand({ customerId: 'C-02', siteId: 'S-C', typeId: 'PST', modelIds: ['MDL-PST-T'], quantity: 1, start: loc(5, 8), end: loc(5, 16), purpose: 'Towable passenger steps for a remote stand (demo)', source: 'Internal', status: 'Submitted', createdAt: iso(-6), createdBy: 'U-SUP-C' });
  const d6 = demand({ customerId: 'C-01', siteId: 'S-B', typeId: 'GPU', quantity: 1, start: iso(9 * 24 + 2), end: iso(12 * 24), purpose: 'Follow-on power unit for seasonal operation (demo)', source: 'Internal', status: 'Reviewed', createdAt: iso(-5 * 24), reviewedBy: 'U-OPS', reviewedAt: iso(-5 * 24 + 2) });
  const d7 = demand({ customerId: 'C-01', siteId: 'S-A', typeId: 'PST', quantity: 1, start: iso(-3 * 24), end: iso(-4), purpose: 'Passenger steps during stair maintenance at stand 3 (demo)', source: 'Internal', status: 'Reviewed', createdAt: iso(-5 * 24), reviewedBy: 'U-SUP-A', reviewedAt: iso(-5 * 24 + 1) });
  const d8 = demand({ customerId: 'C-04', siteId: 'S-B', typeId: 'BLT', quantity: 1, start: iso(-9 * 24), end: iso(-8), purpose: 'Belt loader for a cargo charter (demo)', source: 'Internal', status: 'Reviewed', createdAt: iso(-11 * 24), reviewedBy: 'U-SUP-B', reviewedAt: iso(-11 * 24 + 2) });

  const r12 = db.rentals.find((r) => r.id === 'RNT-0012');
  const r14 = db.rentals.find((r) => r.id === 'RNT-0014');
  for (const [r, site] of [[r12, 'S-B'], [r14, 'S-B']] as const) if (r) {
    Object.assign(r, { siteId: site, handedOverAt: r.start, originalEnd: r.end, version: 1, confirmedBy: 'U-SUP-B', confirmedAt: new Date(new Date(r.start).getTime() - DAY).toISOString(), history: [] });
    hist(r, 'Legacy booking (before M12 demand intake); handover recorded', (new Date(r.start).getTime() - at) / HOUR, 'U-SUP-B');
    handover(r, 'Handover', r.start, 'U-SUP-B', 'No visible damage noted at handover (synthetic).');
  }
  const mk = (id: string, assetId: string, customerId: string, siteId: string, start: string, end: string, status: Rental['status'], demandId?: string, extra: Partial<Rental> = {}): Rental => {
    const r: Rental = { id, assetId, customerId, siteId, start, end, status, demandId, originalEnd: end, version: 1, confirmedBy: 'U-OPS', confirmedAt: iso(-24), idempotencyKey: `seed-${id}`, history: [], ...extra };
    hist(r, 'Reservation confirmed after deterministic evaluation (seed)', -24, r.confirmedBy);
    db.rentals.push(r);
    return r;
  };
  const r13 = mk('RNT-0013', 'BLT-206', 'C-04', 'S-B', iso(-9 * 24), iso(-8), 'Returned', d8.id, { handedOverAt: iso(-9 * 24), returnedAt: iso(-7), confirmedBy: 'U-SUP-B' });
  handover(r13, 'Handover', iso(-9 * 24), 'U-SUP-B', 'Belt and drive visually normal at handover (synthetic).');
  handover(r13, 'Return', iso(-7), 'U-SUP-B', 'Returned one hour early. Customer reported intermittent belt drive noise during the last turnaround.', { discrepancy: 'Noise reported by customer; linked to hold EH-001 and job WO-025 (review required)', meterHours: 3120, checklist: [{ item: 'Unit ID label matches the assignment', result: 'OK' }, { item: 'Visible body and panels condition', result: 'OK' }, { item: 'Cables, hoses and connectors (visual)', result: 'OK' }, { item: 'Warning labels and lights present', result: 'Observation' }] });
  hist(r13, 'Return recorded; awaiting authorized review (asset already held under EH-001)', -7, 'U-SUP-B');
  const r15 = mk('RNT-0015', 'PST-301', 'C-01', 'S-A', iso(-3 * 24), iso(-4), 'On hire', d7.id, { handedOverAt: iso(-3 * 24), confirmedBy: 'U-SUP-A' });
  handover(r15, 'Handover', iso(-3 * 24), 'U-SUP-A', 'Handrails and treads visually normal (synthetic).');
  mk('RNT-0016', 'GPU-025', 'C-01', 'S-B', iso(9 * 24 + 2), iso(12 * 24), 'Booked', d6.id);
  mk('RNT-0017', 'PBT-406', 'C-03', 'S-A', d2.start, d2.end, 'Booked', d2.id);
  mk('RNT-0018', 'BTT-102', 'C-03', 'S-A', d3.start, d3.end, 'Booked', d3.id);
  const pst = db.assets.find((a) => a.id === 'PST-301');
  if (pst) pst.rentalRef = 'RNT-0015';
  void d1;

  // Synthetic demand and assignment history for utilization and forecast (8 weeks, closed)
  const pattern: Record<string, { assets: string[]; perWeek: number[]; customers: string[] }> = {
    GPU: { assets: ['GPU-020', 'GPU-027'], perWeek: [2, 3, 2, 2, 3, 2, 3, 2], customers: ['C-01', 'C-03', 'C-02'] },
    BTT: { assets: ['BTT-102', 'BTT-103'], perWeek: [1, 2, 1, 1, 2, 1, 2, 1], customers: ['C-03', 'C-01'] },
    PBT: { assets: ['PBT-406'], perWeek: [1, 0, 1, 1, 0, 1, 1, 1], customers: ['C-03', 'C-02'] },
    ACU: { assets: ['ACU-502'], perWeek: [1, 1, 0, 1, 1, 1, 0, 1], customers: ['C-01', 'C-02'] },
    PST: { assets: ['PST-305'], perWeek: [0, 0, 1, 0, 0, 0, 1, 0], customers: ['C-03'] },
  };
  let rn = 18;
  const cursor: Record<string, number> = {};
  for (const [typeId, p] of Object.entries(pattern)) {
    let k = 0;
    p.perWeek.forEach((count, w) => {
      for (let i = 0; i < count; i++, k++) {
        const created = at - (8 - w) * 7 * DAY + (i * 2 + 1) * DAY;
        const assetId = p.assets[k % p.assets.length];
        const a = db.assets.find((x) => x.id === assetId)!;
        const s = Math.max(created + DAY, cursor[assetId] ?? 0), e = s + (10 + (k % 3) * 6) * HOUR;
        if (e > at - 12 * HOUR) continue; // history ends before the demo clock
        cursor[assetId] = e + 2 * HOUR;
        const rejected = typeId === 'GPU' && k % 7 === 6;
        const cust = p.customers[k % p.customers.length];
        const d = demand({ customerId: cust, siteId: a.siteId, typeId: typeId as EquipmentTypeId, quantity: 1, start: new Date(s).toISOString(), end: new Date(e).toISOString(), purpose: 'Historical synthetic demand', source: 'Internal', status: rejected ? 'Rejected' : 'Reviewed', reason: rejected ? 'No eligible unit free in the requested window (demo)' : undefined, createdAt: new Date(created).toISOString(), reviewedBy: 'U-OPS', reviewedAt: new Date(created + 2 * HOUR).toISOString() });
        if (rejected) continue;
        const r = mk(`RNT-${String(++rn).padStart(4, '0')}`, assetId, cust, a.siteId, d.start, d.end, 'Closed', d.id, { handedOverAt: d.start, returnedAt: d.end, confirmedAt: new Date(created + 3 * HOUR).toISOString(),
          review: { by: 'U-QA', at: new Date(e + 3 * HOUR).toISOString(), decision: 'Return to pool', note: 'Historical synthetic record; checklist not captured' } });
        r.history = [{ at: r.confirmedAt!, by: 'U-OPS', note: 'Historical synthetic assignment (closed)' }];
      }
    });
  }
  db.counters.RD = rd; db.counters.HO = ho; db.counters.RNT = rn;

  db.knowledge = [...db.knowledge,
    doc('KB-RNT-001', '2', 'Approved (demo)', 'Rental allocation and eligibility policy (demo)', [
      ['Eligibility', 'Only assets with a current rental eligibility record may be allocated. Presence at a site, or the same equipment category, is not allocation authority or proof of interchangeability.'],
      ['Turnaround buffer', 'Keep at least 60 minutes between the end of one assignment and the start of the next on the same unit (approved for demo). Intervals are half-open: an end at the exact next start does not overlap, but the buffer still applies.'],
      ['Technical readiness', 'A unit in Breakdown, Maintenance or Awaiting Authorized Release, or with an active hold, cannot be reserved as ready. A return never makes a unit available; only an authorized review or release does.'],
      ['Maintenance obligations', 'A PM due inside a requested interval makes the candidate conditional. The PM due date is never moved for a rental; plan the work in M06 first.'],
      ['Extensions and replacements', 'An extension is refused when it overlaps another booking, planned work or a PM due date. A replacement needs its own eligible reservation and handover; the original fault and history stay linked.'],
    ], at, { supersededBy: undefined }),
    doc('KB-RNT-001', '1', 'Obsolete', 'Rental allocation and eligibility policy (demo)', [
      ['Turnaround buffer', 'Keep at least 30 minutes between assignments on the same unit.'],
    ], at, { supersededBy: 'KB-RNT-001@2' }),
    doc('KB-RNT-002', '1', 'Approved (demo)', 'Handover and return checklist template (demo)', [
      ['Identity', 'Scan or type the unit code and confirm it matches the assignment before any other step. A mismatch stops the handover or return.'],
      ['Observations', 'Record what you actually see for each generic item: OK or Observation. Nothing is pre-filled. This template is generic and is not an OEM procedure or a numeric limit.'],
      ['Evidence and acknowledgment', 'Attach at least one photo. The acknowledgment is the named person present; it is not a legal signature.'],
      ['After return', 'A returned unit is held for review. The reviewer decides to return it to the pool or route it to maintenance.'],
    ], at),
    doc('KB-RNT-003', '1', 'Approved (demo)', 'Crescent Charter rental arrangement excerpt (demo)', [
      ['Scope', 'Demo excerpt for Crescent Charter only: units BTT-108 and BLT-206 at Site B may be assigned to this account. No prices or liability terms are included in this demo.'],
    ], at, { customerIds: ['C-04'] }),
  ];
  db.automationRules = [...db.automationRules, ...structuredClone(M12_RULES)];
  db.counters.N = (db.counters.N ?? 0) + 1;
  db.notifications.push({ id: `N-${String(db.counters.N).padStart(3, '0')}`, at: iso(-3.9), toRole: 'supervisor', toSiteId: 'S-A', title: 'Rental return overdue: PST-301', body: 'RNT-0015 passed its confirmed end. Custody is outstanding; confirm location with the customer.', severity: 'warning', link: { kind: 'rental', id: 'RNT-0015' }, ruleId: 'AR-93', read: false, dedupeKey: 'overdue:RNT-0015' });
}
