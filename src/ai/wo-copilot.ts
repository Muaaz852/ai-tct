/**
 * Copilot intents for M05: Work Order Draft Agent, Blocker Agent, Quality
 * Evidence Agent and Report Agent (simulated, deterministic). Every fact comes
 * from an MCP tool result or an approved, permitted knowledge passage. The
 * assistant proposes previews; it never changes status, completes tasks,
 * invents evidence or releases equipment.
 */
import type { AgentId, BriefingItem, Priority, User } from '../domain/types';
import { store } from '../data/store';
import { incidentState } from '../domain/incidents';
import { can } from '../domain/rbac';
import type { CopilotAnswer, SuggestedAction } from './agents';
import type { ToolResult } from './mcp';

type Base = Omit<CopilotAnswer, 'intent' | 'agent' | 'status' | 'summary'>;
interface Ctx { base: Base; call: (tool: string, args: Record<string, unknown>, agent: AgentId) => ToolResult; assetId?: string; woId?: string; denied: (intent: string, agent: AgentId, msg: string) => CopilotAnswer }
const wo = (id: string) => ({ kind: 'workOrder' as const, id });
const SEV: Record<string, Priority> = { Critical: 'P1', High: 'P2', Medium: 'P3', Low: 'P4' };

export function askWorkOrders(user: User, q: string, c: Ctx): CopilotAnswer | null {
  const l = q.toLowerCase();
  const { base, call, denied, woId, assetId } = c;
  const db = store.get();

  // Work Order Draft Agent: "Create a corrective work order for the GPU-024 breakdown."
  if (assetId && /(create|draft|open|raise).*(work order|job)/.test(l) && !/(pm|preventive)/.test(l)) {
    const f = db.faults.filter((x) => x.assetId === assetId).map((x) => ({ f: x, st: incidentState(db, x) })).filter((x) => x.st !== 'Resolved' && x.st !== 'Cancelled / Duplicate').sort((a, b) => b.f.reportedAt.localeCompare(a.f.reportedAt))[0]?.f;
    const ex = call('find_existing_job', { assetId, faultId: f?.id }, 'maintenance');
    if (!ex.ok) return denied('wo_draft', 'maintenance', ex.error.message);
    const kb = call('query_job_knowledge', { assetId, query: 'corrective job template evidence lifecycle' }, 'maintenance');
    const cites = kb.ok ? (kb.data.hits as any[]).map((h) => h.id).slice(0, 3) : [];
    const facts: BriefingItem[] = [];
    if (f) facts.push({ text: `Open incident ${f.id} on ${assetId}: "${f.symptom}" (${f.severity}, reported ${f.reportedAt.slice(0, 16).replace('T', ' ')} UTC).`, refs: [{ kind: 'fault', id: f.id }] });
    if (ex.data.match) {
      facts.push({ text: `${ex.data.match.id} (${ex.data.match.status}) already covers this. ${ex.data.rationale}.`, refs: [wo(ex.data.match.id)] });
      return { ...base, intent: 'wo_draft', agent: 'maintenance', status: 'answered', facts, citations: cites, actions: [],
        summary: `An open job already exists: ${ex.data.match.id}. I did not draft a duplicate.`, recommendation: `Open ${ex.data.match.id}. If the new scope is genuinely different, create a draft with a distinct-scope reason from New Job.`, limitations: ['Duplicate check uses the incident, PM occurrence and service request links.'] };
    }
    const asset = db.assets.find((x) => x.id === assetId);
    const params = f
      ? { source: 'Incident', faultId: f.id, assetId, type: 'Corrective', priority: SEV[f.severity] ?? 'P3', title: `Corrective: ${f.symptom}`.slice(0, 80), scope: `Investigate and restore the reported condition using the approved corrective template. Reported: ${f.symptom}.`, originalReport: f.symptom, templateId: 'WT-CORR@1', estimatedHours: 3, aiDrafted: true }
      : { source: 'Manual request', assetId, type: 'Corrective', priority: 'P3', title: `Corrective request on ${assetId}`, scope: 'Describe the reported condition here before saving. No symptom is on record.', templateId: 'WT-CORR@1', estimatedHours: 2, aiDrafted: true };
    if (asset) facts.push({ text: `${assetId} is ${asset.availability}. Drafting a job does not change availability.`, refs: [{ kind: 'asset', id: assetId }] });
    const allowed = can(user.role, 'wo.createDraft');
    const actions: SuggestedAction[] = allowed ? [{ actionType: 'wo_create_draft', target: { kind: 'new', id: 'workOrder' }, params, label: `Preview corrective draft for ${assetId}` }] : [];
    return { ...base, intent: 'wo_draft', agent: 'maintenance', status: f ? 'answered' : 'limited', facts, citations: cites, actions,
      summary: f ? `No open job covers ${f.id}. I prepared draft fields from the incident and the approved corrective template WT-CORR rev 1.` : `No open incident on ${assetId}; only a manual draft is possible and the scope must be written by you.`,
      recommendation: allowed ? 'Review the fields in the preview. Tasks come from the approved template; I did not write repair steps.' : 'Ask a supervisor or maintenance manager to create the draft.',
      limitations: ['Priority is proposed from incident severity; the triaging supervisor confirms it.', 'No diagnosis or repair procedure is implied.', ...(allowed ? [] : ['Your role cannot create corrective drafts.'])] };
  }

  if (!woId) return null;

  // Blocker Agent: "What is holding WO-014, and what can I do?"
  if (/(hold|holding|block|blocked|blocker|waiting|stuck)/.test(l)) {
    const j = call('get_work_order', { jobId: woId }, 'inventory');
    if (!j.ok) return denied('wo_blocker', 'inventory', j.error.message);
    const parts = call('get_job_parts', { jobId: woId }, 'inventory');
    const kb = call('query_job_knowledge', { jobId: woId, query: 'parts hold resume transfer stores escalation' }, 'inventory');
    const facts: BriefingItem[] = [{ text: `${woId} is ${j.data.status}${j.data.holdReason ? ` (${j.data.holdReason})` : ''}. Next action: ${j.data.nextAction}.`, refs: [wo(woId)] }];
    const actions: SuggestedAction[] = [];
    if (parts.ok) {
      if (parts.data.hold) facts.push({ text: `Hold ${parts.data.hold.id} opened ${parts.data.hold.openedAt.slice(0, 16).replace('T', ' ')} UTC, owner ${db.users.find((u) => u.id === parts.data.hold.owner)?.name ?? parts.data.hold.owner}: ${parts.data.hold.note}`, refs: [wo(woId)] });
      for (const r of parts.data.requests as any[]) {
        facts.push({ text: `${r.id}: ${r.name} × ${r.qty} is ${r.status}. Available at job site: ${r.siteAvailable}.${r.otherSites.length ? ` Other sites: ${r.otherSites.join(', ')}.` : ' No other site has stock.'}`, refs: [{ kind: 'partRequest', id: r.id }] });
        if (['Requested', 'Short'].includes(r.status) && can(user.role, 'inv.stores')) {
          const from = (r.otherSites as string[])[0]?.split(':')[0];
          if (r.siteAvailable >= r.qty) actions.push({ actionType: 'inv_reserve', target: { kind: 'partRequest', id: r.id }, params: {}, label: `Preview reservation for ${r.id}` });
          else if (from) actions.push({ actionType: 'inv_transfer_request', target: { kind: 'partRequest', id: r.id }, params: { fromSiteId: from }, label: `Preview transfer request for ${r.id} from ${from}` });
        }
      }
    }
    const blocked = parts.ok && (parts.data.requests as any[]).some((r) => ['Requested', 'Short'].includes(r.status));
    if (!blocked && j.data.status === 'On Hold' && can(user.role, 'wo.execute')) actions.push({ actionType: 'wo_resume', target: wo(woId), params: { resolution: '' }, label: `Preview resume of ${woId}` });
    return { ...base, intent: 'wo_blocker', agent: 'inventory', status: 'answered', facts, citations: kb.ok ? (kb.data.hits as any[]).map((h) => h.id).slice(0, 2) : [], actions,
      summary: j.data.status === 'On Hold' ? `${woId} is blocked by ${j.data.holdReason ?? 'a hold'}${blocked ? '; at least one part is still short' : '; the recorded part condition is resolved'}.` : `${woId} is not on hold.`,
      recommendation: blocked ? 'Stores can reserve at site or request an inter-site transfer (preferred over purchase by KB-ESC-002); transfers need approval, dispatch and receipt. Resume only after every part is reserved or issued.' : 'Resume through the validated action when the blocker is resolved.',
      limitations: ['I cannot reserve, transfer or purchase stock myself, or resume a job on an unverified statement.', 'Stock figures come from the synthetic M09 demo ledger.'] };
  }

  // Quality Evidence Agent
  if (/(evidence|ready for review|review summary|check (the )?submission|complete enough|missing)/.test(l)) {
    const r = call('get_job_review', { jobId: woId }, 'quality');
    if (!r.ok) return denied('wo_evidence', 'quality', r.error.message);
    const ev = call('get_job_evidence', { jobId: woId }, 'quality');
    const gaps: string[] = r.data.status === 'In Progress' || r.data.status === 'Correction Required' ? r.data.submissionGaps : r.data.submissionGaps.filter((g: string) => !g.startsWith('An open hold'));
    const facts: BriefingItem[] = [
      { text: `${woId} is ${r.data.status}. ${r.data.submission ? `Submission v${r.data.submission.version}: ${r.data.submission.outcome}.` : 'No submission yet.'}`, refs: [wo(woId)] },
      { text: `${ev.ok ? ev.data.evidence.length : 0} evidence record(s) on file (synthetic demo records).`, refs: [wo(woId)] },
      ...gaps.map((g: string) => ({ text: `Gap: ${g}`, refs: [wo(woId)] })),
      ...(r.data.review?.missingItems?.length ? [{ text: `Reviewer note: ${r.data.review.missingItems.join('; ')}`, refs: [wo(woId)] }] : []),
    ];
    return { ...base, intent: 'wo_evidence', agent: 'quality', status: 'answered', facts, citations: ['KB-WO-008@1#2', 'KB-QA-003@1#1'], actions: [],
      summary: gaps.length ? `${gaps.length} gap(s) found in the record of ${woId}.` : `No record gaps found for ${woId}.`, recommendation: gaps.length ? 'Return the specific tasks for correction, or ask the technician to attach the missing evidence before submitting.' : 'The reviewer can proceed with the controlled review. I cannot approve repair or release equipment.',
      limitations: ['Completeness is checked against the bound template only; technical adequacy is for the qualified reviewer.'] };
  }

  // Report Agent
  if (/(service report|report|summar)/.test(l)) {
    const r = call('draft_service_report', { jobId: woId, audience: /customer/.test(l) ? 'customer' : 'internal' }, 'reporting');
    if (!r.ok) return denied('wo_report', 'reporting', r.error.message);
    return { ...base, intent: 'wo_report', agent: 'reporting', status: r.data.incomplete.length ? 'limited' : 'answered', facts: (r.data.text as string).split('\n').filter(Boolean).slice(0, 14).map((t) => ({ text: t, refs: [wo(woId)] })), citations: ['KB-WO-008@1#4'], actions: [],
      summary: `${r.data.status} report for ${woId} from recorded facts${r.data.incomplete.length ? `; incomplete: ${r.data.incomplete.join('; ')}` : ''}.`, recommendation: 'Download the draft from the job workspace. A reviewer approves before anything is shared; nothing is sent.',
      limitations: ['No signature, approval or release is implied.', 'Fields without recorded evidence are marked incomplete, not filled in.'] };
  }
  return null;
}
