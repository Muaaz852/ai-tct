/**
 * M09 inventory domain (pure reads + the projection rebuild). Quantities come only
 * from buckets, reservations and the movement ledger; nothing here invents stock,
 * costs, lead times or compatibility. Definitions follow M09 §5:
 *   physical  = all stock still at a store (any condition), excluding issued/in transit
 *   eligible  = physical in 'Eligible' condition and TCT-internal ownership
 *   reserved  = active reservation remaining against eligible buckets (job + transfer)
 *   available = eligible − reserved;  restricted = physical − eligible
 */
import { DAY, ms, nowMs } from './clock';
import { siteScope } from './rbac';
import type { Asset, DB, ID, InvAuthority, Part, PartRequest, StockBucket, User, WorkOrder } from './types';

export const INTERNAL = 'TCT internal';
const TERMINAL = ['Closed', 'Cancelled'];
const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);

export const partOf = (db: DB, id?: ID) => db.parts.find((p) => p.id === id);
export const storeOf = (db: DB, id?: ID) => db.stores.find((s) => s.id === id);
export const reservedOn = (db: DB, bucketId: ID) => sum(db.reservations.filter((r) => r.bucketId === bucketId && (r.status === 'Active' || r.status === 'Partially Consumed')).map((r) => r.remaining));
export const bucketFree = (db: DB, b: StockBucket) => (b.condition === 'Eligible' && b.ownership === INTERNAL ? Math.max(0, b.qty - reservedOn(db, b.id)) : 0);

export interface Balance { physical: number; eligible: number; reserved: number; available: number; restricted: number; inTransitIn: number; inTransitOut: number; unit: Part['unit'] | '—' }
export function balances(db: DB, partId: ID, siteId?: ID, storeId?: ID): Balance {
  const bs = db.buckets.filter((b) => b.partId === partId && (!siteId || b.siteId === siteId) && (!storeId || b.storeId === storeId) && b.ownership === INTERNAL);
  const physical = sum(bs.map((b) => b.qty));
  const eligible = sum(bs.filter((b) => b.condition === 'Eligible').map((b) => b.qty));
  const reserved = sum(bs.map((b) => reservedOn(db, b.id)));
  const inSite = (stId: ID) => { const s = storeOf(db, stId); return (!siteId || s?.siteId === siteId) && (!storeId || stId === storeId); };
  const open = db.invTransfers.filter((t) => t.partId === partId && (t.status === 'In Transit' || t.status === 'Partially Received'));
  return {
    physical, eligible, reserved, available: Math.max(0, eligible - reserved), restricted: physical - eligible,
    inTransitIn: sum(open.filter((t) => inSite(t.toStoreId)).map((t) => t.qty - t.receivedQty)),
    inTransitOut: sum(open.filter((t) => inSite(t.fromStoreId)).map((t) => t.qty - t.receivedQty)),
    unit: partOf(db, partId)?.unit ?? '—',
  };
}

/** Reservation-candidate buckets in policy order: same site, eligible, internal, oldest bucket first (demo FIFO, not a TCT rule). */
export const eligibleBuckets = (db: DB, partId: ID, siteId: ID) => db.buckets.filter((b) => b.partId === partId && b.siteId === siteId && bucketFree(db, b) > 0);

export function requestQty(db: DB, r: PartRequest) {
  const mv = db.movements.filter((m) => m.requestId === r.id);
  const issued = sum(mv.filter((m) => m.type === 'Issue').map((m) => m.qty));
  const returned = sum(mv.filter((m) => m.type === 'Return').map((m) => m.qty));
  const reserved = sum(db.reservations.filter((x) => x.requestId === r.id && (x.status === 'Active' || x.status === 'Partially Consumed')).map((x) => x.remaining));
  return { issued, returned, reserved, net: issued - returned, outstanding: r.status === 'Released' ? 0 : Math.max(0, r.qty - issued - reserved) };
}

/** Rebuild the M01–M08 projection (db.stock, request quantities/status) from the ledger. Called inside every inventory transaction. */
export function syncInventory(d: DB) {
  const keys = new Map<string, { partId: ID; siteId: ID }>();
  for (const s of d.stock) keys.set(`${s.partId}|${s.siteId}`, s);
  for (const b of d.buckets) keys.set(`${b.partId}|${b.siteId}`, { partId: b.partId, siteId: b.siteId });
  d.stock = [...keys.values()].map(({ partId, siteId }) => {
    const b = balances(d, partId, siteId);
    return { partId, siteId, onHand: b.eligible, reserved: b.reserved, physical: b.physical, restricted: b.restricted };
  });
  for (const r of d.partRequests) {
    const q = requestQty(d, r);
    r.reservedQty = q.reserved; r.issuedQty = q.issued; r.returnedQty = q.returned;
    if (r.status === 'Released') continue;
    if (q.issued >= r.qty) r.status = 'Issued';
    else if (q.issued + q.reserved >= r.qty) r.status = 'Reserved';
    else if (d.purchaseRequests.some((p) => p.sourceRequestIds.includes(r.id) && (p.status === 'Pending Approval' || p.status === 'Approved Internal Request'))) r.status = 'Purchase requested';
    else if (r.status === 'Reserved' || r.status === 'Issued' || r.status === 'Purchase requested') r.status = 'Short';
  }
}

