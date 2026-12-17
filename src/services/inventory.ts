/**
 * M09 inventory services: the only code that changes stock. Every quantity change is
 * an immutable StockMovement or Reservation event posted inside one store transaction,
 * after the shared preview → confirm checks re-run (operations.ts dispatches here).
 * Physical issue/return/receipt, dispatch, condition decisions, adjustments and
 * procurement decisions are HUMAN_ONLY: never confirmable by AI tools or automation.
 * Internal purchase approval is not a purchase order; nothing is sent to suppliers.
 */
import { nowISO } from '../domain/clock';
import { balances, bucketFree, compatibilityFor, eligibleBuckets, invAuthorityOf, partOf, requestQty, reservedOn, storeOf, syncInventory } from '../domain/inventory';
import { can, inScope, type Permission } from '../domain/rbac';
import type { ActionPreviewRecord, ActionType, AuditEntry, DB, ID, MovementType, PurchaseRequest, StockBucket, StockCondition, User } from '../domain/types';
import { nextId, store } from '../data/store';
import { ActionError } from './errors';
import type { Receipt } from './operations';

export const INV_ACTIONS: ActionType[] = ['inv_reserve', 'inv_release', 'inv_issue', 'inv_return', 'inv_disposition', 'inv_transfer_request', 'inv_transfer_approve', 'inv_transfer_dispatch', 'inv_transfer_receive', 'inv_receipt', 'inv_adjust', 'inv_pr_submit', 'inv_pr_decide'];
export const isInventoryAction = (t: ActionType) => INV_ACTIONS.includes(t);
/** Physical postings and authority decisions: refused from MCP/automation at commit. */
export const INV_HUMAN_ONLY: ActionType[] = ['inv_release', 'inv_issue', 'inv_return', 'inv_disposition', 'inv_transfer_approve', 'inv_transfer_dispatch', 'inv_transfer_receive', 'inv_receipt', 'inv_adjust', 'inv_pr_decide'];
export const INV_ACTION_LABEL: Record<string, string> = {
  inv_reserve: 'Reserve stock for a job', inv_release: 'Release reservation', inv_issue: 'Issue parts to job', inv_return: 'Return parts from job', inv_disposition: 'Record condition disposition',
  inv_transfer_request: 'Request inter-store transfer', inv_transfer_approve: 'Approve transfer and reserve source stock', inv_transfer_dispatch: 'Dispatch transfer', inv_transfer_receive: 'Receive transfer',
  inv_receipt: 'Record inbound receipt (synthetic source)', inv_adjust: 'Decide count adjustment', inv_pr_submit: 'Submit internal purchase request', inv_pr_decide: 'Decide internal purchase request',
};
const PERM: Record<string, Permission> = {
  inv_reserve: 'inv.stores', inv_release: 'inv.stores', inv_issue: 'inv.stores', inv_return: 'inv.stores', inv_disposition: 'inv.disposition', inv_transfer_request: 'inv.stores',
  inv_transfer_approve: 'inv.approve', inv_transfer_dispatch: 'inv.stores', inv_transfer_receive: 'inv.stores', inv_receipt: 'inv.stores', inv_adjust: 'inv.approve', inv_pr_submit: 'inv.stores', inv_pr_decide: 'inv.procure.decide',
};
const ISSUE_OK = ['Triaged', 'Assigned', 'In Progress', 'On Hold', 'Correction Required'];
type Check = ActionPreviewRecord['checks'][number];
type EvalInput = { actionType: ActionType; target: ActionPreviewRecord['target']; params?: Record<string, unknown> };
type AuditFn = (a: Omit<AuditEntry, 'id' | 'at' | 'actorUserId' | 'actorRole' | 'via'>) => void;
const str = (v: unknown) => String(v ?? '').trim();
const int = (v: unknown) => { const n = Number(v); return Number.isInteger(n) ? n : NaN; };
const name = (db: DB, id?: ID) => db.users.find((u) => u.id === id)?.name ?? id ?? '—';
const sumQ = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
const restrictedBin = (db: DB, siteId: ID) => db.stores.find((s) => s.siteId === siteId)?.bins.find((b) => b.endsWith('-Q')) ?? 'Q';

/** Greedy allocation over eligible buckets (demo FIFO policy). Returns the plan; never over-allocates. */
function allocate(db: DB, partId: ID, siteId: ID, qty: number, bucketId?: ID) {
  const cands = bucketId ? db.buckets.filter((b) => b.id === bucketId && b.partId === partId && b.siteId === siteId && bucketFree(db, b) > 0) : eligibleBuckets(db, partId, siteId);
  const plan: { b: StockBucket; qty: number }[] = [];
  let left = qty;
  for (const b of cands) { if (left <= 0) break; const take = Math.min(left, bucketFree(db, b)); plan.push({ b, qty: take }); left -= take; }
  return { plan, short: left };
}
const inTransit = (t: { qty: number; receivedQty: number }) => t.qty - t.receivedQty;
const returnedFor = (db: DB, issueId: ID) => sumQ(db.movements.filter((m) => m.type === 'Return' && m.sourceIssueId === issueId).map((m) => m.qty));
/** Remaining gap a purchase request may cover now (re-evaluated at submit and decision). */
export function procurementGap(db: DB, pr: Pick<PurchaseRequest, 'partId' | 'siteId' | 'sourceRequestIds'>) {
  const b = balances(db, pr.partId, pr.siteId);
  if (pr.sourceRequestIds.length) {
    const need = sumQ(pr.sourceRequestIds.map((id) => db.partRequests.find((r) => r.id === id)).filter((r) => !!r).map((r) => requestQty(db, r!).outstanding));
    return Math.max(0, need - b.available - b.inTransitIn);
  }
  const rp = partOf(db, pr.partId)?.reorderPoint;
  return rp == null ? 0 : Math.max(0, rp - b.available - b.inTransitIn);
}

export function inventoryTargetVersion(db: DB, t: ActionPreviewRecord['target']): string {
  const stockSig = (partId?: ID, siteId?: ID) => { if (!partId) return 'none'; const b = balances(db, partId, siteId); return `${b.physical}/${b.eligible}/${b.reserved}/${b.inTransitIn}`; };
  switch (t.kind) {
    case 'partRequest': { const r = db.partRequests.find((x) => x.id === t.id); return `pr:${r?.status}|${r?.qty}|${r?.reservedQty}|${r?.issuedQty}|${stockSig(r?.partId, r?.siteId)}`; }
    case 'reservation': { const r = db.reservations.find((x) => x.id === t.id); return `rsv:${r?.status}|${r?.remaining}|${stockSig(r?.partId, r?.siteId)}`; }
    case 'movement': { const m = db.movements.find((x) => x.id === t.id); return `mv:${m ? returnedFor(db, m.id) : 'missing'}`; }
    case 'bucket': { const b = db.buckets.find((x) => x.id === t.id); return `bk:${b?.version}|${b?.qty}|${b?.condition}`; }
    case 'invTransfer': { const x = db.invTransfers.find((y) => y.id === t.id); return `itr:${x?.version}|${x?.status}|${stockSig(x?.partId, storeOf(db, x?.fromStoreId)?.siteId)}`; }
    case 'stockCount': { const c = db.counts.find((x) => x.id === t.id); const b = db.buckets.find((x) => x.partId === c?.partId && x.storeId === c?.storeId && x.bin === c?.bin); return `cnt:${c?.status}|${b?.version}|${b?.qty}`; }
    case 'purchaseRequest': { const p = db.purchaseRequests.find((x) => x.id === t.id); return `prq:${p?.version}|${p?.status}|${p ? procurementGap(db, p) : 'missing'}`; }
    case 'part': return `part:${partOf(db, t.id)?.revision}|${db.invReceipts.length}`;
    default: return 'n/a';
  }
}

