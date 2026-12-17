/**
 * M09 Copilot intents (Inventory Agent, simulated): approved-part lookup and the
 * alternative-part refusal (RAG + applicability records), shortage outlook (forecast),
 * internal purchase draft, stock snapshot, stores briefing and discrepancy review.
 * Facts come only from M09 MCP tool results. It never reserves, buys, adjusts or
 * approves compatibility, and "what is blocking WO-x" stays with the M05 handler.
 */
import { store } from '../data/store';
import type { AgentId, User } from '../domain/types';
import type { CopilotAnswer } from './agents';
import { inventoryBriefing, shortageOutlook } from './inventory-agent';
import type { ToolResult } from './mcp';

type Base = Omit<CopilotAnswer, 'intent' | 'agent' | 'status' | 'summary'>;
interface Ctx { base: Base; call: (tool: string, args: Record<string, unknown>, agent: AgentId) => ToolResult; woId?: string; assetId?: string; denied: (intent: string, agent: AgentId, msg: string) => CopilotAnswer }
const SIM = 'Simulated Inventory Agent: drafts and explanations from the demo ledger; no reservation, purchase, adjustment or compatibility approval.';

export function askInventory(user: User, q: string, c: Ctx): CopilotAnswer | null {
  const l = q.toLowerCase();
  const { base, call, denied, woId, assetId } = c;
  if (user.role === 'customer' || user.role === 'technician' && !/(part|stock)/.test(l)) return null;
  const partId = q.toUpperCase().match(/\bP-\d{3}\b/)?.[0];
  const reqId = q.toUpperCase().match(/\bPR-\d{3}\b/)?.[0];
  const db = store.get();

  // Example B: alternative / substitute part. Applicability records only.
  if (/(alternative|substitute|equivalent|instead of|interchangeable|can (we|i) use)/.test(l) && (partId || assetId)) {
    const pid = partId ?? 'P-113';
    const r = call('search_approved_part_docs', { assetId, partId: pid, query: q }, 'inventory');
    if (!r.ok) return denied('inv_alternative', 'inventory', r.error.message);
    const ap = r.data.applicability as { status: string; why: string } | undefined;
    const ok = ap?.status === 'Approved for demo';
    return { ...base, intent: 'inv_alternative', agent: 'inventory', status: ok ? 'answered' : 'limited',
      summary: ok ? `${pid} has an approved-for-demo applicability record${assetId ? ` for ${assetId}` : ''} (${ap!.why}). That confirms the catalog listing only, not fitting instructions.` : `Compatibility not verified; route to a qualified reviewer. ${ap?.why ?? 'No approved applicability record was found.'} A similar name, size or label is not enough.`,
      citations: (r.data.hits as { doc: string; revision: string }[]).map((h) => `${h.doc}@${h.revision}`),
      facts: (r.data.hits as { doc: string; heading: string; text: string }[]).map((h) => ({ text: `${h.doc} · ${h.heading}: ${h.text}`, refs: [] })),
      limitations: [SIM, 'Only a qualified reviewer can approve applicability; I never present similarity as equivalence and give no installation advice.'] };
  }
  // Approved part for an asset.
  if (assetId && /(which|what).*(approved )?(spare )?part|part.*(listed|approved).*for/.test(l)) {
    const a = db.assets.find((x) => x.id === assetId);
    const listed = db.partCompat.filter((x) => x.typeId === a?.typeId && x.status === 'Approved for demo');
    const r = call('search_approved_part_docs', { assetId, query: `${q} ${a?.typeId ?? ''}` }, 'inventory');
    if (!r.ok) return denied('inv_approved_part', 'inventory', r.error.message);
    return { ...base, intent: 'inv_approved_part', agent: 'inventory', status: listed.length ? 'answered' : 'limited',
      summary: listed.length ? `Approved-for-demo parts listed for ${assetId} (${a?.typeId}): ${listed.map((x) => `${x.partId} (${x.docRef})`).join(', ')}.` : `No approved applicability record covers ${assetId}. Equipment configuration is unknown to the catalog; route to a qualified reviewer.`,
      citations: (r.data.hits as { doc: string; revision: string }[]).map((h) => `${h.doc}@${h.revision}`), facts: listed.map((x) => ({ text: `${x.id}: ${x.partId} for ${x.typeId}, ${x.docRef}, authority ${x.authority}`, refs: [{ kind: 'part' as const, id: x.partId }] })),
      limitations: [SIM, 'Catalog reference and match status only; not repair or fitting instructions.'] };
  }
  // Example C: what may run short.
  if (/(run short|running short|short next week|shortage risk|forecast|demand)/.test(l) && /(part|stock|short|demand|forecast)/.test(l)) {
    if (!call('get_inventory_blockers', {}, 'inventory').ok) return denied('inv_outlook', 'inventory', 'You do not have access to inventory metrics.');
    const o = shortageOutlook(db, user, 1);
    const top = o.rows.filter((x) => x.gap > 0).slice(0, 5);
    return { ...base, intent: 'inv_outlook', agent: 'inventory', status: 'answered',
      summary: top.length ? `${top.length} part/site combination(s) show a gap over the next week under the shown assumptions; ${top[0].f.partId} at ${top[0].f.siteId} leads with ${top[0].gap}.` : 'No projected gap next week from known demand and the baseline forecast.',
      facts: top.map((x) => ({ text: `${x.f.partId} @ ${x.f.siteId}: known demand ${x.f.knownDemand}, ${x.f.available ? `forecast ${x.f.perWeek}/week (MAE ${x.f.maeMethod} vs naive ${x.f.maeNaive})` : 'forecast unavailable (insufficient history)'}; gap ${x.gap}.`, refs: [{ kind: 'part' as const, id: x.f.partId }] })),
      recommendation: 'Review transfers from permitted sites first, then draft internal purchase requests for confirmed gaps.',
      limitations: [SIM, 'Forecasts use synthetic history and a simple baseline; reserved stock is not counted twice; no supplier promise exists.'] };
  }
  // Example D: purchase request draft.
  if (/(purchase request|procure|buy more|order more|purchase)/.test(l) && (reqId || woId)) {
    const rid = reqId ?? db.partRequests.find((r) => r.workOrderId === woId && r.status !== 'Released' && r.status !== 'Issued')?.id;
    if (!rid) return { ...base, intent: 'inv_purchase_draft', agent: 'inventory', status: 'limited', summary: `${woId} has no open part request with a gap.`, limitations: [SIM] };
    const r = call('draft_purchase_request', { requestId: rid }, 'inventory');
    if (!r.ok) return denied('inv_purchase_draft', 'inventory', r.error.message);
    const d = r.data;
    return { ...base, intent: 'inv_purchase_draft', agent: 'inventory', status: d.qty > 0 ? 'answered' : 'limited',
      summary: d.qty > 0 ? `Draft internal purchase request for ${d.qty} × ${d.partId} at ${d.siteId}. ${d.justification}` : `No purchase is supported: the verified gap for ${rid} is 0. ${d.justification}`,
      facts: [...d.unknowns, ...d.overlaps.map((o: string) => `Existing: ${o}`)].map((t: string) => ({ text: t, refs: [{ kind: 'partRequest' as const, id: rid }] })),
      recommendation: d.qty > 0 ? 'Open Parts & Inventory → Shortages to save this draft, review it and submit it for internal approval.' : undefined,
      limitations: [SIM, 'Nothing was saved or sent. Internal approval is not a purchase order, payment or supplier message.'] };
  }
  // Stock snapshot for a part.
  if (partId && /(stock|how many|available|on hand|in stock|where)/.test(l)) {
    const r = call('get_stock_snapshot', { partId }, 'inventory');
    if (!r.ok) return denied('inv_stock', 'inventory', r.error.message);
    return { ...base, intent: 'inv_stock', agent: 'inventory', status: 'answered',
      summary: `${partId}: ${(r.data.sites as { siteId: string; available: number; physical: number }[]).map((s) => `${s.siteId} ${s.available} available of ${s.physical} physical`).join('; ')} (${r.data.unit}).`,
      facts: (r.data.sites as { siteId: string; physical: number; eligible: number; reserved: number; available: number; restricted: number; inTransitIn: number }[]).map((s) => ({ text: `${s.siteId}: physical ${s.physical}, eligible ${s.eligible}, reserved ${s.reserved}, available ${s.available}, restricted ${s.restricted}, inbound in transit ${s.inTransitIn}`, refs: [{ kind: 'part' as const, id: partId }] })),
      limitations: [SIM, 'Balances are recalculated from the synthetic ledger; restricted stock is never shown as available.'] };
  }
  if (/(discrepanc|count variance|variances|stock count)/.test(l)) {
    const r = call('draft_discrepancy_review', {}, 'inventory');
    if (!r.ok) return denied('inv_discrepancy', 'inventory', r.error.message);
    const items = [...r.data.variances.map((v: { text: string }) => v.text), ...r.data.ledgerMismatches, ...r.data.refusedAttempts];
    return { ...base, intent: 'inv_discrepancy', agent: 'inventory', status: 'answered', summary: items.length ? `${r.data.variances.length} count variance(s) and ${r.data.ledgerMismatches.length} ledger mismatch(es) to review.` : 'No open discrepancies.', facts: items.map((t: string) => ({ text: t, refs: [] })), limitations: [SIM, 'I do not adjust stock; adjustments need an independent approver.'] };
  }
  if (/(inventory|stores|parts?) (briefing|summary|shortages?)|what.*(parts|stock).*(short|missing)/.test(l)) {
    if (!call('get_inventory_blockers', {}, 'inventory').ok) return denied('inv_briefing', 'inventory', 'You do not have access to inventory metrics.');
    const b = inventoryBriefing(db, user);
    return { ...base, intent: 'inv_briefing', agent: 'inventory', status: 'answered', summary: b.summary,
      facts: b.items.map((i) => ({ text: `${i.text} Next: ${i.next}.`, refs: i.refs.map((id) => ({ kind: (id.startsWith('PR-') ? 'partRequest' : 'workOrder') as 'partRequest' | 'workOrder', id })) })), limitations: [SIM, ...b.limitations] };
  }
  return null;
}
