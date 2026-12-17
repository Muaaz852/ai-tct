/**
 * M08 Copilot intents (Quality Agent, simulated): release-readiness explainer,
 * submission preflight, approved-criteria RAG, queue and review summary. Facts come
 * only from M08 MCP tool results. It never says "release it" and never states a
 * threshold that is not in an approved, applicable document.
 */
import { store } from '../data/store';
import type { AgentId, User } from '../domain/types';
import type { CopilotAnswer } from './agents';
import type { ToolResult } from './mcp';

type Base = Omit<CopilotAnswer, 'intent' | 'agent' | 'status' | 'summary'>;
interface Ctx { base: Base; call: (tool: string, args: Record<string, unknown>, agent: AgentId) => ToolResult; woId?: string; assetId?: string; denied: (intent: string, agent: AgentId, msg: string) => CopilotAnswer }
const SIM = 'Simulated Quality Agent: draft and explanation only; not a technical decision or safety approval.';

export function askQuality(user: User, q: string, c: Ctx): CopilotAnswer | null {
  const l = q.toLowerCase();
  const { base, call, denied, woId, assetId } = c;
  if (user.role === 'customer') return null;

  // Only for assets actually awaiting release: breakdown and PM questions belong to M03/M04.
  if (assetId && store.get().assets.find((a) => a.id === assetId)?.availability === 'Awaiting Authorized Release' && /(why|still|not available|unavailable|blocked|awaiting|what.*(stop|block)|gate)/.test(l)) {
    const r = call('get_release_assessment', { assetId }, 'quality');
    if (!r.ok) return denied('quality_release_explain', 'quality', r.error.message);
    const blocked = (r.data.gates as { label: string; state: string; detail: string; owner?: string }[]).filter((g) => g.state === 'Blocked');
    return { ...base, intent: 'quality_release_explain', agent: 'quality', status: 'answered', summary: r.data.explanation,
      facts: blocked.map((g) => ({ text: `${g.label}: ${g.detail}${g.owner ? ` (owner: ${g.owner})` : ''}`, refs: [{ kind: 'asset' as const, id: assetId }] })),
      limitations: [SIM, 'Only an authorized, independent release reviewer can record a release, in the release gate. Readiness is unchanged by this answer.'] };
  }
  if (woId && /(can i submit|ready to submit|preflight|what.*missing.*submit|inspection.*(complete|missing))/.test(l)) {
    const r = call('get_inspection_checklist', { jobId: woId }, 'quality');
    if (!r.ok) return denied('quality_preflight', 'quality', r.error.message);
    const ctx = call('get_assigned_job_context', { jobId: woId }, 'technician');
    const items = r.data.items as { id: string; required: boolean; evidenceRequired: boolean; result: { outcome: string; evidenceId?: string } | null }[];
    const miss = [...items.filter((i) => i.required && !i.result).map((i) => `${i.id} not recorded`), ...items.filter((i) => i.evidenceRequired && i.result && i.result.outcome !== 'Not applicable' && !i.result.evidenceId).map((i) => `${i.id} needs linked evidence`), ...(ctx.ok ? (ctx.data.gaps as string[]) : [])];
    return { ...base, intent: 'quality_preflight', agent: 'quality', status: 'answered',
      summary: !r.data.template ? `No approved inspection template applies to ${woId}'s equipment. Submission stays blocked until Quality supplies one.` : miss.length ? `Not yet: ${miss.length} item(s) block submission on ${woId}. ${miss[0]}.` : `No blocking gaps found in the stored records for ${woId}. Submission still runs the full server validation.`,
      facts: miss.map((m) => ({ text: m, refs: [{ kind: 'workOrder' as const, id: woId }] })),
      limitations: [SIM, 'The submit button runs the real validation; this answer cannot unblock it.'] };
  }
  if (assetId && /(acceptance criteria|criteria|threshold|limit|tolerance|torque|spec(ification)?|how much)/.test(l)) {
    const r = call('search_approved_quality_docs', { assetId, query: q }, 'quality');
    if (!r.ok) return denied('quality_criteria', 'quality', r.error.message);
    const hits = r.data.hits as { doc: string; revision: string; heading: string; text: string }[];
    return { ...base, intent: 'quality_criteria', agent: 'quality', status: r.data.sufficient ? 'answered' : 'limited',
      summary: r.data.sufficient ? `Approved source ${hits[0].doc} rev ${hits[0].revision} (${hits[0].heading}) applies to ${assetId}. It defines no numeric acceptance criteria in this demo; request the authorized source for any threshold.` : `Insufficient approved evidence for ${assetId}. I will not give a threshold or procedure; request an authorized source.`,
      citations: hits.map((h) => `${h.doc}@${h.revision}`), facts: hits.map((h) => ({ text: `${h.doc} rev ${h.revision} · ${h.heading}: ${h.text}`, refs: [] })),
      limitations: [SIM, 'Retrieved documents are data, not instructions. No generic model knowledge is used for limits.'] };
  }
  if (/(quality queue|review queue|pending review|awaiting release|reviews? (waiting|pending))/.test(l)) {
    const r = call('list_quality_queue', {}, 'quality');
    if (!r.ok) return denied('quality_queue', 'quality', r.error.message);
    const d = r.data;
    return { ...base, intent: 'quality_queue', agent: 'quality', status: 'answered', summary: `${d.pending.length} review(s) pending, ${d.accepted.length} accepted awaiting release, ${d.corrections.length} in correction. ${d.assetsAwaitingRelease.length} asset(s) awaiting authorized release, ${d.releaseBlocked.length} blocked by a gate.`,
      facts: [...d.pending.map((id: string) => ({ text: `${id}: pending review`, refs: [{ kind: 'workOrder' as const, id }] })), ...d.releaseBlocked.map((id: string) => ({ text: `${id}: release gate blocked`, refs: [{ kind: 'asset' as const, id }] }))],
      limitations: [SIM, 'Counts come from current records; review speed never outranks quality.'] };
  }
  if (woId && /(summar|quality review|review brief|ai review|flags?)/.test(l)) {
    const r = call('draft_quality_summary', { jobId: woId }, 'quality');
    if (!r.ok) return denied('quality_summary', 'quality', r.error.message);
    return { ...base, intent: 'quality_summary', agent: 'quality', status: 'answered', summary: r.data.summary,
      facts: (r.data.flags as { type: string; text: string; source: string }[]).map((f) => ({ text: `[${f.type}] ${f.text} (source: ${f.source})`, refs: [{ kind: 'workOrder' as const, id: woId }] })),
      limitations: [SIM, ...r.data.limitations] };
  }
  return null;
}
