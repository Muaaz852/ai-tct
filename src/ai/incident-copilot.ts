/**
 * Copilot intents for M03 (Triage, Maintenance Investigation, Recovery
 * Planning, Communication and Repeat Fault agents). Every fact comes from an
 * MCP tool result or an approved, applicable, permitted knowledge passage.
 */
import { fmtDateTime } from '../domain/clock';
import { closureBlockers, incidentState, incPriority, isActiveIncident } from '../domain/incidents';
import type { AgentId, BriefingItem, DB, User } from '../domain/types';
import { store } from '../data/store';
import { dueEscalations, equivalentJob } from '../services/incidents';
import type { CopilotAnswer, SuggestedAction } from './agents';
import { investigationFor } from './mcp-incidents';
import type { ToolResult } from './mcp';

type Base = Omit<CopilotAnswer, 'intent' | 'agent' | 'status' | 'summary'>;
interface Ctx { base: Base; call: (tool: string, args: Record<string, unknown>, agent: AgentId) => ToolResult; assetId?: string; siteId?: string; denied: (intent: string, agent: AgentId, msg: string) => CopilotAnswer }

const INCIDENT_WORDS = /(breakdown|incident|escalat|break down again|broke down|next steps|repeat issue|evidence for|corrective job|existing (active )?job|eligible to take|update for the customer|customer update|downtime remain|blocked by parts|\bF-\d{3}\b)/i;

function resolveIncident(db: DB, q: string, assetId?: string) {
  const id = q.toUpperCase().match(/\bF-\d{3,}\b/)?.[0];
  if (id) return id;
  if (assetId) return db.faults.filter((f) => f.assetId === assetId && isActiveIncident(f)).sort((a, b) => b.reportedAt.localeCompare(a.reportedAt))[0]?.id;
  return undefined;
}

