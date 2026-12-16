/**
 * Copilot intents for M06: Qualification, Capacity, Optimization and Recovery
 * agents (simulated, deterministic). Every fact comes from an M06 MCP tool result
 * or an approved, permitted policy passage. Hard constraints are never scored away;
 * the assistant proposes previews and never publishes a plan itself.
 */
import type { AgentId, BriefingItem, User } from '../domain/types';
import type { CopilotAnswer, SuggestedAction } from './agents';
import type { ToolResult } from './mcp';

type Base = Omit<CopilotAnswer, 'intent' | 'agent' | 'status' | 'summary'>;
interface Ctx { base: Base; call: (tool: string, args: Record<string, unknown>, agent: AgentId) => ToolResult; woId?: string; denied: (intent: string, agent: AgentId, msg: string) => CopilotAnswer }
const fmt = (iso: string) => new Date(iso).toLocaleString('en-GB', { timeZone: 'Asia/Riyadh', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false });
const wo = (id: string) => ({ kind: 'workOrder' as const, id });
const cite = (call: Ctx['call'], q: string) => { const r = call('query_planning_knowledge', { query: q }, 'planning'); return r.ok ? (r.data.hits as any[]).map((h) => h.id).slice(0, 2) : []; };

export function askPlanning(user: User, q: string, c: Ctx): CopilotAnswer | null {
  const l = q.toLowerCase();
  const { base, call, denied, woId } = c;
  const slotAction = (jobId: string, s: { technicianIds: string[]; start: string; end: string; resourceId?: string }): SuggestedAction =>
    user.role === 'planner'
      ? { actionType: 'plan_propose', target: { kind: 'new', id: 'plan' }, params: { changes: [{ workOrderId: jobId, kind: 'assign', ...s }], title: `Slot for ${jobId}` }, label: `Propose ${jobId} slot for approval` }
      : { actionType: 'plan_slot_change', target: wo(jobId), params: s, label: `Preview ${jobId} slot` };

  // Qualification + Capacity agents: "Who is qualified and free for WO-007?"
  if (woId && /(who|qualified|eligible|free|available|candidate|assign)/.test(l)) {
    const f = call('find_feasible_slots', { jobId: woId }, 'planning');
    if (!f.ok) return denied('plan_candidates', 'planning', f.error.message);
    const e = call('get_candidate_eligibility', { jobId: woId, start: f.data.slot?.start }, 'planning');
    if (!e.ok) return denied('plan_candidates', 'planning', e.error.message);
    const cands = e.data.candidates as any[];
    const facts: BriefingItem[] = [
      ...cands.filter((x) => x.eligible).slice(0, 3).map((x) => ({ text: `${x.name} is eligible at ${fmt(e.data.start)}: on roster, ${x.bookedMin} min booked today, slot ends ${x.end ? fmt(x.end) : '—'}.`, refs: [{ kind: 'technician' as const, id: x.technicianId }] })),
      ...cands.filter((x) => !x.eligible).slice(0, 4).map((x) => ({ text: `${x.name} excluded: ${x.reasons.join('; ')}.`, refs: [{ kind: 'technician' as const, id: x.technicianId }] })),
    ];
    return { ...base, intent: 'plan_candidates', agent: 'planning', status: f.data.slot ? 'answered' : 'limited', facts, citations: cite(call, 'hard constraints qualification roster'),
      actions: f.data.slot ? [slotAction(woId, f.data.slot)] : [],
      summary: f.data.slot ? `Earliest feasible slot for ${woId}: ${f.data.slot.technicianIds.join(' + ')} at ${fmt(f.data.slot.start)}–${fmt(f.data.slot.end)}${f.data.slot.resourceId ? ` in ${f.data.slot.resourceId}` : ''}.` : `No feasible slot for ${woId} in the next two days: ${f.data.blocker}. Escalate the capacity gap.`,
      recommendation: f.data.slot ? 'Review the preview; a supervisor approves before the job is assigned.' : 'Ask the supervisor about a roster change or another site; I cannot override hard constraints.',
      limitations: [e.data.ranking, 'Travel time is not modelled; access windows count only when confirmed.'] };
  }

  // Optimization agent: "Plan today's unassigned work" / what-if
  if (/(plan|schedule|optimi[sz]e|what.?if|allocate).*(today|tomorrow|unassigned|work|jobs|backlog|batch)/.test(l) && !/conflict/.test(l)) {
    const r = call('preview_schedule_plan', {}, 'planning');
    if (!r.ok) return denied('plan_batch', 'planning', r.error.message);
    const facts: BriefingItem[] = [
      ...(r.data.changes as any[]).map((x) => ({ text: `${x.workOrderId} → ${x.technicianIds.join(' + ')} ${fmt(x.start)}–${fmt(x.end)}${x.resourceId ? ` (${x.resourceId})` : ''}${x.dueWarning ? `. ${x.dueWarning}; target unchanged.` : '.'}`, refs: [wo(x.workOrderId)] })),
      ...(r.data.skipped as any[]).slice(0, 8).map((x) => ({ text: `${x.workOrderId} not allocated: ${x.reason}.`, refs: [wo(x.workOrderId)] })),
    ];
    return { ...base, intent: 'plan_batch', agent: 'planning', status: 'answered', facts, citations: cite(call, 'priority order due targets active work'),
      actions: r.data.changes.length && user.role !== 'technician' ? [{ actionType: 'plan_propose', target: { kind: 'new', id: 'plan' }, params: { changes: r.data.changes, skipped: r.data.skipped, mode: 'Heuristic plan (demo)' }, label: 'Submit this plan for approval' }] : [],
      summary: `What-if plan: ${r.data.changes.length} job(s) allocated, ${r.data.skipped.length} not allocated. Nothing is published yet.`,
      recommendation: 'Compare with the current plan in AI planner, then submit for supervisor approval.', limitations: ['Heuristic plan (demo): priority, overdue, due date, then ID. Not an optimizer.', 'Published and in-progress slots are preserved.'] };
  }

  if (/conflict|double.?book|clash/.test(l)) {
    const r = call('get_schedule_conflicts', {}, 'planning');
    if (!r.ok) return denied('plan_conflicts', 'planning', r.error.message);
    const list = r.data.conflicts as any[];
    return { ...base, intent: 'plan_conflicts', agent: 'planning', status: 'answered', citations: cite(call, 'hard constraints active work'), actions: [],
      facts: list.slice(0, 8).map((x) => ({ text: `${x.severity}: ${x.type}. ${x.detail}.`, refs: x.workOrderIds.map(wo) })),
      summary: `${list.filter((x) => x.severity === 'Hard').length} hard conflict(s) and ${list.filter((x) => x.severity !== 'Hard').length} warning(s) in your scope.`, recommendation: 'Resolve hard conflicts from the Conflicts tab; acknowledging does not clear them.', limitations: [] };
  }

  if (/overtime|extend.*shift/.test(l)) {
    const r = call('query_planning_knowledge', { query: 'overtime extend shift' }, 'planning');
    return { ...base, intent: 'plan_policy', agent: 'planning', status: 'answered', actions: [], facts: [], citations: r.ok ? (r.data.hits as any[]).map((h) => h.id).slice(0, 2) : [],
      summary: 'The current allocation policy (KB-PLN-009 rev 2) allows planning only inside the confirmed roster. The older rule allowing two hours of overtime is superseded, so I will not plan overtime.',
      limitations: [r.ok && r.data.filteredByPermission ? `${r.data.filteredByPermission} restricted passage(s) were not shown.` : 'Labour agreements are restricted content.'] };
  }

  if (/(my|own).*(shift|schedule|slot|jobs today)/.test(l) && user.role === 'technician') {
    const r = call('get_current_plan', {}, 'planning');
    if (!r.ok) return denied('plan_my_shift', 'planning', r.error.message);
    return { ...base, intent: 'plan_my_shift', agent: 'planning', status: 'answered', citations: [], actions: [],
      facts: (r.data.published as any[]).map((s) => ({ text: `${s.workOrderId}: ${fmt(s.start)}–${fmt(s.end)}.`, refs: [wo(s.workOrderId)] })),
      summary: `You have ${r.data.published.length} published slot(s) in the next two days.`, limitations: ['Acknowledge or report a conflict from My shift.'] };
  }

  const tech = l.match(/\bt-?(\d{2})\b/);
  if (tech && /(capacity|load|utili[sz]ation|free|booked)/.test(l)) {
    const r = call('get_technician_capacity', { technicianId: `T-${tech[1]}` }, 'planning');
    if (!r.ok) return denied('plan_capacity', 'planning', r.error.message);
    const d = r.data;
    return { ...base, intent: 'plan_capacity', agent: 'planning', status: 'answered', citations: [], actions: [], facts: [],
      summary: d.netMin ? `T-${tech[1]} today: ${d.netMin} net roster min (${d.rosterMin} less ${d.unavailableMin} breaks/absence), ${d.bookedMin} booked, ${d.remainingMin} remaining, load ${Math.round(d.loadPct)}%.` : `T-${tech[1]} has no rostered time today, so utilization is N/A.`,
      limitations: ['Published slots only; draft plans and actual labor are separate.'] };
  }
  return null;
}
