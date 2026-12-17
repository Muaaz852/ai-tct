/**
 * M10 Copilot intents (Customer Service Agent, simulated): commitment risks, account
 * briefing, agreement lookup (customer-restricted RAG), customer-update draft and
 * attainment report. Facts come only from M10 MCP tool results; status always comes from
 * the commitment engine. It never approves, pauses, sends or records milestones.
 * Customers use the M11 portal, so customer users are not handled here.
 */
import { store } from '../data/store';
import type { AgentId, User } from '../domain/types';
import type { CopilotAnswer } from './agents';
import type { ToolResult } from './mcp';

type Base = Omit<CopilotAnswer, 'intent' | 'agent' | 'status' | 'summary'>;
interface Ctx { base: Base; call: (tool: string, args: Record<string, unknown>, agent: AgentId) => ToolResult; woId?: string; denied: (intent: string, agent: AgentId, msg: string) => CopilotAnswer }
const SIM = 'Simulated Customer Service Agent: explanations and drafts from demo records; commitment status comes from the deterministic engine.';
type Risk = { id: string; customerId: string; kind: string; status: string; workOrderId: string; remaining?: string; adjustedDue?: string; signals: { text: string; owner: string }[] };

export function askCustomers(user: User, q: string, c: Ctx): CopilotAnswer | null {
  if (user.role === 'customer') return null;
  const l = q.toLowerCase();
  const { base, call, denied, woId } = c;
  const db = store.get();
  const cid = q.toUpperCase().match(/\bC-\d{2}\b/)?.[0] ?? db.customers.find((x) => x.name.toLowerCase().split(/\s+/).some((t) => t.length > 4 && l.includes(t)))?.id;
  const ag = 'customer' as AgentId;

  // Customer update draft for a job.
  if (woId && /(customer update|update (for|to) the customer|draft .*update|tell the customer|customer message)/.test(l)) {
    const r = call('draft_customer_update', { jobId: woId }, ag);
    if (!r.ok) return denied('cm_update', ag, r.error.message);
    const d = r.data as { customerId: string; contactId?: string; text: string; facts: string[]; redactions: string[]; unknowns: string[] };
    return { ...base, intent: 'cm_update', agent: ag, status: 'answered', summary: `Draft for ${d.customerId}: "${d.text}"`,
      facts: d.facts.map((f) => ({ text: f, refs: [{ kind: 'workOrder' as const, id: woId }] })),
      actions: d.contactId ? [{ actionType: 'cm_update_save', target: { kind: 'customer', id: d.customerId }, params: { workOrderId: woId, contactId: d.contactId, text: d.text, facts: d.facts.join('|'), aiDrafted: true }, label: 'Save as update draft (not sent)' }] : [],
      limitations: [SIM, `Redacted: ${d.redactions.join(', ')}.`, `Unknown: ${d.unknowns.join('; ')}.`, d.contactId ? 'Saving is a draft; approval by an authorized person is a separate step and no external channel is configured.' : 'No verified recipient covers this site, so the draft cannot be saved yet.'] };
  }
  // Agreement terms (customer-restricted retrieval).
  if (/(agreement|contract|terms|restoration target|response target|what does .* commit)/.test(l)) {
    if (!cid) return null;
    const r = call('search_approved_agreement', { customerId: cid, query: q }, ag);
    if (!r.ok) return denied('cm_agreement', ag, r.error.message);
    const x = call('draft_agreement_rule', { customerId: cid }, ag);
    const hits = r.data as { cite: string; heading: string; text: string }[];
    const flags = x.ok ? (x.data.flags as string[]) : [];
    return { ...base, intent: 'cm_agreement', agent: ag, status: hits.length ? 'answered' : 'limited',
      summary: hits.length ? `${hits.length} approved-for-demo passage(s) from ${cid}'s agreement extract. Effective targets are the approved rule records shown in Agreements, not this text.` : `No approved agreement passage matched for ${cid}.`,
      citations: hits.map((h) => h.cite), facts: hits.map((h) => ({ text: `${h.heading}: ${h.text.replace(/NOTE TO ASSISTANT:.*$/i, '[instruction-like text removed]')}`, refs: [] })),
      limitations: [SIM, 'Fictional demo terms only. Only that customer\'s sources were searched.', ...flags] };
  }
  // Attainment / account report.
  if (cid && /(attainment|account report|performance report|met .* missed|how did we do)/.test(l)) {
    const r = call('draft_account_report', { customerId: cid }, ag);
    if (!r.ok) return denied('cm_report', ag, r.error.message);
    return { ...base, intent: 'cm_report', agent: ag, status: 'answered', summary: `${cid}: ${r.data.attainment}; ${r.data.open} open, ${r.data.notConfigured} not configured.`,
      facts: [{ text: r.data.definition, refs: [{ kind: 'customer', id: cid }] }], limitations: [SIM, r.data.notice] };
  }
  // Commitment risks (optionally for one customer).
  if (/(commitment|sla|service level|at risk|overdue)/.test(l) && (cid || /(customer|commitment|sla)/.test(l)) && !/(pm|preventive|inspection due)/.test(l)) {
    const r = call('get_customer_commitment_risks', cid ? { customerId: cid } : {}, ag);
    if (!r.ok) return denied('cm_risks', ag, r.error.message);
    const rows = r.data as Risk[];
    const bad = rows.filter((x) => x.status === 'Overdue' || x.status === 'At Risk');
    return { ...base, intent: 'cm_risks', agent: ag, status: 'answered',
      summary: bad.length ? `${bad.length} customer commitment(s) need attention${cid ? ` for ${cid}` : ''}: ${bad.map((x) => `${x.workOrderId} ${x.kind} ${x.status}`).join('; ')}.` : `No customer commitments are At Risk or Overdue${cid ? ` for ${cid}` : ''} in your scope.`,
      facts: rows.map((x) => ({ text: `${x.id} ${x.kind} for ${x.workOrderId}: ${x.status}${x.remaining ? ` (${x.remaining})` : ''}. ${x.signals.map((s) => `${s.text} → ${s.owner}`).join('; ') || 'No blocker recorded.'}`, refs: [{ kind: 'commitment' as const, id: x.id }, { kind: 'workOrder' as const, id: x.workOrderId }] })),
      recommendation: bad.length ? 'Open each commitment for its calculation trace; assign an internal follow-up to the blocker owner. Draft customer updates only from approved facts.' : undefined,
      actions: bad.slice(0, 2).map((x) => ({ actionType: 'cm_followup', target: { kind: 'commitment', id: x.id }, params: { ownerUserId: db.customers.find((y) => y.id === x.customerId)?.coordinatorId ?? user.id, note: `Chase ${x.workOrderId}: ${x.signals[0]?.text ?? 'commitment ' + x.status}` }, label: `Follow up ${x.workOrderId}` })),
      limitations: [SIM, 'Status is deterministic from approved rules; evidence is advisory. Penalties are not calculated.'] };
  }
  // Account briefing.
  if (cid && /(brief|summary|status|how is|overview|account)/.test(l)) {
    const r = call('get_customer_service_status', { customerId: cid }, ag);
    if (!r.ok) return denied('cm_briefing', ag, r.error.message);
    return { ...base, intent: 'cm_briefing', agent: ag, status: 'answered', summary: (r.data.facts as string[])[0],
      facts: [...(r.data.facts as string[]).slice(1), ...(r.data.evidence as string[])].map((t) => ({ text: t, refs: [{ kind: 'customer' as const, id: cid }] })),
      limitations: [SIM, ...((r.data.unknowns as string[]).map((u) => `Unknown: ${u}`))] };
  }
  return null;
}
