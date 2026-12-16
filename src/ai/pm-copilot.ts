/**
 * Copilot intents for M04 (Preventive Planning, Meter Intelligence, PM Policy
 * Assistant, Maintenance Knowledge, Operational Impact). Every fact comes from
 * an MCP tool result or an approved, applicable, permitted knowledge passage.
 * The assistant explains and proposes; due targets, intervals and policy
 * approval are never changed by it.
 */
import { fmtDay, ms } from '../domain/clock';
import { isoDay, nowMs } from '../domain/clock';
import type { AgentId, BriefingItem, DB, User } from '../domain/types';
import { store } from '../data/store';
import type { CopilotAnswer, SuggestedAction } from './agents';
import type { ToolResult } from './mcp';

type Base = Omit<CopilotAnswer, 'intent' | 'agent' | 'status' | 'summary'>;
interface Ctx { base: Base; call: (tool: string, args: Record<string, unknown>, agent: AgentId) => ToolResult; assetId?: string; siteId?: string; denied: (intent: string, agent: AgentId, msg: string) => CopilotAnswer }

const PM_WORDS = /(next service|service requirement|maintenance plan|pm plan|\bPMI-|PM-DEMO|policy fields|extract .*(interval|field|policy)|schedule reference|meter threshold|reach.*(service|threshold)|preventive.*(attention|plan)|pm (needs|attention)|needs attention today)/i;
const M01_GENERIC = /^what preventive maintenance is overdue today\??$/i;
const ref = (id: string) => ({ kind: 'pmInstance' as const, id });

