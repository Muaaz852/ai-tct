/**
 * M09 Inventory Agent (simulated demo adapter, no live model). Every sentence is
 * built from ledger records with their IDs; deterministic rules stay authoritative.
 * It drafts and explains only: no reservation, purchase, adjustment or compatibility
 * decision. Unknown cost, quote and lead time stay unknown.
 */
import { nowISO } from '../domain/clock';
import { balances, compatibilityFor, forecast, invMetrics, ledgerCheck, partOf, requestQty, shortages } from '../domain/inventory';
import type { DB, ID, User } from '../domain/types';
import { procurementGap } from '../services/inventory';

export const INV_AGENT_MODE = 'Simulated Inventory Agent (deterministic demo adapter; no live model)';
const sn = (db: DB, id: ID) => db.sites.find((s) => s.id === id)?.name ?? id;

export function inventoryBriefing(db: DB, user: User, opts: { unavailable?: boolean } = {}) {
  const m = invMetrics(db, user);
  const items = m.shortages.sort((a, b) => Number(b.w?.status === 'On Hold') - Number(a.w?.status === 'On Hold') || (a.w?.priority ?? 'P4').localeCompare(b.w?.priority ?? 'P4')).slice(0, 5).map((s) => ({
    text: `${s.r.id} for ${s.w?.id} (${s.w?.assetId}, ${s.w?.status}${s.w?.holdReason ? `: ${s.w.holdReason}` : ''}): ${s.outstanding} ${s.part?.unit} of ${s.part?.name} outstanding. ${s.here} available at ${sn(db, s.r.siteId)}${s.elsewhere.length ? `; ${s.elsewhere.map((e) => `${e.available} at ${sn(db, e.siteId)}`).join(', ')}` : '; no eligible stock at other permitted sites'}${s.inbound ? `; ${s.inbound} in transit` : ''}${s.prs.length ? `; internal request ${s.prs.join(', ')}` : ''}.`,
    next: s.here > 0 ? `Reserve ${Math.min(s.here, s.outstanding)} at ${sn(db, s.r.siteId)}` : s.elsewhere.length ? `Request a transfer from ${sn(db, s.elsewhere[0].siteId)}` : s.prs.length ? 'Follow up the internal request' : 'Draft an internal purchase request',
    refs: [s.r.id, s.w?.id].filter(Boolean) as string[],
  }));
  const gaps = [
    ...m.variances.map((c) => `${c.id}: count variance ${(c.counted ?? 0) - c.expected} on ${c.partId} ${c.bin} awaiting independent review`),
    ...m.restricted.map((b) => `${b.id}: ${b.qty} ${b.partId} ${b.condition} in ${b.bin}${b.reason ? ` (${b.reason})` : ''}`),
    ...db.parts.filter((p) => p.reorderPoint == null && p.lifecycle === 'Active').map((p) => `${p.id}: no approved reorder policy (threshold not shown)`),
  ];
  return { mode: INV_AGENT_MODE, generatedAt: nowISO(), unavailable: !!opts.unavailable, items: opts.unavailable ? [] : items, dataGaps: gaps,
    summary: opts.unavailable ? 'AI briefing unavailable (simulated provider outage). All stock, reservation and issue functions keep working from the ledger.' : items.length ? `${items.length} open shortage(s); ${m.partsBlocked.length} job(s) on hold for parts.` : 'No open shortages in your scope.',
    limitations: ['Synthetic ledger; quantities are recalculated, never typed in', 'No supplier stock, price or delivery promise is known'] };
}

/** Example D: purchase draft from a verified shortage. Not persisted here; a human saves and submits it. */
export function purchaseDraft(db: DB, requestId: ID, user?: User) {
  const r = db.partRequests.find((x) => x.id === requestId);
  if (!r) return undefined;
  const q = requestQty(db, r);
  const b = balances(db, r.partId, r.siteId);
  const gap = procurementGap(db, { partId: r.partId, siteId: r.siteId, sourceRequestIds: [r.id] });
  const scope = user ? new Set(user.siteScope === 'all' ? db.sites.map((s) => s.id) : user.siteScope) : undefined;
  const other = db.sites.filter((s) => s.id !== r.siteId && (!scope || scope.has(s.id))).map((s) => ({ id: s.id, a: balances(db, r.partId, s.id).available })).filter((x) => x.a > 0);
  const existing = db.purchaseRequests.filter((p) => p.partId === r.partId && p.siteId === r.siteId && !['Rejected', 'Cancelled'].includes(p.status));
  return {
    mode: INV_AGENT_MODE, requestId: r.id, partId: r.partId, siteId: r.siteId, qty: gap,
    justification: `${r.workOrderId} needs ${r.qty} ${partOf(db, r.partId)?.unit} of ${partOf(db, r.partId)?.name} (${r.id}); ${q.issued} issued, ${q.reserved} reserved, ${q.outstanding} outstanding. ${sn(db, r.siteId)} has ${b.available} available and ${b.inTransitIn} in transit, leaving a gap of ${gap}.${other.length ? ` Note: eligible stock exists at ${other.map((x) => `${sn(db, x.id)} (${x.a})`).join(', ')}; a transfer may be faster than purchase.` : ''}`,
    unknowns: ['Supplier: unknown (no approved supplier reference)', 'Cost / quote: unknown', 'Lead time: unknown'],
    overlaps: existing.map((p) => `${p.id} ${p.status} ×${p.qty}`),
    inputs: { available: b.available, inTransit: b.inTransitIn, outstanding: q.outstanding, asOf: nowISO() },
  };
}