export function evaluateInventory(db: DB, user: User, input: EvalInput) {
  const p = input.params ?? {};
  const checks: Check[] = [];
  const warnings: string[] = [];
  const changes: string[] = [];
  const perm = PERM[input.actionType];
  let siteId: ID | undefined;
  let notFound: string | undefined;
  const tg = input.target;
  const authCheck = (kind: Parameters<typeof invAuthorityOf>[2], site: ID) => { const a = invAuthorityOf(db, user.id, kind, site); checks.push({ label: `Your ${kind.toLowerCase()} authority covers this site`, ok: !!a.valid, detail: a.valid ? `${a.valid.id} to ${a.valid.expiresAt.slice(0, 10)}` : a.why }); };
  const reasonCheck = (min = 5) => checks.push({ label: 'Reason recorded', ok: str(p.reason).length >= min, detail: str(p.reason) || `Reason required (${min}+ characters)` });
  switch (input.actionType) {
    case 'inv_reserve': {
      const r = db.partRequests.find((x) => x.id === tg.id);
      if (!r) { notFound = `Part request ${tg.id} does not exist.`; break; }
      siteId = r.siteId;
      const w = db.workOrders.find((x) => x.id === r.workOrderId);
      const part = partOf(db, r.partId);
      const q = requestQty(db, r);
      const qty = p.qty == null ? Math.min(q.outstanding, balances(db, r.partId, r.siteId).available) : int(p.qty);
      checks.push({ label: 'Request is open with an outstanding quantity', ok: r.status !== 'Released' && q.outstanding > 0, detail: `${r.status}; outstanding ${q.outstanding} ${part?.unit ?? ''}` });
      checks.push({ label: 'Linked job is active', ok: !!w && ISSUE_OK.includes(w.status), detail: w ? `${w.id} ${w.status}` : 'Job missing' });
      checks.push({ label: 'Part is an active catalog record', ok: part?.lifecycle !== 'Draft (unverified)' && part?.lifecycle !== 'Inactive', detail: part ? `${part.id} ${part.lifecycle ?? 'Active'}` : 'Unknown part' });
      const c = compatibilityFor(db, r.partId, db.assets.find((a) => a.id === w?.assetId));
      const blockedCompat = c.rec && c.rec.status !== 'Approved for demo';
      checks.push({ label: 'No unapproved compatibility record in the way', ok: !blockedCompat, detail: c.why });
      if (c.status !== 'Approved for demo' && !blockedCompat) warnings.push(`Applicability: ${c.why}. Reservation follows the M05 job requirement; it is not a compatibility approval.`);
      checks.push({ label: 'Whole-unit quantity within outstanding need', ok: Number.isInteger(qty) && qty >= 1 && qty <= q.outstanding, detail: `${Number.isNaN(qty) ? 'invalid' : qty} of ${q.outstanding} outstanding` });
      if (str(p.bucketId)) { const pick = db.buckets.find((b) => b.id === str(p.bucketId)); checks.push({ label: 'Chosen bucket holds this part at the job site', ok: !!pick && pick.partId === r.partId && pick.siteId === r.siteId, detail: pick ? `${pick.id}: ${pick.partId} at ${pick.siteId}` : `${str(p.bucketId)} not found` }); }
      const al = Number.isInteger(qty) && qty > 0 ? allocate(db, r.partId, r.siteId, qty, str(p.bucketId) || undefined) : { plan: [], short: qty };
      checks.push({ label: 'Eligible stock available to reserve', ok: al.short === 0, detail: al.short === 0 ? al.plan.map((x) => `${x.b.bin} ×${x.qty}`).join(', ') : `${balances(db, r.partId, r.siteId).available} available, ${qty} asked. Reserve the available quantity and keep the rest as shortage.` });
      const skipped = db.buckets.filter((b) => b.partId === r.partId && b.siteId === r.siteId && b.qty > 0 && bucketFree(db, b) === 0);
      if (skipped.length) warnings.push(`Skipped: ${skipped.map((b) => `${b.bin} (${b.condition !== 'Eligible' ? b.condition : 'fully reserved'})`).join(', ')}`);
      const b0 = balances(db, r.partId, r.siteId);
      changes.push(`Reserve ${qty} ${part?.unit ?? ''} for ${r.id} (${w?.id}). Physical stays ${b0.physical}; reserved ${b0.reserved} → ${b0.reserved + (Number.isNaN(qty) ? 0 : qty)}; available ${b0.available} → ${b0.available - (Number.isNaN(qty) ? 0 : qty)}.`);
      if (q.outstanding - qty > 0) changes.push(`Partial: ${q.outstanding - qty} still outstanding; ${w?.id} stays blocked and the shortage stays visible.`);
      changes.push('Reserved means prepared, not collected or installed. The job is not resumed and equipment status is unchanged.');
      break;
    }
    case 'inv_release': {
      const r = db.reservations.find((x) => x.id === tg.id);
      if (!r) { notFound = `Reservation ${tg.id} does not exist.`; break; }
      siteId = r.siteId;
      checks.push({ label: 'Reservation has an unissued remainder', ok: (r.status === 'Active' || r.status === 'Partially Consumed') && r.remaining > 0, detail: `${r.status}, ${r.remaining} remaining` });
      reasonCheck();
      changes.push(`${r.id}: release ${r.remaining} back to available. Physical unchanged; already issued quantity is not touched.`);
      if (r.workOrderId) changes.push(`${r.workOrderId} owner and stores are notified; the request shows its outstanding need again.`);
      break;
    }
    case 'inv_issue': {
      const r = db.reservations.find((x) => x.id === tg.id);
      if (!r) { notFound = `Reservation ${tg.id} does not exist.`; break; }
      siteId = r.siteId;
      const b = db.buckets.find((x) => x.id === r.bucketId);
      const part = partOf(db, r.partId);
      const w = db.workOrders.find((x) => x.id === r.workOrderId);
      const qty = p.qty == null ? r.remaining : int(p.qty);
      checks.push({ label: 'Job reservation is open', ok: !!r.workOrderId && (r.status === 'Active' || r.status === 'Partially Consumed'), detail: `${r.status}${r.transferId ? ' (transfer reservation)' : ''}` });
      checks.push({ label: 'Receiving job verified', ok: str(p.workOrderId) === r.workOrderId && !!w && ISSUE_OK.includes(w.status), detail: `Scanned/entered ${str(p.workOrderId) || '—'}; reservation is for ${r.workOrderId} (${w?.status ?? 'missing'})` });
      const scanned = str(p.scan).toUpperCase();
      checks.push({ label: 'Part identity verified (scan or manual code)', ok: !!part && [part.id, part.partNumber, part.barcode].filter(Boolean).map((x) => x!.toUpperCase()).includes(scanned), detail: scanned ? `${scanned} vs ${part?.partNumber}` : 'Scan the label or type the part code' });
      if (part?.tracking === 'Serial') checks.push({ label: 'Serial matches the reserved unit', ok: !!b?.serial && str(p.serial) === b.serial, detail: `Reserved ${b?.serial ?? 'unknown'}` });
      checks.push({ label: 'Bucket still eligible', ok: !!b && b.condition === 'Eligible' && b.qty >= (Number.isNaN(qty) ? 0 : qty), detail: b ? `${b.bin} ${b.condition}, ${b.qty} on hand` : 'Bucket missing' });
      checks.push({ label: 'Quantity within reserved remainder', ok: Number.isInteger(qty) && qty >= 1 && qty <= r.remaining, detail: `${Number.isNaN(qty) ? 'invalid' : qty} of ${r.remaining}` });
      const b0 = balances(db, r.partId, r.siteId);
      changes.push(`Issue ${qty} ${part?.unit ?? ''} from ${b?.bin} to ${r.workOrderId}. Physical ${b0.physical} → ${b0.physical - (qty || 0)}; eligible ${b0.eligible} → ${b0.eligible - (qty || 0)}; reserved ${b0.reserved} → ${b0.reserved - (qty || 0)}; available stays ${b0.available}.`);
      changes.push(`Movement receipt linked to ${r.requestId ?? 'the request'} and ${r.workOrderId}; the technician is notified. Issued is not installed.`);
      if (str(p.receivedBy)) changes.push(`Collection acknowledged by ${name(db, str(p.receivedBy))} (recorded separately from the posting).`);
      break;
    }
    case 'inv_return': {
      const m = db.movements.find((x) => x.id === tg.id);
      if (!m || m.type !== 'Issue') { notFound = `Issue movement ${tg.id} does not exist.`; break; }
      siteId = m.siteId;
      const left = m.qty - returnedFor(db, m.id);
      const qty = int(p.qty);
      const cond = str(p.condition) as StockCondition;
      checks.push({ label: 'Quantity within the outstanding issue', ok: Number.isInteger(qty) && qty >= 1 && qty <= left, detail: `${Number.isNaN(qty) ? 'invalid' : qty} of ${left} returnable from ${m.id}` });
      checks.push({ label: 'Declared condition is restricted until reviewed', ok: cond === 'Inspection pending' || cond === 'Damaged', detail: cond || 'Choose Inspection pending or Damaged' });
      reasonCheck();
      const b0 = balances(db, m.partId, m.siteId);
      changes.push(`Return ${qty || 0} to ${restrictedBin(db, m.siteId)} (${cond || '—'}). Physical ${b0.physical} → ${b0.physical + (qty || 0)}; eligible and available unchanged (${b0.eligible}/${b0.available}).`);
      changes.push(`Original issue ${m.id} is kept; net usage for ${m.workOrderId ?? 'the job'} becomes ${m.qty - returnedFor(db, m.id) - (qty || 0)}.`);
      break;
    }
    case 'inv_disposition': {
      const b = db.buckets.find((x) => x.id === tg.id);
      if (!b) { notFound = `Bucket ${tg.id} does not exist.`; break; }
      siteId = b.siteId;
      const qty = int(p.qty);
      const outcome = str(p.outcome) as StockCondition;
      checks.push({ label: 'Bucket is restricted stock', ok: b.condition !== 'Eligible', detail: `${b.bin} ${b.condition}` });
      authCheck('Condition disposition', b.siteId);
      checks.push({ label: 'Quantity within the bucket', ok: Number.isInteger(qty) && qty >= 1 && qty <= b.qty, detail: `${Number.isNaN(qty) ? 'invalid' : qty} of ${b.qty}` });
      checks.push({ label: 'Disposition chosen', ok: outcome === 'Eligible' || outcome === 'Damaged', detail: outcome || 'Eligible or Damaged' });
      reasonCheck(10);
      changes.push(outcome === 'Eligible' ? `${qty} ${b.partId} from ${b.bin} → eligible stock. Eligible and available +${qty}; physical unchanged.` : `${qty} ${b.partId} from ${b.bin} → Damaged (stays unavailable).`);
      changes.push('Human condition decision with authority snapshot; AI output cannot clear stock.');
      break;
    }
    case 'inv_transfer_request': {
      const r = tg.kind === 'partRequest' ? db.partRequests.find((x) => x.id === tg.id) : undefined;
      const partId = r?.partId ?? (tg.kind === 'part' ? tg.id : '');
      if (!partOf(db, partId)) { notFound = `${tg.id} does not exist.`; break; }
      const to = r?.siteId ?? str(p.toSiteId);
      const from = str(p.fromSiteId);
      siteId = to;
      const qty = p.qty == null && r ? requestQty(db, r).outstanding : int(p.qty);
      checks.push({ label: 'Source store differs from destination', ok: !!from && !!to && from !== to, detail: `${from || '—'} → ${to || '—'}` });
      checks.push({ label: 'Source site is inside your scope', ok: !!from && inScope(user, db, from), detail: from || 'Choose a source site' });
      checks.push({ label: 'Whole-unit quantity', ok: Number.isInteger(qty) && qty >= 1 && (!r || qty <= requestQty(db, r).outstanding), detail: `${Number.isNaN(qty) ? 'invalid' : qty}${r ? ` (outstanding ${requestQty(db, r).outstanding})` : ''}` });
      const avail = from ? balances(db, partId, from).available : 0;
      checks.push({ label: 'Source has eligible available stock now', ok: avail >= (qty || 0) && qty > 0, detail: `${avail} available at ${from || '—'} (competing reservations already deducted)` });
      const dup = db.invTransfers.find((t) => t.requestId && t.requestId === r?.id && !['Received', 'Cancelled'].includes(t.status));
      checks.push({ label: 'No open transfer for this request', ok: !dup, detail: dup ? `${dup.id} already ${dup.status}` : undefined });
      changes.push(`Create transfer request ${from} → ${to}: ${qty} ${partOf(db, partId)?.unit}. No stock moves and nothing is reserved until approval.`);
      changes.push('Transit time: unknown (no documented route time).');
      break;
    }
    case 'inv_transfer_approve':
    case 'inv_transfer_dispatch':
    case 'inv_transfer_receive': {
      const t = db.invTransfers.find((x) => x.id === tg.id);
      if (!t) { notFound = `Transfer ${tg.id} does not exist.`; break; }
      const fromSite = storeOf(db, t.fromStoreId)?.siteId ?? '';
      const toSite = storeOf(db, t.toStoreId)?.siteId ?? '';
      if (input.actionType === 'inv_transfer_approve') {
        siteId = fromSite;
        checks.push({ label: 'Transfer is requested', ok: t.status === 'Requested', detail: t.status });
        authCheck('Stores approval', fromSite);
        checks.push({ label: 'Approver is not the requester', ok: t.requestedBy !== user.id, detail: `Requested by ${name(db, t.requestedBy)}` });
        const al = allocate(db, t.partId, fromSite, t.qty);
        checks.push({ label: 'Source stock still available', ok: al.short === 0, detail: `${balances(db, t.partId, fromSite).available} available, ${t.qty} needed` });
        changes.push(`${t.id}: Requested → Approved. Reserve ${t.qty} at ${fromSite} for the transfer so no job can claim it.`);
      } else if (input.actionType === 'inv_transfer_dispatch') {
        siteId = fromSite;
        checks.push({ label: 'Transfer approved and reserved', ok: t.status === 'Approved' && !!t.reservationId, detail: t.status });
        changes.push(`Dispatch ${t.qty}: ${fromSite} physical −${t.qty}; in transit +${t.qty}. Destination stock unchanged until receipt.`);
      } else {
        siteId = toSite;
        const qty = int(p.qty);
        const cond = (str(p.condition) || 'Eligible') as StockCondition;
        const open = inTransit(t);
        checks.push({ label: 'Transfer is in transit', ok: t.status === 'In Transit' || t.status === 'Partially Received', detail: t.status });
        checks.push({ label: 'Received quantity within transit balance', ok: Number.isInteger(qty) && qty >= 1 && qty <= open, detail: `${Number.isNaN(qty) ? 'invalid' : qty} of ${open} in transit` });
        if (Number.isInteger(qty) && qty < open) checks.push({ label: 'Shortfall noted as a discrepancy', ok: str(p.discrepancy).length >= 5, detail: str(p.discrepancy) || 'Describe the shortfall; it stays open in transit' });
        changes.push(`Receive ${qty || 0} at ${toSite} as ${cond}. In transit −${qty || 0}; destination physical +${qty || 0}${cond === 'Eligible' ? `, eligible +${qty || 0}` : ' (restricted until reviewed)'}.`);
        changes.push('Receipt does not reserve, issue, resume the job or release equipment. Stores reserves separately.');
      }
      break;
    }
    case 'inv_receipt': {
      const part = partOf(db, tg.id);
      if (!part) { notFound = `${tg.id} does not exist.`; break; }
      siteId = str(p.siteId);
      const exp = int(p.expectedQty); const qty = int(p.receivedQty);
      const cond = (str(p.condition) || 'Inspection pending') as StockCondition;
      checks.push({ label: 'Synthetic source reference recorded', ok: str(p.source).length >= 3, detail: str(p.source) || 'e.g. Demo receipt DR-01 (synthetic)' });
      checks.push({ label: 'Quantities are whole units', ok: Number.isInteger(exp) && exp >= 0 && Number.isInteger(qty) && qty >= 1, detail: `expected ${p.expectedQty ?? '—'}, received ${p.receivedQty ?? '—'}` });
      checks.push({ label: 'Not already received from this source', ok: !db.invReceipts.some((r) => r.partId === part.id && r.source.toLowerCase() === str(p.source).toLowerCase()), detail: 'Duplicate receipts are refused' });
      if (part.tracking === 'Serial') {
        checks.push({ label: 'One serialized unit per receipt with a serial', ok: qty === 1 && str(p.serial).length >= 3, detail: str(p.serial) || 'Serial required' });
        checks.push({ label: 'Serial not already in stock', ok: !db.buckets.some((b) => b.serial === str(p.serial) && b.qty > 0), detail: str(p.serial) });
      }
      if (part.tracking === 'Lot') checks.push({ label: 'Lot recorded', ok: str(p.lot).length >= 3, detail: str(p.lot) || 'Lot required' });
      if (cond === 'Eligible' && part.tracking !== 'Bulk') checks.push({ label: 'Tracked parts enter inspection pending first', ok: false, detail: `${part.tracking} items need a condition review` });
      if (Number.isInteger(exp) && Number.isInteger(qty) && exp !== qty) checks.push({ label: 'Discrepancy described', ok: str(p.discrepancy).length >= 5, detail: `expected ${exp}, received ${qty}` });
      changes.push(`Post ${qty || 0} ${part.unit} at ${siteId || '—'} as ${cond}. Only the received quantity is posted; expected ${exp} kept separately.`);
      changes.push('Synthetic demo source: no supplier, order or ERP is involved. Nothing is issued and no job resumes.');
      break;
    }
    case 'inv_adjust': {
      const c = db.counts.find((x) => x.id === tg.id);
      if (!c) { notFound = `Count ${tg.id} does not exist.`; break; }
      siteId = c.siteId;
      const b = db.buckets.find((x) => x.partId === c.partId && x.storeId === c.storeId && x.bin === c.bin);
      const decision = str(p.decision);
      checks.push({ label: 'Count recorded with a variance', ok: c.status === 'Counted' && c.counted != null && c.counted !== c.expected, detail: `${c.status}: expected ${c.expected}, counted ${c.counted ?? '—'}` });
      authCheck('Stores approval', c.siteId);
      checks.push({ label: 'Approver is not the counter', ok: c.countedBy !== user.id, detail: `Counted by ${name(db, c.countedBy)}` });
      checks.push({ label: 'Decision chosen', ok: decision === 'approve' || decision === 'reject', detail: decision || 'approve or reject' });
      reasonCheck(10);
      const since = db.movements.filter((m) => (m.toBucketId === b?.id || m.fromBucketId === b?.id) && m.at > c.snapshotAt);
      const delta = (c.counted ?? c.expected) - c.expected;
      const after = (b?.qty ?? 0) + delta;
      if (since.length) warnings.push(`${since.length} movement(s) after the snapshot (${since.map((m) => `${m.id} ${m.type}`).join(', ')}) are reconciled: the delta applies to the current ledger, not the snapshot.`);
      if (decision === 'approve') checks.push({ label: 'Result does not go below zero or existing reservations', ok: !!b && after >= 0 && after >= reservedOn(db, b.id), detail: b ? `${b.qty} → ${after}; reserved ${reservedOn(db, b.id)}` : 'Bucket missing' });
      changes.push(decision === 'approve' ? `Post adjustment ${delta > 0 ? '+' : ''}${delta} on ${c.bin} (${b?.qty} → ${after}) with reason and reviewer.` : `${c.id} rejected; ledger unchanged. Request a recount if needed.`);
      break;
    }
    case 'inv_pr_submit':
    case 'inv_pr_decide': {
      const pr = db.purchaseRequests.find((x) => x.id === tg.id);
      if (!pr) { notFound = `Purchase request ${tg.id} does not exist.`; break; }
      siteId = pr.siteId;
      const gap = procurementGap(db, pr);
      if (input.actionType === 'inv_pr_submit') {
        checks.push({ label: 'Request is a draft', ok: pr.status === 'Draft', detail: pr.status });
        checks.push({ label: 'Quantity supported by the current gap', ok: pr.qty >= 1 && pr.qty <= Math.max(gap, 0) || (!pr.sourceRequestIds.length && pr.qty >= 1 && pr.qty <= Math.max(gap, 1)), detail: `${pr.qty} requested; current gap ${gap}. If stock changed since drafting, refresh the draft.` });
        const overlap = db.purchaseRequests.filter((x) => x.id !== pr.id && x.partId === pr.partId && x.siteId === pr.siteId && ['Pending Approval', 'Approved Internal Request'].includes(x.status));
        checks.push({ label: 'No overlapping internal request, or overlap acknowledged', ok: !overlap.length || str(p.overlapNote).length >= 10, detail: overlap.length ? `${overlap.map((x) => `${x.id} ${x.status} ×${x.qty}`).join(', ')}: explain why both are needed` : 'None' });
        changes.push(`${pr.id}: Draft → Pending Approval (internal). Cost, quote and lead time stay Unknown.`);
      } else {
        const decision = str(p.decision);
        checks.push({ label: 'Request pending approval', ok: pr.status === 'Pending Approval', detail: pr.status });
        authCheck('Procurement approval', pr.siteId);
        checks.push({ label: 'Approver is independent of the drafter and submitter', ok: pr.createdBy !== user.id && pr.submittedBy !== user.id, detail: `Drafted by ${name(db, pr.createdBy)}, submitted by ${name(db, pr.submittedBy)}` });
        checks.push({ label: 'Decision chosen', ok: decision === 'approve' || decision === 'reject', detail: decision || 'approve or reject' });
        if (decision === 'approve') checks.push({ label: 'Gap still supports the quantity', ok: pr.qty <= Math.max(gap, pr.sourceRequestIds.length ? 0 : 1), detail: `${pr.qty} requested; current gap ${gap}` });
        checks.push({ label: 'Decision note recorded', ok: str(p.note).length >= 5, detail: str(p.note) || 'Note required' });
        changes.push(decision === 'approve' ? `${pr.id} → Approved Internal Request. This is NOT a purchase order, payment or supplier message.` : `${pr.id} → Rejected with your note.`);
      }
      warnings.push('Internal request only: no external purchase, supplier email, payment or ERP posting happens in this demo.');
      break;
    }
  }
  if (siteId) checks.unshift({ label: 'Inside your site scope', ok: inScope(user, db, siteId), detail: siteId });
  checks.unshift({ label: 'Your role permits this action', ok: can(user.role, perm), detail: user.role });
  return { checks, warnings, changes, perm, siteId, notFound, ok: !notFound && checks.every((c) => c.ok) };
}