export function invAuthorityOf(db: DB, userId: ID, kind: InvAuthority['kind'], siteId: ID): { valid?: InvAuthority; why?: string } {
  const recs = db.invAuthorities.filter((a) => a.userId === userId && a.kind === kind);
  if (!recs.length) return { why: `No ${kind.toLowerCase()} authority on record` };
  const now = nowMs();
  const ok = recs.find((a) => !a.revokedAt && ms(a.validFrom) <= now && ms(a.expiresAt) > now && a.siteIds.includes(siteId));
  if (ok) return { valid: ok };
  const r = recs[0];
  return { why: r.revokedAt ? `${r.id} revoked` : ms(r.expiresAt) <= now ? `${r.id} expired ${r.expiresAt.slice(0, 10)}` : `${r.id} does not cover this site` };
}

/** Approved applicability for an asset. Catalog listing, similar names or AI similarity never count. */
export function compatibilityFor(db: DB, partId: ID, asset?: Asset) {
  const recs = db.partCompat.filter((c) => c.partId === partId);
  const part = partOf(db, partId);
  if (part?.lifecycle === 'Draft (unverified)') return { status: 'Not verified' as const, why: `${partId} is an unverified catalog candidate; route to a qualified reviewer`, rec: recs[0] };
  if (!asset) return { status: 'Unknown' as const, why: 'Equipment identity not given', rec: undefined };
  const rec = recs.find((c) => c.typeId === asset.typeId && (!c.model || c.model === asset.model));
  if (!rec) return { status: 'Not verified' as const, why: `No approved applicability record for ${asset.typeId}${asset.model ? ` ${asset.model}` : ''}; route to a qualified reviewer`, rec: undefined };
  if (rec.status !== 'Approved for demo') return { status: 'Not verified' as const, why: `${rec.id} is ${rec.status}; proposed is not approved`, rec };
  return { status: 'Approved for demo' as const, why: `${rec.id} · ${rec.docRef}`, rec };
}

const visibleSite = (db: DB, user: User) => new Set(siteScope(user, db));

export interface Shortage { r: PartRequest; w?: WorkOrder; part?: Part; outstanding: number; here: number; elsewhere: { siteId: ID; available: number }[]; inbound: number; prs: ID[] }
export function shortages(db: DB, user: User): Shortage[] {
  const sites = visibleSite(db, user);
  return db.partRequests.filter((r) => sites.has(r.siteId) && r.status !== 'Released').map((r) => {
    const w = db.workOrders.find((x) => x.id === r.workOrderId);
    const q = requestQty(db, r);
    return {
      r, w, part: partOf(db, r.partId), outstanding: q.outstanding, here: balances(db, r.partId, r.siteId).available,
      elsewhere: db.sites.filter((s) => s.id !== r.siteId && sites.has(s.id)).map((s) => ({ siteId: s.id, available: balances(db, r.partId, s.id).available })).filter((x) => x.available > 0),
      inbound: balances(db, r.partId, r.siteId).inTransitIn,
      prs: db.purchaseRequests.filter((p) => p.sourceRequestIds.includes(r.id) && p.status !== 'Rejected' && p.status !== 'Cancelled').map((p) => p.id),
    };
  }).filter((s) => s.outstanding > 0 && s.w && !TERMINAL.includes(s.w.status));
}

/** Net usage = issued − accepted returns (M09 §13). Transfers, receipts and adjustments are not usage. */
export function netUsage(db: DB, partId: ID, siteId?: ID, sinceMs = 0) {
  const mv = db.movements.filter((m) => m.partId === partId && (!siteId || m.siteId === siteId) && ms(m.at) >= sinceMs);
  return sum(mv.filter((m) => m.type === 'Issue').map((m) => m.qty)) - sum(mv.filter((m) => m.type === 'Return').map((m) => m.qty));
}