export function askPm(user: User, q: string, c: Ctx): CopilotAnswer | null {
  if (!PM_WORDS.test(q) || M01_GENERIC.test(q.trim())) return null;
  const l = q.toLowerCase();
  const db: DB = store.get();
  const { base, call, denied } = c;
  const pmId = q.toUpperCase().match(/\bPMI-[A-Z0-9-]+/)?.[0];

  // Policy Assistant: extract candidate fields with citations; never invent
  if (/(extract|policy fields|schedule reference|candidate fields)/.test(l)) {
    const kb = call('query_approved_pm_knowledge', { assetId: c.assetId, query: `${q} demo schedule calendar service interval hours checklist` }, 'maintenance');
    if (!kb.ok) return denied('pm_policy_extract', 'maintenance', kb.error.message);
    const facts: BriefingItem[] = [];
    const fields: string[] = [];
    let date: [string, string] | undefined;
    let hours: string | undefined;
    for (const h of kb.data.hits as any[]) {
      const m = h.text.match(/every (\d+) (days|weeks|months)/i);
      if (m && !date) { date = [m[1], m[2]]; facts.push({ text: `Calendar interval: ${m[1]} ${m[2]}. Source ${h.doc} rev ${h.revision} “${h.heading}”. Cadence: ${/fixed/i.test(h.text) ? 'fixed anchor' : /completion/i.test(h.text) ? 'completion-based' : 'not stated'}.`, refs: [] }); fields.push('calendar interval'); }
      const hm = h.text.match(/(\d+) engine hours/i);
      if (hm && !hours) { hours = hm[1]; facts.push({ text: `Meter interval: ${hm[1]} engine hours. Source ${h.doc} rev ${h.revision} “${h.heading}”.`, refs: [] }); fields.push('meter interval'); }
      const cl = h.text.match(/checklist template ([A-Z]+-[A-Z]+-[A-Z0-9]+ rev \d+)/i);
      if (cl) facts.push({ text: `Checklist reference: ${cl[1]} (reference only, no procedure steps). Source ${h.doc} rev ${h.revision}.`, refs: [] });
    }
    const missing = [!date && 'calendar interval', !hours && 'operating-hour interval'].filter(Boolean);
    const lim = [
      ...(missing.length ? [`No approved source states: ${missing.join(', ')}. These fields are left empty, not inferred.`] : []),
      ...(kb.data.excludedObsolete.length ? [`Superseded revisions not used: ${kb.data.excludedObsolete.join(', ')}.`] : []),
      ...(kb.data.excludedNotApplicable.length ? [`Not applicable to this model, excluded: ${kb.data.excludedNotApplicable.join(', ')}.`] : []),
      ...(kb.data.filteredByPermission ? [`${kb.data.filteredByPermission} passage(s) are restricted to other roles and were not retrieved.`] : []),
      'A person must verify the source and applicability. The assistant cannot approve a policy or set a mandatory interval.',
    ];
    const actions: SuggestedAction[] = date && can(user) ? [{ actionType: 'pm_create_policy_draft', target: { kind: 'new', id: 'pmPolicy' }, params: { code: 'PM-DEMO-DATE-J', name: 'Calendar service (from approved reference)', typeIds: ['GPU'], dateEvery: Number(date[0]), dateUnit: date[1], cadence: 'fixed', sourceDoc: (kb.data.hits as any[])[0]?.doc, sourceRevision: (kb.data.hits as any[])[0]?.revision, sourceSection: 'Section 3' }, label: 'Preview a policy draft from these fields' }] : [];
    return { ...base, intent: 'pm_policy_extract', agent: 'maintenance', status: facts.length ? 'answered' : 'limited', facts, citations: (kb.data.hits as any[]).map((h) => h.id).slice(0, 4), actions,
      summary: facts.length ? `${fields.length} candidate field(s) extracted with citations. Demo fixture intervals only.` : 'No approved applicable source gives interval fields. Nothing was extracted.', recommendation: 'Review the cited passage, then preview the draft. A different authorized reviewer approves.', limitations: lim };
  }

  // Preventive Planning Agent: next week's plan
  if (/(maintenance plan|pm plan|plan.*next week|next week)/.test(l)) {
    const list = call('list_pm_occurrences', { state: 'Open', pageSize: 100 }, 'planning');
    if (!list.ok) return denied('pm_plan', 'planning', list.error.message);
    const horizon = isoDay(nowMs() + 8 * 86_400_000);
    const rows = (list.data.items as any[]).filter((r) => ['Overdue', 'Due today', 'Upcoming'].includes(r.dueState) && r.dueBasis !== 'estimate' ? true : ['Overdue', 'Due today', 'Upcoming'].includes(r.dueState)).filter((r) => isoDay(ms(r.dueAt)) <= horizon);
    const ctx = call('get_pm_resource_context', { occurrenceIds: rows.map((r) => r.id) }, 'inventory');
    const items = ctx.ok ? (ctx.data.items as any[]) : [];
    const used = new Map<string, number>();
    const facts: BriefingItem[] = []; const actions: SuggestedAction[] = []; const skipped: string[] = [];
    for (const r of rows) {
      const x = items.find((i) => i.occurrenceId === r.id);
      if (r.jobStatus && !['Draft', 'Triaged'].includes(r.jobStatus)) { skipped.push(`${r.id}: ${r.workState} already (${r.jobId}); no new slot proposed.`); continue; }
      if (r.plannedSlot) { skipped.push(`${r.id}: slot already ${r.plannedSlot.status.toLowerCase()}.`); continue; }
      const tech = (x?.eligible ?? []).find((t: any) => (used.get(t.id) ?? 0) < 2) ?? undefined;
      const day = r.dueState === 'Overdue' || r.dueState === 'Due today' ? isoDay(nowMs()) : isoDay(ms(r.dueAt));
      if (!tech) { skipped.push(`${r.id} (${r.assetId}): no eligible technician at the site. Flagged for the supervisor.`); continue; }
      used.set(tech.id, (used.get(tech.id) ?? 0) + 1);
      const conf = (x?.conflicts ?? []).length ? ` Conflicts: ${(x.conflicts as string[]).join('; ')}.` : '';
      facts.push({ text: `${r.id} · ${r.assetId} · ${r.dueState}, due ${fmtDay(ms(r.dueAt))} → propose ${day} with ${tech.name} (${x.hours} h).${conf} Approved due target unchanged.`, refs: [ref(r.id)] });
      if (actions.length < 3) actions.push({ actionType: 'pm_plan_slot', target: { kind: 'pmInstance', id: r.id }, params: { slotDay: day, technicianId: tech.id, hours: x.hours, reason: 'Copilot plan proposal' }, label: `Preview slot for ${r.id}` });
    }
    const kb = call('query_approved_pm_knowledge', { query: 'planning slots evaluation escalation' }, 'planning');
    return { ...base, intent: 'pm_plan', agent: 'planning', status: 'answered', facts: [...facts, ...skipped.map((t) => ({ text: `Skipped: ${t}`, refs: [] }))], citations: kb.ok ? (kb.data.hits as any[]).map((h) => h.id).slice(0, 2) : ['KB-PM-005@1#2'], actions,
      summary: `${facts.length} slot proposal(s) drafted for occurrences due by ${fmtDay(Date.parse(horizon))}; ${skipped.length} skipped or conflicted.`, recommendation: 'Preview each slot. A supervisor approves proposals from planners. Nothing is booked until then.',
      limitations: ['Full resource optimization is M06; this is a limited proposal using current shift data.', 'Future-day shifts are not rostered yet, so the on-shift check applies to today only.'] };
  }

  // Meter Intelligence: estimate
  if (/(reach|when will|estimate)/.test(l) && (c.assetId || pmId)) {
    const id = pmId ?? db.pmInstances.find((i) => i.assetId === c.assetId && i.status === 'Scheduled')?.id;
    const occ = id ? call('get_pm_occurrence', { occurrenceId: id }, 'equipment_intel') : undefined;
    if (!occ?.ok) return denied('pm_estimate', 'equipment_intel', occ?.ok === false ? occ.error.message : 'No open occurrence found.');
    const o = occ.data;
    const est = o.estimate;
    return { ...base, intent: 'pm_estimate', agent: 'equipment_intel', status: est?.quality === 'Adequate' ? 'answered' : 'limited', citations: ['KB-PM-005@1#1'], actions: [],
      facts: [{ text: `${o.id}: target ${o.targetMeter ?? 'n/a'}, latest accepted reading ${o.latestAcceptedMeter ?? 'n/a'}. Due basis: ${o.dueBasis}. Confirmed due ${o.dueBasis === 'estimate' ? 'NOT yet established' : fmtDay(ms(o.dueAt))}.`, refs: [ref(o.id)] },
        ...(est ? [{ text: est.day ? `Estimated crossing around ${fmtDay(Date.parse(est.day))} (${est.note})` : est.note, refs: [] }] : [])],
      summary: o.dueBasis === 'estimate' ? `ESTIMATE only: ${est?.day ? `around ${fmtDay(Date.parse(est.day))}` : 'no date can be projected from the available readings'}. It is not a confirmed due date.` : `${o.id} has a confirmed due date; no estimate is needed.`,
      limitations: ['Deterministic trigger checks are authoritative. An estimate is never a mandatory due date.', ...(est?.quality === 'Insufficient' ? [est.note] : [])] };
  }

  // Next service requirement / why overdue (asset or occurrence)
  const targetId = pmId ?? (c.assetId ? db.pmInstances.find((i) => i.assetId === c.assetId && i.status === 'Scheduled')?.id : undefined);
  if (targetId) {
    const occ = call('get_pm_occurrence', { occurrenceId: targetId }, 'planning');
    if (!occ.ok) return denied('pm_occurrence', 'planning', occ.error.code === 'unauthorized' ? 'Access denied. That occurrence is outside your authorized scope, and no details are shown.' : occ.error.message);
    const o = occ.data;
    const enr = call('get_asset_pm_enrollment', { assetId: o.assetId }, 'maintenance');
    const kb = call('query_approved_pm_knowledge', { assetId: o.assetId, query: `${o.policy} calendar service interval fixed cadence` }, 'maintenance');
    const hist = call('get_pm_history', { assetId: o.assetId }, 'maintenance');
    const facts: BriefingItem[] = [
      { text: `${o.id} on ${o.assetId}: ${o.dueState} (${o.trigger}), ${o.remaining}. Bound policy ${o.policy}.`, refs: [ref(o.id)] },
      { text: `Formula: ${o.formula}`, refs: [] },
      ...(o.targetMeter != null ? [{ text: `Meter target ${o.targetMeter}; latest accepted reading ${o.latestAcceptedMeter ?? 'none'}${o.qualifiedAt ? `; first qualifying observation ${o.qualifyingObservation}` : ''}.`, refs: [] }] : []),
      ...(o.jobId ? [{ text: `Linked job ${o.jobId} (${o.jobStatus}); work state ${o.workState}.`, refs: [{ kind: 'workOrder' as const, id: o.jobId }] }] : [{ text: 'No linked job yet.', refs: [] }]),
      ...(hist.ok && hist.data.items.length ? [{ text: `Prior service: ${hist.data.items.map((h: any) => `${h.occurrenceId} ${h.onTime ? 'on time' : `${h.lateDays} d late`}`).join('; ')}.`, refs: [] }] : [{ text: 'No prior PM completion on record for this asset.', refs: [] }]),
      ...(o.corrective.jobs.length || o.corrective.incidents.length ? [{ text: `Active corrective context: ${[...o.corrective.jobs, ...o.corrective.incidents].join(', ')}. The PM obligation is not waived.`, refs: [] }] : []),
      ...(o.needsData ? [{ text: `Data gap: ${o.needsData}`, refs: [] }] : []),
    ];
    const actions: SuggestedAction[] = [];
    if (['Overdue', 'Due today'].includes(o.dueState) && !o.acknowledged) actions.push({ actionType: 'pm_acknowledge', target: { kind: 'pmInstance', id: o.id }, label: `Acknowledge ${o.id}` });
    if (!o.jobId && o.dueState !== 'Needs data') actions.push({ actionType: 'pm_create_job_draft', target: { kind: 'pmInstance', id: o.id }, label: `Preview job draft for ${o.id}` });
    const state = o.dueState === 'Overdue' ? `overdue (${o.remaining})` : o.dueState === 'Due today' ? 'due today' : o.dueState === 'Needs data' ? 'missing data, so no due state can be confirmed' : o.dueState === 'Upcoming' ? 'upcoming, not yet due' : 'not due yet';
    return { ...base, intent: 'pm_occurrence', agent: 'planning', status: o.needsData ? 'limited' : 'answered', facts, citations: kb.ok ? (kb.data.hits as any[]).map((h) => h.id).slice(0, 3) : [], actions,
      summary: `${o.assetId}'s next service ${o.id} is ${state}.${enr.ok && enr.data.enrollments.length > 1 ? ` ${enr.data.enrollments.length} enrollments exist.` : ''}`,
      recommendation: o.dueState === 'Overdue' ? 'Draft or progress the job and propose a slot today. A later slot does not change the overdue status.' : undefined,
      limitations: [...(kb.ok && kb.data.limitation ? [kb.data.limitation] : []), 'Demo fixture intervals, not OEM recommendations. Confirmed due uses accepted evidence only; any projection is labeled an estimate.'] };
  }

  // Daily attention list
  const m = call('get_pm_metrics', {}, 'planning');
  if (!m.ok) return denied('pm_attention', 'planning', m.error.message);
  const list = call('list_pm_occurrences', { state: 'Open', pageSize: 100 }, 'planning');
  const rows = (list.ok ? (list.data.items as any[]) : []).filter((r) => ['Overdue', 'Due today', 'Needs data'].includes(r.dueState));
  const facts: BriefingItem[] = rows.map((r) => ({ text: `${r.id} · ${r.assetId} · ${r.dueState} · ${r.remaining} · ${r.policy} · ${r.jobId ? `${r.jobId} ${r.jobStatus}` : 'no job'}${r.needsData ? ` · ${r.needsData}` : ''}`, refs: [ref(r.id)] }));
  const first = rows.find((r) => r.dueState === 'Overdue' && !r.jobId);
  return { ...base, intent: 'pm_attention', agent: 'planning', status: 'answered', facts, citations: ['KB-PM-004@1#1', 'KB-PM-005@1#1'],
    summary: `${m.data.counts.overdue} overdue, ${m.data.counts.dueToday} due today, ${m.data.counts.upcoming} upcoming; ${m.data.counts.needsData} need data (counted separately).`,
    recommendation: first ? `Start with ${first.id}: it is overdue without a job.` : undefined,
    actions: first ? [{ actionType: 'pm_create_job_draft', target: { kind: 'pmInstance', id: first.id }, label: `Preview job draft for ${first.id}` }] : [], limitations: ['Counts are occurrences (instances), not jobs.'] };
}
const can = (u: User) => ['maint_manager', 'planner'].includes(u.role);