const notify = (d: DB, toRole: User['role'], siteId: ID, title: string, body: string, link: { kind: 'workOrder' | 'partRequest' | 'part'; id: ID }, key: string, ruleId: string) => {
  if (d.notifications.some((n) => n.dedupeKey === key)) return;
  d.notifications.push({ id: nextId(d, 'N'), at: nowISO(), toRole, toSiteId: siteId, title, body, severity: 'info', link, ruleId, read: false, dedupeKey: key });
};
function post(d: DB, user: User, type: MovementType, m: { partId: ID; qty: number; siteId: ID; from?: StockBucket; to?: StockBucket; reason: string; key: string } & Partial<Pick<import('../domain/types').StockMovement, 'workOrderId' | 'requestId' | 'reservationId' | 'transferId' | 'receiptId' | 'countId' | 'sourceIssueId' | 'receivedBy'>>) {
  if (m.qty <= 0) throw new ActionError('validation', 'Quantity must be positive.');
  if (m.from && m.from.qty - m.qty < 0) throw new ActionError('validation', `${m.from.bin} would go negative; nothing was posted.`);
  if (d.movements.some((x) => x.idempotencyKey === m.key)) throw new ActionError('duplicate_action', 'This movement was already posted.');
  if (m.from) { m.from.qty -= m.qty; m.from.version++; }
  if (m.to) { m.to.qty += m.qty; m.to.version++; }
  const { from, to, key, ...rest } = m;
  const id = nextId(d, 'MV');
  d.movements.push({ id, type, unit: partOf(d, m.partId)?.unit ?? 'ea', fromBucketId: from?.id, toBucketId: to?.id, actor: user.id, at: nowISO(), idempotencyKey: key, ...rest });
  return id;
}
function bucketFor(d: DB, partId: ID, siteId: ID, condition: StockCondition, bin?: string, extra: Partial<StockBucket> = {}) {
  const storeId = d.stores.find((s) => s.siteId === siteId)!.id;
  const want = bin ?? (condition === 'Eligible' ? d.buckets.find((b) => b.partId === partId && b.siteId === siteId && b.condition === 'Eligible')?.bin ?? d.stores.find((s) => s.id === storeId)!.bins[0] : restrictedBin(d, siteId));
  let b = d.buckets.find((x) => x.partId === partId && x.siteId === siteId && x.bin === want && x.condition === condition && x.ownership === 'TCT internal' && (extra.serial ? x.serial === extra.serial : true) && (extra.lot ? x.lot === extra.lot : true));
  if (!b) { b = { id: nextId(d, 'BK'), partId, storeId, siteId, bin: want, condition, ownership: 'TCT internal', qty: 0, version: 1, ...extra }; d.buckets.push(b); }
  return b;
}
function reserveIn(d: DB, user: User, partId: ID, siteId: ID, qty: number, link: { requestId?: ID; workOrderId?: ID; transferId?: ID }, bucketId?: ID) {
  const al = allocate(d, partId, siteId, qty, bucketId);
  if (al.short > 0) throw new ActionError('validation', `Availability changed: only ${qty - al.short} could be reserved. Refresh and preview again; nothing was reserved.`);
  return al.plan.map((x) => {
    const id = nextId(d, 'RSV');
    d.reservations.push({ id, partId, bucketId: x.b.id, siteId, qty: x.qty, remaining: x.qty, status: 'Active', createdBy: user.id, createdAt: nowISO(), ...link });
    return id;
  });
}
/** Used by M05 cancellation in its own transaction: unissued reservations go back to available. */
export function releaseJobReservations(d: DB, user: User, woId: ID, reason: string) {
  const out: ID[] = [];
  for (const r of d.reservations.filter((x) => x.workOrderId === woId && (x.status === 'Active' || x.status === 'Partially Consumed'))) {
    r.status = 'Released'; r.closedAt = nowISO(); r.reason = reason; r.remaining = 0; out.push(r.id);
  }
  void user;
  return out;
}