export interface Forecast {
  partId: ID; siteId: ID; available: boolean; method: string; weeks: number[]; horizonWeeks: number; perWeek?: number; low?: number; high?: number;
  maeMethod?: number; maeNaive?: number; observations: number; knownDemand: number; projectedGap?: number; limitations: string[]; reason?: string;
}
/** Interpretable baseline: 4-week mean of weekly net usage, backtested against a naive last-week forecast. */
export function forecast(db: DB, partId: ID, siteId: ID, horizonWeeks = 1): Forecast {
  const now = nowMs();
  const W = 8;
  const weeks = Array.from({ length: W }, (_, i) => netUsage(db, partId, siteId, now - (W - i) * 7 * DAY) - netUsage(db, partId, siteId, now - (W - i - 1) * 7 * DAY));
  const first = db.movements.filter((m) => m.partId === partId && m.siteId === siteId).map((m) => ms(m.at)).sort((a, b) => a - b)[0];
  const coveredWeeks = first ? Math.floor((now - first) / (7 * DAY)) : 0;
  const observations = db.movements.filter((m) => m.partId === partId && m.siteId === siteId && m.type === 'Issue' && ms(m.at) >= now - W * 7 * DAY).length;
  const knownDemand = sum(db.partRequests.filter((r) => r.partId === partId && r.siteId === siteId && r.status !== 'Released').map((r) => requestQty(db, r).outstanding));
  const base = { partId, siteId, method: '4-week mean of weekly net usage (issued − accepted returns); backtest vs naive last-week', weeks, horizonWeeks, observations, knownDemand };
  const limitations = ['Synthetic demo history only', 'Weeks with a shortage can understate need (censored demand)', 'Known demand counts only unreserved, unissued approved requests, so reserved stock is not counted twice'];
  if (coveredWeeks < W || observations < 4) return { ...base, available: false, limitations, reason: `Forecast unavailable: ${observations} issue(s) over ${Math.min(coveredWeeks, W)} week(s) of ledger history (needs 8 weeks and 4+ issues). Known demand is still shown.` };
  const mean = (xs: number[]) => sum(xs) / xs.length;
  const perWeek = Math.round(mean(weeks.slice(-4)) * 10) / 10;
  const errs = [4, 5, 6, 7].map((i) => ({ m: Math.abs(mean(weeks.slice(i - 4, i)) - weeks[i]), n: Math.abs(weeks[i - 1] - weeks[i]) }));
  const avail = balances(db, partId, siteId);
  const gap = Math.max(0, Math.ceil(knownDemand + perWeek * horizonWeeks - avail.available - avail.inTransitIn));
  return { ...base, available: true, perWeek, low: Math.min(...weeks.slice(-4)), high: Math.max(...weeks.slice(-4)), maeMethod: Math.round(mean(errs.map((e) => e.m)) * 10) / 10, maeNaive: Math.round(mean(errs.map((e) => e.n)) * 10) / 10, projectedGap: gap, limitations };
}

/** Every bucket must equal the sum of its ledger movements (opening balance included). Returns mismatches. */
export function ledgerCheck(db: DB) {
  return db.buckets.map((b) => ({ b, ledger: sum(db.movements.filter((m) => m.toBucketId === b.id).map((m) => m.qty)) - sum(db.movements.filter((m) => m.fromBucketId === b.id).map((m) => m.qty)) }))
    .filter((x) => x.ledger !== x.b.qty);
}

export function invMetrics(db: DB, user: User) {
  const sites = visibleSite(db, user);
  const inScope = (siteId: ID) => sites.has(siteId);
  const short = shortages(db, user);
  const below = db.parts.flatMap((p) => db.sites.filter((s) => inScope(s.id)).map((s) => ({ p, siteId: s.id, b: balances(db, p.id, s.id) })))
    .filter((x) => x.p.reorderPoint != null && db.buckets.some((b) => b.partId === x.p.id && b.siteId === x.siteId) && x.b.available < x.p.reorderPoint);
  const resAttention = db.reservations.filter((r) => inScope(r.siteId) && (r.status === 'Active' || r.status === 'Partially Consumed')).filter((r) => {
    const w = db.workOrders.find((x) => x.id === r.workOrderId);
    const b = db.buckets.find((x) => x.id === r.bucketId);
    return (r.workOrderId && (!w || TERMINAL.includes(w.status))) || !b || b.condition !== 'Eligible';
  });
  const reqs = db.partRequests.filter((r) => inScope(r.siteId) && r.status !== 'Released');
  return {
    activeSkus: db.parts.filter((p) => p.lifecycle !== 'Draft (unverified)' && p.lifecycle !== 'Inactive' && db.buckets.some((b) => b.partId === p.id && inScope(b.siteId))).length,
    shortages: short,
    partsBlocked: db.workOrders.filter((w) => inScope(w.siteId) && w.status === 'On Hold' && w.holdReason === 'Parts Unavailable'),
    below, resAttention,
    openPrs: db.purchaseRequests.filter((p) => inScope(p.siteId) && ['Draft', 'Pending Approval', 'Approved Internal Request'].includes(p.status)),
    incoming: db.invTransfers.filter((t) => inScope(storeOf(db, t.toStoreId)?.siteId ?? '') && (t.status === 'In Transit' || t.status === 'Partially Received' || t.status === 'Approved' || t.status === 'Requested')),
    restricted: db.buckets.filter((b) => inScope(b.siteId) && b.qty > 0 && b.condition !== 'Eligible'),
    variances: db.counts.filter((c) => inScope(c.siteId) && c.status === 'Counted' && c.counted !== c.expected),
    fillRate: { fulfilled: reqs.filter((r) => r.status === 'Issued').length, total: reqs.length },
  };
}