export function askIncidents(user: User, q: string, c: Ctx): CopilotAnswer | null {
  if (!INCIDENT_WORDS.test(q)) return null;
  const l = q.toLowerCase();
  const db = store.get();
  const { base, call, denied } = c;
  const incId = resolveIncident(db, q, c.assetId);
  const ref = (id: string) => ({ kind: 'fault' as const, id });

  // Supervisor escalation (policy + observed facts)
  if (/escalat/.test(l)) {
    const kb = call('query_incident_knowledge', { query: 'incident escalation thresholds acknowledge triage owner' }, 'automation');
    const list = call('list_incidents', { pageSize: 200 }, 'automation');
    if (!list.ok) return denied('escalation', 'automation', list.error.message);
    const visible = new Set(list.data.items.map((x: any) => x.id));
    const open = db.escalations.filter((e) => !e.acknowledgedAt && visible.has(e.incidentId));
    const due = dueEscalations(db).filter((x) => visible.has(x.f.id));
    const facts: BriefingItem[] = [
      ...open.map((e) => ({ text: `${e.id} on ${e.incidentId}: ${e.reason} Triggered ${fmtDateTime(e.triggeredAt)}, not yet acknowledged.`, refs: [ref(e.incidentId)] })),
      ...due.map((x) => ({ text: `${x.f.id} now meets ${x.ruleId}: ${x.reason} (will notify once when the escalation check runs).`, refs: [ref(x.f.id)] })),
    ];
    return { ...base, intent: 'incident_escalation', agent: 'automation', status: 'answered', facts, citations: kb.ok ? kb.data.hits.map((h: any) => h.id).slice(0, 2) : [],
      summary: facts.length ? `${open.length} open escalation(s) and ${due.length} incident(s) newly over a threshold in your scope.` : 'No incident in your scope needs escalation right now.',
      recommendation: open.length ? 'Acknowledge each escalation in Breakdowns → Triage & escalations; the incident stays visible until resolved.' : undefined,
      actions: open.slice(0, 2).map((e) => ({ actionType: 'acknowledge_escalation', target: { kind: 'escalation', id: e.id }, label: `Acknowledge ${e.id}` })),
      limitations: ['Thresholds are demo values (KB-INC-004 rev 1), not TCT commitments.'] };
  }

  // Urgent breakdowns / blocked by parts (register queries)
  if (/(urgent|which breakdowns|blocked by parts|incidents? (are )?blocked)/.test(l) && !incId) {
    const args: Record<string, unknown> = { pageSize: 200 };
    if (c.siteId) args.siteIds = [c.siteId];
    const r = call('list_incidents', args, 'operations');
    if (!r.ok) return denied('incident_list', 'operations', r.error.message);
    const blocked = /blocked/.test(l);
    const rows = r.data.items.filter((x: any) => (blocked ? x.state === 'Blocked' : ['Critical', 'High'].includes(x.priority)));
    const facts: BriefingItem[] = rows.map((x: any) => {
      const parts = blocked ? call('get_incident_parts_context', { incidentId: x.id }, 'inventory') : undefined;
      const p = parts?.ok ? parts.data.parts.map((y: any) => `${y.part} (${y.status}; ${y.availableHere} free here${y.elsewhere.length ? `, free at ${y.elsewhere.map((e: any) => `${db.sites.find((s) => s.id === e.siteId)?.name} ${e.free}`).join(', ')}` : ''})`).join('; ') : '';
      return { text: `${x.id} · ${x.priority} · ${x.state} · ${x.assetId} at ${db.sites.find((s) => s.id === x.siteId)?.name}${x.jobs.length ? ` · ${x.jobs.map((j: any) => `${j.id} ${j.status}`).join(', ')}` : ' · no job yet'}${p ? ` · parts: ${p}` : ''}.`, refs: [ref(x.id)] };
    });
    return { ...base, intent: blocked ? 'incident_blocked' : 'incident_urgent', agent: blocked ? 'inventory' : 'operations', status: 'answered', facts, citations: ['KB-INC-003@2#2'],
      summary: rows.length ? `${rows.length} ${blocked ? 'incident(s) blocked' : 'Critical or High incident(s)'}${c.siteId ? ` at ${db.sites.find((s) => s.id === c.siteId)?.name}` : ''}.` : `No ${blocked ? 'blocked' : 'urgent'} incidents in your scope.`,
      limitations: blocked ? ['Stores decide transfers and purchases in M09; nothing is reserved or bought here.'] : ['Priority is an operational category, not a diagnosis.'], actions: [] };
  }

  if (!incId) return null;
  const inc = call('get_incident', { incidentId: incId }, 'maintenance');
  if (!inc.ok) return denied('incident', 'maintenance', inc.error.code === 'unauthorized' ? 'Access denied. That incident is outside your authorized scope, and no details are shown.' : inc.error.message);
  const f = db.faults.find((x) => x.id === incId)!;
  const actions: SuggestedAction[] = [];

  if (/(update for the customer|customer update|draft an update)/.test(l)) {
    const d = call('draft_incident_communication', { incidentId: incId, channel: 'Email (simulated)' }, 'customer');
    if (!d.ok) return denied('incident_communication', 'customer', d.error.message);
    return { ...base, intent: 'incident_communication', agent: 'customer', status: 'answered', facts: [{ text: d.data.body, refs: [ref(incId)] }], citations: ['KB-COM-005@1#1', 'KB-COM-005@1#2'],
      summary: `Draft update for ${f.id} using ${d.data.facts.length} verified facts. Excluded: ${d.data.excluded.join(', ')}.`, recommendation: 'Save it as a draft in the incident Communications tab; a second person approves it. Nothing is sent in this prototype.',
      limitations: ['Simulated channel preview only.'], actions: [] };
  }
  if (/(eligible|who can take|who should take)/.test(l)) {
    const e = call('get_eligible_owner_or_technicians', { incidentId: incId }, 'planning');
    if (!e.ok) return denied('incident_staffing', 'planning', e.error.message);
    const facts: BriefingItem[] = [
      ...e.data.eligible.map((x: any) => ({ text: `Eligible: ${x.name} (${x.bookedMinutes} min booked${x.warnings.length ? `; ${x.warnings.join('; ')}` : ''}).`, refs: [{ kind: 'technician' as const, id: x.id }] })),
      ...e.data.excluded.map((x: any) => ({ text: `Excluded: ${x.name}: ${x.reasons.join('; ')}.`, refs: [{ kind: 'technician' as const, id: x.id }] })),
    ];
    if (e.data.job && e.data.eligible[0]) actions.push({ actionType: 'submit_assignment_proposal', target: { kind: 'workOrder', id: e.data.job }, params: { technicianId: e.data.eligible[0].id }, label: `Propose ${e.data.eligible[0].name} for ${e.data.job}` });
    return { ...base, intent: 'incident_staffing', agent: 'planning', status: 'answered', facts, citations: ['KB-PM-004@1#3'], actions,
      summary: e.data.noStaff ? `No eligible technician for ${f.id}. The incident stays unassigned and rule ESC-R8 escalates it.` : `${e.data.eligible.length} eligible technician(s) for ${f.id}${e.data.job ? ` / ${e.data.job}` : ' (no job yet)'}.`,
      limitations: ['A proposal needs supervisor approval; full scheduling is M06.'] };
  }
  if (/(downtime remain|why .*downtime|still down)/.test(l)) {
    const b = closureBlockers(db, f);
    return { ...base, intent: 'incident_downtime', agent: 'maintenance', status: 'answered', facts: b.map((x) => ({ text: x, refs: [ref(f.id)] })), citations: ['KB-INC-003@2#5'],
      summary: b.length ? `Downtime for ${f.assetId} stays open because ${b.length} condition(s) are unmet.` : `${f.id} has no open blockers; closure can be recorded.`, actions: [],
      limitations: ['Downtime ends only at confirmed release (M08), not when work notes are written.'] };
  }
  if (/(existing (active )?job|already a job|prepare a corrective|corrective job draft)/.test(l)) {
    const ex = equivalentJob(db, f);
    if (ex) return { ...base, intent: 'incident_job', agent: 'maintenance', status: 'answered', facts: [{ text: `${ex.id} (${ex.type}, ${ex.status}) already covers ${f.assetId}.`, refs: [{ kind: 'workOrder', id: ex.id }] }], citations: [],
      summary: `Yes: ${ex.id} is open. Link it instead of creating a duplicate.`, actions: ex.faultId === f.id ? [] : [{ actionType: 'link_existing_job', target: { kind: 'fault', id: f.id }, params: { workOrderId: ex.id }, label: `Link ${f.id} to ${ex.id}` }], limitations: [] };
    return { ...base, intent: 'incident_job', agent: 'maintenance', status: 'answered', facts: [{ text: `No open corrective job on ${f.assetId}. ${f.triagedAt ? '' : 'Triage is required before a draft.'}`, refs: [ref(f.id)] }], citations: ['KB-INC-003@2#1'],
      summary: `No existing job for ${f.id}.`, actions: f.triagedAt ? [{ actionType: 'create_corrective_job', target: { kind: 'fault', id: f.id }, label: `Draft corrective job for ${f.id}` }] : [], limitations: ['A draft creates no assignment or dispatch.'] };
  }

  // Investigation (repeat issue / break down again / next steps / evidence)
  const inv = investigationFor(db, user, incId);
  call('get_related_faults', { assetId: f.assetId }, 'equipment_intel');
  call('query_incident_knowledge', { assetId: f.assetId, query: f.symptom }, 'maintenance');
  if (inv.existingJob) actions.push({ actionType: 'link_existing_job', target: { kind: 'fault', id: f.id }, params: { workOrderId: inv.existingJob.id }, label: `Follow up on ${inv.existingJob.id}` });
  else if (f.triagedAt) actions.push({ actionType: 'create_corrective_job', target: { kind: 'fault', id: f.id }, label: `Draft ${inv.group && inv.group.incidents.length >= 3 ? 'investigation' : 'corrective'} job` });
  if (inv.group && inv.group.incidents.length >= 3) actions.push({ actionType: 'request_asset_review', target: { kind: 'asset', id: f.assetId }, params: { note: `Review repeat ${inv.group.category.toLowerCase()} incidents ${inv.group.incidents.map((x) => x.id).join(', ')}` }, label: 'Ask the maintenance manager to review' });
  return { ...base, intent: 'incident_investigation', agent: 'equipment_intel', status: inv.gaps.length ? 'limited' : 'answered',
    facts: [...inv.facts, ...inv.hits.map((h) => ({ text: `${h.doc.id} rev ${h.doc.revision} · “${h.chunk.heading}”: ${h.chunk.text}`, refs: [] }))],
    citations: inv.citations, actions,
    summary: `${f.id} on ${f.assetId} (${incidentState(db, f)}, ${incPriority(f)}): ${inv.group ? `${inv.group.incidents.length} similar ${inv.group.category.toLowerCase()} incident(s) in 60 days` : 'no repeat pattern'}. ${inv.proposal}`,
    recommendation: inv.proposal,
    limitations: [...inv.limitations, ...inv.gaps, ...(inv.excluded.length ? [`Superseded revisions not used: ${inv.excluded.join(', ')}.`] : [])] };
}