export function executeInventory(user: User, pv: ActionPreviewRecord, via: AuditEntry['via']): Receipt {
  const p = pv.params;
  const ids: ID[] = [];
  return store.transact(user, via, (d, audit0): Receipt => {
    const audit: AuditFn = (a) => { audit0({ outcome: 'success', ...a }); ids.push(`AUD-${String(d.counters.AUD ?? 0).padStart(6, '0')}`); };
    const run = (ruleId: string, key: string, detail: string) => { if (!d.automationRuns.some((r) => r.idempotencyKey === key)) d.automationRuns.push({ id: nextId(d, 'RUN'), ruleId, at: nowISO(), idempotencyKey: key, outcome: 'Executed', detail }); };
    const key = `pv:${pv.id}`;
    let resultRef = ''; let message = '';
    switch (pv.actionType) {
      case 'inv_reserve': {
        const r = d.partRequests.find((x) => x.id === pv.target.id)!;
        const q = requestQty(d, r);
        const qty = p.qty == null ? Math.min(q.outstanding, balances(d, r.partId, r.siteId).available) : Number(p.qty);
        const rs = reserveIn(d, user, r.partId, r.siteId, qty, { requestId: r.id, workOrderId: r.workOrderId }, str(p.bucketId) || undefined);
        syncInventory(d);
        const left = requestQty(d, r).outstanding;
        const w = d.workOrders.find((x) => x.id === r.workOrderId);
        if (w) w.version++;
        if (left > 0) {
          notify(d, 'supervisor', r.siteId, `Shortage remains: ${r.id}`, `${r.workOrderId}: ${left} ${partOf(d, r.partId)?.unit} still outstanding after reserving ${qty}.`, { kind: 'partRequest', id: r.id }, `inv-short:${r.id}:${left}`, 'AR-61');
          run('AR-61', `inv-short:${r.id}:${left}`, `${r.id} partially reserved; ${left} outstanding; job blocker kept.`);
        } else notify(d, 'technician', r.siteId, `Parts reserved: ${r.id}`, `${r.workOrderId}: reserved at stores, ready to collect. Resume stays a supervisor decision.`, { kind: 'workOrder', id: r.workOrderId }, `inv-ready:${r.id}`, 'AR-62');
        audit({ action: 'Stock reserved', entity: 'reservation', entityId: rs.join(','), detail: `${r.id} (${r.workOrderId}): ${qty} ${r.partId} at ${r.siteId}; outstanding ${left}`, before: `${q.reserved} reserved`, after: `${q.reserved + qty} reserved` });
        resultRef = rs[0]; message = `Reserved ${qty} for ${r.id} (${rs.join(', ')}).${left > 0 ? ` ${left} still outstanding; ${r.workOrderId} stays blocked.` : ' Fully covered; the job is not resumed automatically.'}`;
        break;
      }
      case 'inv_release': {
        const r = d.reservations.find((x) => x.id === pv.target.id)!;
        const qty = r.remaining;
        r.status = 'Released'; r.remaining = 0; r.closedAt = nowISO(); r.reason = str(p.reason);
        if (r.transferId) { const t = d.invTransfers.find((x) => x.id === r.transferId); if (t && t.status === 'Approved') { t.status = 'Cancelled'; t.version++; } }
        syncInventory(d);
        if (r.workOrderId) notify(d, 'supervisor', r.siteId, `Reservation released: ${r.workOrderId}`, `${r.id}: ${qty} released (${str(p.reason)}).`, { kind: 'workOrder', id: r.workOrderId }, `inv-rel:${r.id}`, 'AR-61');
        audit({ action: 'Reservation released', entity: 'reservation', entityId: r.id, detail: `${qty} ${r.partId} back to available: ${str(p.reason)}`, before: `${qty} reserved`, after: 'Released' });
        resultRef = r.id; message = `${r.id} released; ${qty} back to available.`;
        break;
      }
      case 'inv_issue': {
        const r = d.reservations.find((x) => x.id === pv.target.id)!;
        const qty = p.qty == null ? r.remaining : Number(p.qty);
        const b = d.buckets.find((x) => x.id === r.bucketId)!;
        r.remaining -= qty; r.status = r.remaining === 0 ? 'Consumed' : 'Partially Consumed'; if (!r.remaining) r.closedAt = nowISO();
        const mid = post(d, user, 'Issue', { partId: r.partId, qty, siteId: r.siteId, from: b, reason: `Issued against ${r.id}`, key, workOrderId: r.workOrderId, requestId: r.requestId, reservationId: r.id, receivedBy: str(p.receivedBy) || undefined });
        syncInventory(d);
        const w = d.workOrders.find((x) => x.id === r.workOrderId); if (w) w.version++;
        notify(d, 'technician', r.siteId, `Parts issued: ${r.workOrderId}`, `${mid}: ${qty} ${partOf(d, r.partId)?.name} issued to ${r.workOrderId}.`, { kind: 'workOrder', id: r.workOrderId! }, `inv-issue:${mid}`, 'AR-62');
        run('AR-62', `inv-issue:${mid}`, `${mid} posted; ${r.workOrderId} part refs and gap recomputed.`);
        audit({ action: 'Parts issued to job', entity: 'movement', entityId: mid, detail: `${qty} ${r.partId} from ${b.bin} to ${r.workOrderId} (${r.requestId ?? 'no request'})${p.receivedBy ? `; collected by ${name(d, str(p.receivedBy))}` : ''}`, before: `${r.remaining + qty} reserved`, after: `${r.remaining} reserved` });
        resultRef = mid; message = `${mid}: issued ${qty} to ${r.workOrderId}. Receipt recorded; issued is not installed.`;
        break;
      }
      case 'inv_return': {
        const m = d.movements.find((x) => x.id === pv.target.id)!;
        const qty = Number(p.qty);
        const to = bucketFor(d, m.partId, m.siteId, str(p.condition) as StockCondition, undefined, { reason: `Returned from ${m.workOrderId ?? m.id}: ${str(p.reason)}` });
        const mid = post(d, user, 'Return', { partId: m.partId, qty, siteId: m.siteId, to, reason: str(p.reason), key, workOrderId: m.workOrderId, requestId: m.requestId, sourceIssueId: m.id });
        syncInventory(d);
        notify(d, 'quality', m.siteId, `Returned stock to review: ${m.partId}`, `${mid}: ${qty} in ${to.bin} (${to.condition}). Condition disposition needed.`, { kind: 'part', id: m.partId }, `inv-ret:${mid}`, 'AR-62');
        audit({ action: 'Parts returned (restricted)', entity: 'movement', entityId: mid, detail: `${qty} ${m.partId} from ${m.workOrderId ?? '—'} into ${to.bin} as ${to.condition}; source ${m.id} kept`, before: 'Issued', after: to.condition });
        resultRef = mid; message = `${mid}: ${qty} returned to ${to.bin} as ${to.condition}. Available does not change until a condition reviewer decides.`;
        break;
      }
      case 'inv_disposition': {
        const b = d.buckets.find((x) => x.id === pv.target.id)!;
        const qty = Number(p.qty);
        const outcome = str(p.outcome) as StockCondition;
        const auth = invAuthorityOf(d, user.id, 'Condition disposition', b.siteId).valid!;
        const to = bucketFor(d, b.partId, b.siteId, outcome, outcome === 'Damaged' ? restrictedBin(d, b.siteId) : undefined, { reason: outcome === 'Damaged' ? str(p.reason) : undefined });
        const mid = post(d, user, 'Condition change', { partId: b.partId, qty, siteId: b.siteId, from: b, to, reason: `${b.condition} → ${outcome}: ${str(p.reason)} (${auth.id})`, key });
        syncInventory(d);
        audit({ action: 'Condition disposition recorded', entity: 'bucket', entityId: b.id, detail: `${qty} ${b.partId}: ${b.condition} → ${outcome} under ${auth.id}: ${str(p.reason)}`, before: b.condition, after: outcome });
        resultRef = mid; message = `${mid}: ${qty} ${b.partId} ${b.condition} → ${outcome}.`;
        break;
      }
      case 'inv_transfer_request': {
        const r = pv.target.kind === 'partRequest' ? d.partRequests.find((x) => x.id === pv.target.id) : undefined;
        const partId = r?.partId ?? pv.target.id;
        const to = r?.siteId ?? str(p.toSiteId);
        const qty = p.qty == null && r ? requestQty(d, r).outstanding : Number(p.qty);
        const id = nextId(d, 'ITR');
        d.invTransfers.push({ id, partId, fromStoreId: d.stores.find((s) => s.siteId === str(p.fromSiteId))!.id, toStoreId: d.stores.find((s) => s.siteId === to)!.id, qty, receivedQty: 0, requestId: r?.id, status: 'Requested', requestedBy: user.id, requestedAt: nowISO(), transitEstimate: 'Unknown (no documented route time)', reason: str(p.reason) || (r ? `Cover ${r.id} for ${r.workOrderId}` : 'Rebalance stock'), version: 1 });
        notify(d, 'maint_manager', str(p.fromSiteId), `Transfer to approve: ${id}`, `${qty} ${partId} ${str(p.fromSiteId)} → ${to}.`, { kind: 'part', id: partId }, `inv-itr:${id}`, 'AR-60');
        audit({ action: 'Transfer requested', entity: 'invTransfer', entityId: id, detail: `${qty} ${partId} ${str(p.fromSiteId)} → ${to}${r ? ` for ${r.id}` : ''}; no stock moved`, after: 'Requested' });
        resultRef = id; message = `${id} requested. Approval reserves the source stock; nothing has moved yet.`;
        break;
      }
      case 'inv_transfer_approve': {
        const t = d.invTransfers.find((x) => x.id === pv.target.id)!;
        const site = storeOf(d, t.fromStoreId)!.siteId;
        const [rid] = reserveIn(d, user, t.partId, site, t.qty, { transferId: t.id });
        t.status = 'Approved'; t.approvedBy = user.id; t.reservationId = rid; t.version++;
        syncInventory(d);
        audit({ action: 'Transfer approved; source reserved', entity: 'invTransfer', entityId: t.id, detail: `${t.qty} ${t.partId} reserved at ${site} (${rid})`, before: 'Requested', after: 'Approved' });
        resultRef = t.id; message = `${t.id} approved; ${t.qty} reserved at ${site} for the transfer.`;
        break;
      }
      case 'inv_transfer_dispatch': {
        const t = d.invTransfers.find((x) => x.id === pv.target.id)!;
        const site = storeOf(d, t.fromStoreId)!.siteId;
        const rs = d.reservations.filter((r) => r.transferId === t.id && (r.status === 'Active' || r.status === 'Partially Consumed'));
        let n = 0;
        for (const r of rs) { const b = d.buckets.find((x) => x.id === r.bucketId)!; post(d, user, 'Transfer dispatch', { partId: t.partId, qty: r.remaining, siteId: site, from: b, reason: `Dispatched to ${t.toStoreId}`, key: `${key}:${r.id}`, transferId: t.id, reservationId: r.id }); n += r.remaining; r.remaining = 0; r.status = 'Consumed'; r.closedAt = nowISO(); }
        if (n !== t.qty) throw new ActionError('validation', 'Transfer reservation no longer covers the quantity; nothing was dispatched.');
        t.status = 'In Transit'; t.dispatchedBy = user.id; t.dispatchedAt = nowISO(); t.version++;
        syncInventory(d);
        audit({ action: 'Transfer dispatched', entity: 'invTransfer', entityId: t.id, detail: `${t.qty} ${t.partId} left ${site}; in transit`, before: 'Approved', after: 'In Transit' });
        resultRef = t.id; message = `${t.id} dispatched: ${t.qty} in transit. Destination stock changes on receipt.`;
        break;
      }
      case 'inv_transfer_receive': {
        const t = d.invTransfers.find((x) => x.id === pv.target.id)!;
        const site = storeOf(d, t.toStoreId)!.siteId;
        const qty = Number(p.qty);
        const cond = (str(p.condition) || 'Eligible') as StockCondition;
        const to = bucketFor(d, t.partId, site, cond);
        const mid = post(d, user, 'Transfer receipt', { partId: t.partId, qty, siteId: site, to, reason: `Received from ${t.fromStoreId}${str(p.discrepancy) ? `; discrepancy: ${str(p.discrepancy)}` : ''}`, key, transferId: t.id });
        t.receivedQty += qty; t.status = t.receivedQty >= t.qty ? 'Received' : 'Partially Received'; t.receivedBy = user.id; t.receivedAt = nowISO(); t.version++;
        if (str(p.discrepancy)) t.discrepancy = str(p.discrepancy);
        syncInventory(d);
        notify(d, 'storekeeper', site, `Transfer received: ${t.id}`, `${qty} ${t.partId} at ${site}${t.requestId ? `; reserve for ${t.requestId} separately` : ''}.`, { kind: 'part', id: t.partId }, `inv-rcv:${mid}`, 'AR-63');
        run('AR-63', `inv-rcv:${mid}`, `${t.id}: supply recalculated; no auto reserve, issue, resume or release.`);
        audit({ action: 'Transfer received', entity: 'invTransfer', entityId: t.id, detail: `${qty} ${t.partId} at ${site} as ${cond}${t.discrepancy ? `; open discrepancy: ${t.discrepancy}` : ''}`, before: 'In Transit', after: t.status });
        resultRef = mid; message = `${mid}: received ${qty} at ${site} (${t.status}).${t.requestId ? ` Reserve for ${t.requestId} as a separate step.` : ''}`;
        break;
      }
      case 'inv_receipt': {
        const part = partOf(d, pv.target.id)!;
        const cond = (str(p.condition) || 'Inspection pending') as StockCondition;
        const siteId = str(p.siteId);
        const id = nextId(d, 'RCV');
        const to = bucketFor(d, part.id, siteId, cond, undefined, { lot: str(p.lot) || undefined, serial: str(p.serial) || undefined, reason: cond !== 'Eligible' ? `Receipt ${id}: awaiting condition review` : undefined });
        d.invReceipts.push({ id, partId: part.id, storeId: to.storeId, source: str(p.source), expectedQty: Number(p.expectedQty), receivedQty: Number(p.receivedQty), condition: cond, lot: str(p.lot) || undefined, serial: str(p.serial) || undefined, discrepancy: str(p.discrepancy) || undefined, by: user.id, at: nowISO(), synthetic: true });
        const mid = post(d, user, 'Receipt', { partId: part.id, qty: Number(p.receivedQty), siteId, to, reason: `${str(p.source)} (synthetic)`, key, receiptId: id });
        syncInventory(d);
        run('AR-63', `inv-rcv:${id}`, `${id}: supply recalculated; no auto issue or resume.`);
        audit({ action: 'Receipt posted (synthetic source)', entity: 'part', entityId: part.id, detail: `${id}: ${p.receivedQty} of ${p.expectedQty} at ${siteId} as ${cond}${p.discrepancy ? `; discrepancy: ${str(p.discrepancy)}` : ''}`, after: cond });
        resultRef = id; message = `${id} (${mid}): ${p.receivedQty} ${part.unit} posted at ${siteId} as ${cond}.`;
        break;
      }
      case 'inv_adjust': {
        const c = d.counts.find((x) => x.id === pv.target.id)!;
        const b = d.buckets.find((x) => x.partId === c.partId && x.storeId === c.storeId && x.bin === c.bin)!;
        c.decidedBy = user.id; c.decidedAt = nowISO();
        if (str(p.decision) === 'approve') {
          const delta = c.counted! - c.expected;
          c.movementId = post(d, user, 'Adjustment', { partId: c.partId, qty: Math.abs(delta), siteId: c.siteId, ...(delta < 0 ? { from: b } : { to: b }), reason: `${c.id} variance ${delta}: ${str(p.reason)}`, key, countId: c.id });
          c.status = 'Adjusted';
        } else c.status = 'Rejected';
        syncInventory(d);
        audit({ action: c.status === 'Adjusted' ? 'Count adjustment approved' : 'Count adjustment rejected', entity: 'stockCount', entityId: c.id, detail: `${c.partId} ${c.bin}: expected ${c.expected}, counted ${c.counted}; ${str(p.reason)}`, before: 'Counted', after: c.status });
        resultRef = c.movementId ?? c.id; message = c.status === 'Adjusted' ? `${c.movementId}: adjustment posted for ${c.id}.` : `${c.id} rejected; ledger unchanged.`;
        break;
      }
      case 'inv_pr_submit': {
        const pr = d.purchaseRequests.find((x) => x.id === pv.target.id)!;
        pr.status = 'Pending Approval'; pr.submittedBy = user.id; pr.submittedAt = nowISO(); pr.version++;
        syncInventory(d);
        notify(d, 'maint_manager', pr.siteId, `Internal purchase request: ${pr.id}`, `${pr.qty} ${pr.partId} at ${pr.siteId}. Cost and lead time unknown.`, { kind: 'part', id: pr.partId }, `inv-prq:${pr.id}:r${pr.revision}`, 'AR-61');
        audit({ action: 'Internal purchase request submitted', entity: 'purchaseRequest', entityId: pr.id, detail: `${pr.qty} ${pr.partId} at ${pr.siteId}${str(p.overlapNote) ? `; overlap noted: ${str(p.overlapNote)}` : ''}`, before: 'Draft', after: 'Pending Approval' });
        resultRef = pr.id; message = `${pr.id} submitted for internal approval. No order or supplier contact.`;
        break;
      }
      case 'inv_pr_decide': {
        const pr = d.purchaseRequests.find((x) => x.id === pv.target.id)!;
        const ok = str(p.decision) === 'approve';
        pr.status = ok ? 'Approved Internal Request' : 'Rejected'; pr.decidedBy = user.id; pr.decidedAt = nowISO(); pr.decisionNote = str(p.note); pr.version++;
        syncInventory(d);
        audit({ action: ok ? 'Internal purchase request approved' : 'Internal purchase request rejected', entity: 'purchaseRequest', entityId: pr.id, detail: `${pr.qty} ${pr.partId}: ${str(p.note)}. Internal decision only; no purchase order.`, before: 'Pending Approval', after: pr.status });
        resultRef = pr.id; message = `${pr.id} ${ok ? 'approved as an internal request (not a purchase order)' : 'rejected'}.`;
        break;
      }
    }
    const x = d.previews.find((y) => y.id === pv.id)!;
    x.status = 'Executed'; x.resultRef = resultRef;
    d.idempotency[`preview:${pv.id}`] = { at: nowISO(), resultRef };
    return { previewId: pv.id, actionType: pv.actionType, resultRef, message, auditIds: ids, replayed: false };
  });
}

