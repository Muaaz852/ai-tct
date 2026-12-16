/**
 * M07 Copilot intents: Field Work Assistant, Shift & Notification, Voice
 * Documentation and Customer Request agents (simulated, deterministic). Facts come
 * only from M07 MCP tool results. Customers are confined to their own request status.
 */
import type { AgentId, User } from '../domain/types';
import type { CopilotAnswer } from './agents';
import type { ToolResult } from './mcp';

type Base = Omit<CopilotAnswer, 'intent' | 'agent' | 'status' | 'summary'>;
interface Ctx { base: Base; call: (tool: string, args: Record<string, unknown>, agent: AgentId) => ToolResult; woId?: string; denied: (intent: string, agent: AgentId, msg: string) => CopilotAnswer }
const fmt = (iso: string) => new Date(iso).toLocaleString('en-GB', { timeZone: 'Asia/Riyadh', hour: '2-digit', minute: '2-digit', hour12: false });
const wo = (id: string) => ({ kind: 'workOrder' as const, id });

export function askMobile(user: User, q: string, c: Ctx): CopilotAnswer | null {
  const l = q.toLowerCase();
  const { base, call, denied, woId } = c;

  // Customer Request Agent: own request status only; everything internal is refused.
  if (user.role === 'customer') {
    if (/(technician|roster|labor|labour|stock|internal|note|evidence|cost|who is working|staff|other customer)/.test(l))
      return denied('customer_scope', 'customer', 'I can only share the status of your own service requests. Internal notes, staff details, labor, stock and other customers’ records are not available.');
    const r = call('get_customer_visible_status', {}, 'customer');
    if (!r.ok) return denied('customer_status', 'customer', r.error.message);
    const rows = r.data as { id: string; assetId: string; status: string; reportedAt: string }[];
    return { ...base, intent: 'customer_status', agent: 'customer', status: 'answered', summary: rows.length ? `You have ${rows.length} service request(s). The latest, ${rows[0].id} on ${rows[0].assetId}, is "${rows[0].status}".` : 'You have no service requests yet.',
      facts: rows.slice(0, 5).map((x) => ({ text: `${x.id} · ${x.assetId}: ${x.status}`, refs: [] })), limitations: ['Customer-safe status only. No response time is promised here; the full customer portal is M11.'] };
  }
  if (user.role !== 'technician') return null;

  // Shift & Notification Agent: "what's next / my jobs today"
  if (!woId && /(my (jobs|shift|work|day)|what('?s| is) next|next job|today)/.test(l)) {
    const r = call('get_my_shift_and_jobs', { filter: 'today' }, 'technician');
    if (!r.ok) return denied('mobile_today', 'technician', r.error.message);
    const jobs = r.data.jobs as any[];
    const next = jobs.find((j) => j.status === 'Assigned' && j.slot) ?? jobs[0];
    return { ...base, intent: 'mobile_today', agent: 'technician', status: 'answered',
      summary: jobs.length ? `You have ${jobs.length} open job(s) today. ${next ? `Next: ${next.id} on ${next.assetId}${next.slot ? ` at ${fmt(next.slot.start)}` : ''} (${next.status}).` : ''}` : 'No open jobs are assigned to you today.',
      facts: jobs.map((j) => ({ text: `${j.id} ${j.status} · ${j.assetId}${j.slot ? ` · planned ${fmt(j.slot.start)}–${fmt(j.slot.end)}` : ' · no published slot'}`, refs: [wo(j.id)] })),
      limitations: ['Planned slots are not actual labor. Acknowledging a slot does not start the job.'] };
  }
  if (!woId) return null;

  // Voice Documentation Agent: "summarize my notes on WO-016"
  if (/(summar|my notes|what did i record)/.test(l)) {
    const r = call('get_assigned_job_context', { jobId: woId }, 'technician');
    if (!r.ok) return denied('mobile_notes', 'technician', r.error.message);
    const done = (r.data.tasks as any[]).filter((t) => t.status === 'Done' || t.status === 'Not applicable');
    return { ...base, intent: 'mobile_notes', agent: 'technician', status: 'answered', summary: `${woId}: ${done.length} of ${r.data.tasks.length} task(s) recorded and ${r.data.evidence} evidence item(s). ${r.data.gaps.length ? `Still missing: ${r.data.gaps.join('; ')}.` : 'Nothing missing for submission.'}`,
      facts: done.map((t) => ({ text: `${t.id} ${t.label}: ${t.status}`, refs: [wo(woId)] })), limitations: ['Only what you recorded is summarised. Nothing is inferred about work not recorded.'] };
  }
  // Field Work Assistant: "draft a supervisor follow-up for WO-016"
  if (/(supervisor|follow.?up|message my)/.test(l)) {
    const r = call('get_assigned_job_context', { jobId: woId }, 'technician');
    if (!r.ok) return denied('mobile_followup', 'technician', r.error.message);
    return { ...base, intent: 'mobile_followup', agent: 'technician', status: 'answered', summary: `Draft for your supervisor (not sent): "${woId} on ${r.data.assetId} is ${r.data.status}. ${r.data.gaps.length ? `Open items: ${r.data.gaps.slice(0, 3).join('; ')}.` : 'All required items are recorded.'} Please advise."`,
      facts: [], limitations: ['This is a draft. Nothing is sent; external messaging is M16/M17.'] };
  }
  return null;
}