/** Example B: alternative part. Approved records only; similarity is never equivalence. */
export function alternativeCheck(db: DB, partId: ID, assetId?: ID) {
  const a = db.assets.find((x) => x.id === assetId);
  const c = compatibilityFor(db, partId, a);
  return { partId, assetId, status: c.status, why: c.why, text: c.status === 'Approved for demo' ? `${partId} has an approved-for-demo applicability record for ${a?.typeId} (${c.why}).` : `Compatibility not verified; route to a qualified reviewer. ${c.why}.` };
}

export function shortageOutlook(db: DB, user: User, horizonWeeks = 1) {
  const sites = user.siteScope === 'all' ? db.sites.map((s) => s.id) : user.siteScope;
  const rows = db.parts.filter((p) => p.lifecycle !== 'Draft (unverified)').flatMap((p) => sites.map((s) => forecast(db, p.id, s, horizonWeeks))).filter((f) => f.knownDemand > 0 || (f.available && (f.projectedGap ?? 0) > 0));
  const ranked = rows.map((f) => ({ f, gap: f.available ? f.projectedGap ?? 0 : Math.max(0, f.knownDemand - balances(db, f.partId, f.siteId).available - balances(db, f.partId, f.siteId).inTransitIn) })).sort((a, b) => b.gap - a.gap);
  return { mode: INV_AGENT_MODE, horizonWeeks, rows: ranked, shortCount: shortages(db, user).length };
}

export function discrepancyReview(db: DB, user: User) {
  const sites = new Set(user.siteScope === 'all' ? db.sites.map((s) => s.id) : user.siteScope);
  // Only refused attempts on records whose site resolves inside the caller's scope; unresolvable entries are dropped, not shown.
  const siteOf = (kind: string, id: ID): ID[] => {
    switch (kind) {
      case 'partRequest': return [db.partRequests.find((x) => x.id === id)?.siteId ?? ''];
      case 'reservation': return [db.reservations.find((x) => x.id === id)?.siteId ?? ''];
      case 'movement': return [db.movements.find((x) => x.id === id)?.siteId ?? ''];
      case 'bucket': return [db.buckets.find((x) => x.id === id)?.siteId ?? ''];
      case 'stockCount': return [db.counts.find((x) => x.id === id)?.siteId ?? ''];
      case 'purchaseRequest': return [db.purchaseRequests.find((x) => x.id === id)?.siteId ?? ''];
      case 'invTransfer': { const t = db.invTransfers.find((x) => x.id === id); return [db.stores.find((x) => x.id === t?.fromStoreId)?.siteId ?? '', db.stores.find((x) => x.id === t?.toStoreId)?.siteId ?? '']; }
      default: return [];
    }
  };
  const failed = db.audit.filter((a) => a.outcome !== 'success' && /inv_|Reserve|Issue|Return|stock|Transfer|count/i.test(`${a.action} ${a.detail}`) && siteOf(a.entity, a.entityId).some((x) => sites.has(x))).slice(-10);
  return {
    mode: INV_AGENT_MODE,
    variances: db.counts.filter((c) => sites.has(c.siteId) && c.status === 'Counted').map((c) => ({ id: c.id, text: `${c.id}: ${c.partId} ${c.bin} expected ${c.expected} at snapshot, counted ${c.counted}; ${c.reason ?? 'no reason'}. Needs independent review; I do not adjust.` })),
    ledgerMismatches: ledgerCheck(db).filter((x) => sites.has(x.b.siteId)).map((x) => `${x.b.id}: bucket ${x.b.qty} vs ledger ${x.ledger}`),
    refusedAttempts: failed.map((a) => `${a.at.slice(0, 16).replace('T', ' ')} ${a.action}: ${a.detail}`),
  };
}