// ---------- direct services (no stock change) ----------
function guard(user: User, perm: Permission, siteId: ID, db: DB) {
  if (!can(user.role, perm)) throw new ActionError('unauthorized', `Your role cannot perform ${perm}.`);
  if (!inScope(user, db, siteId)) throw new ActionError('unauthorized', `${siteId} is outside your site scope.`);
}

/** Open a count on one bucket with a frozen snapshot (blind count hides expected in the UI). */
export function startCount(user: User, bucketId: ID, via: AuditEntry['via'] = 'UI') {
  const db = store.get();
  const b = db.buckets.find((x) => x.id === bucketId);
  if (!b) throw new ActionError('not_found', `${bucketId} does not exist.`);
  guard(user, 'inv.stores', b.siteId, db);
  const open = db.counts.find((c) => c.partId === b.partId && c.storeId === b.storeId && c.bin === b.bin && (c.status === 'Open' || c.status === 'Counted'));
  if (open) return open;
  return store.transact(user, via, (d, audit) => {
    const c = { id: nextId(d, 'CNT'), storeId: b.storeId, siteId: b.siteId, partId: b.partId, bin: b.bin, snapshotAt: nowISO(), expected: b.qty, status: 'Open' as const };
    d.counts.push(c);
    audit({ action: 'Count opened', entity: 'stockCount', entityId: c.id, detail: `${b.partId} ${b.bin}: snapshot ${b.qty}`, outcome: 'success' });
    return c;
  });
}
export function recordCount(user: User, countId: ID, counted: number, reason = '', via: AuditEntry['via'] = 'UI') {
  const db = store.get();
  const c = db.counts.find((x) => x.id === countId);
  if (!c) throw new ActionError('not_found', `${countId} does not exist.`);
  guard(user, 'inv.stores', c.siteId, db);
  if (c.status !== 'Open') throw new ActionError('validation', `${c.id} is ${c.status}.`);
  if (!Number.isInteger(counted) || counted < 0) throw new ActionError('validation', 'Counted quantity must be a whole number, zero or more.');
  if (counted !== c.expected && reason.trim().length < 5) throw new ActionError('validation', 'Describe the variance (5+ characters).');
  return store.transact(user, via, (d, audit) => {
    const x = d.counts.find((y) => y.id === countId)!;
    x.counted = counted; x.countedBy = user.id; x.countedAt = nowISO(); x.reason = reason.trim() || undefined; x.status = counted === x.expected ? 'Matched' : 'Counted';
    if (x.status === 'Counted') d.automationRuns.push({ id: nextId(d, 'RUN'), ruleId: 'AR-64', at: nowISO(), idempotencyKey: `inv-count:${x.id}`, outcome: 'Executed', detail: `${x.id} variance ${counted - x.expected}; independent review requested; no auto adjustment.` });
    audit({ action: 'Count recorded', entity: 'stockCount', entityId: x.id, detail: `${x.partId} ${x.bin}: expected ${x.expected}, counted ${counted}`, before: 'Open', after: x.status, outcome: 'success' });
    return x;
  });
}

/** Create an internal purchase draft for a verified gap. Cost/quote/lead time stay Unknown; no external action. */
export function createPurchaseDraft(user: User, input: { partId: ID; siteId: ID; qty: number; sourceRequestIds: ID[]; justification: string; aiDrafted: boolean }, via: AuditEntry['via'] = 'UI') {
  const db = store.get();
  guard(user, 'inv.stores', input.siteId, db);
  if (!partOf(db, input.partId)) throw new ActionError('not_found', `${input.partId} does not exist.`);
  if (!Number.isInteger(input.qty) || input.qty < 1) throw new ActionError('validation', 'Quantity must be a whole number of 1 or more.');
  const gap = procurementGap(db, { partId: input.partId, siteId: input.siteId, sourceRequestIds: input.sourceRequestIds });
  if (input.sourceRequestIds.length && input.qty > gap) throw new ActionError('validation', `Quantity ${input.qty} exceeds the verified gap of ${gap}.`);
  const b = balances(db, input.partId, input.siteId);
  return store.transact(user, via, (d, audit) => {
    const pr: PurchaseRequest = { id: nextId(d, 'PRQ'), partId: input.partId, siteId: input.siteId, qty: input.qty, sourceRequestIds: input.sourceRequestIds, justification: input.justification, status: 'Draft', cost: 'Unknown', leadTime: 'Unknown', createdBy: user.id, createdAt: nowISO(), revision: 1, aiDrafted: input.aiDrafted, inputsSnapshot: `available ${b.available}, in transit ${b.inTransitIn}, gap ${gap}`, version: 1 };
    d.purchaseRequests.push(pr);
    audit({ action: input.aiDrafted ? 'Internal purchase draft saved (AI-drafted, simulated)' : 'Internal purchase draft saved', entity: 'purchaseRequest', entityId: pr.id, detail: `${pr.qty} ${pr.partId} at ${pr.siteId}; ${pr.inputsSnapshot}`, after: 'Draft', outcome: 'success' });
    return pr;
  });
}
