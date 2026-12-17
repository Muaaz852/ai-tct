/**
 * M01 agents behind one orchestrator (M01 §9.3). Every agent works only through
 * MCP tools and retrieved approved passages; outputs separate verified record
 * facts from recommendations, cite record IDs and policy revisions, and state
 * limitations. Deterministic safety and authorization stay in the services.
 *
 * Provider: SIMULATED (deterministic templates over tool results). A live model
 * would receive the same tool results and citations server-side.
 */
import { askMobile } from './mobile-copilot';
import { askQuality } from './quality-copilot';
import { askInventory } from './inventory-copilot';
import { askCustomers } from './customer-copilot';
import { fmtDateTime, fmtDuration, isoDay, nowISO, nowMs } from '../domain/clock';
import { fmtPct, type Scope } from '../domain/metrics';
import { ROLES } from '../domain/rbac';
import type { ActionType, AgentId, Briefing, BriefingItem, BriefingPriority, DB, RecordRef, User } from '../domain/types';
import { nextId, store } from '../data/store';
import type { ExceptionItem } from '../services/exceptions';
import { ACTION_LABEL, type PreviewTarget } from '../services/operations';
import { activeProvider } from './llm';
import { invoke, type ScopeArgs } from './mcp';
import { askEquipment } from './equipment-copilot';
import { askIncidents } from './incident-copilot';
import { askPm } from './pm-copilot';
import { askWorkOrders } from './wo-copilot';
import { askPlanning } from './plan-copilot';

export const AGENTS: Record<AgentId, { name: string; role: string }> = {
  operations: { name: 'Operations Agent', role: 'Briefing, exception grouping, reasoning and action suggestions' },
  maintenance: { name: 'Maintenance Agent', role: 'Repeat-fault context and approved knowledge retrieval' },
  planning: { name: 'Planning Agent', role: 'Qualified technician availability and assignment proposals' },
  inventory: { name: 'Inventory Agent', role: 'Parts blockers, stock ledger context, shortage outlook and internal purchase drafts; never reserves, buys or approves compatibility' },
  quality: { name: 'Quality Agent', role: 'Pending evidence and review summaries; never releases equipment' },
  reporting: { name: 'Reporting Agent', role: 'Operational summary from filtered data' },
  security: { name: 'Security & Audit Agent', role: 'M18 permitted activity, denials, unusual patterns and failed actions with sources and uncertainty; drafts access reviews and policy changes; never grants access, reads secrets, activates policy, restores or resets' },
  integration: { name: 'Integration Assistant', role: 'M17 connection health, failure classification, stale-data and mapping-gap explanations from actual logs; drafts mapping candidates and follow-ups; never approves mappings, holds credentials or writes externally' },
  automation: { name: 'Automation Coordinator', role: 'M16 run and failure explanations, typed rule drafts and dry runs; the deterministic engine executes only approved rules, never self-approves or releases' },
  technician: { name: 'Technician Assistant', role: 'Planned for M07' },
  customer: { name: 'Customer Service Agent', role: 'M10 accounts, service commitments and customer-update drafts; M11 customer portal assistant (own requests, equipment, approved reports and guidance)' },
  equipment_intel: { name: 'Equipment Intelligence Agent', role: 'M15 advisory signals with evidence, data quality and investigation drafts; no forecasts without a validated model, never changes status or release' },
  fleet: { name: 'Fleet Agent', role: 'M12 rental demand, deterministic candidate ranking, conflict and extension explanations, replacement options and demand forecast; never books, releases or extends on its own' },
};

const N = ['No', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten'];
const num = (n: number) => (n <= 10 ? N[n] : String(n));
const plural = (n: number, one: string, many = `${one}s`) => `${num(n)} ${n === 1 ? one : many}`;
const lc = (s: string) => s.charAt(0).toLowerCase() + s.slice(1);

export function scopeArgs(s: Scope): ScopeArgs {
  return { siteIds: s.siteIds, customerId: s.customerId, typeId: s.typeId, period: s.period, customFrom: s.customFrom, customTo: s.customTo };
}
export function scopeLabel(db: DB, s: Scope) {
  const sites = s.siteIds.length === db.sites.length ? 'All sites' : s.siteIds.map((id) => db.sites.find((x) => x.id === id)?.name).join(', ');
  const cust = s.customerId ? db.customers.find((c) => c.id === s.customerId)?.name : 'all customers';
  const type = s.typeId ? db.equipmentTypes.find((t) => t.id === s.typeId)?.name : 'all equipment';
  return `${sites} · ${cust} · ${type}`;
}
export const scopeKey = (s: Scope) => `${s.siteIds.join('+')}|${s.customerId ?? '*'}|${s.typeId ?? '*'}`;

export function approverFor(ex: ExceptionItem): string {
  if (ex.category === 'Parts blocker') return 'Storekeeper for follow-up; purchases need separate authorization';
  if (ex.category === 'Review pending') return 'Authorized quality reviewer (release only in M08)';
  if (ex.category === 'Overdue PM' || ex.category === 'PM due today') return 'Planner or supervisor confirms the draft';
  if (ex.category === 'Commitment risk') return 'Operations manager';
  if (ex.category === 'Stale fleet data') return 'Integration owner (administrator)';
  return 'Site maintenance supervisor';
}

export interface SuggestedAction { actionType: ActionType; target: PreviewTarget; params?: Record<string, unknown>; label: string }
export function suggestedActions(ex: ExceptionItem): SuggestedAction[] {
  const t: PreviewTarget = { kind: 'exception', id: ex.key };
  const out: SuggestedAction[] = [];
  if (ex.draft && !ex.existingJobId) out.push({ actionType: 'create_work_order_draft', target: t, label: `Draft ${ex.draft.woType.toLowerCase()} work order` });
  if (ex.assignJobId) out.push({ actionType: 'submit_assignment_proposal', target: { kind: 'workOrder', id: ex.assignJobId }, label: `Propose technician for ${ex.assignJobId}` });
  out.push({ actionType: 'request_follow_up', target: t, label: ACTION_LABEL.request_follow_up });
  return out;
}

// ---------------- Daily briefing (§8) ----------------
export function generateBriefing(user: User, s: Scope, generatedBy: Briefing['generatedBy'] = 'User request'): Briefing | { error: string } {
  const a = scopeArgs(s);
  const snap = invoke(user, 'get_operations_snapshot', a as Record<string, unknown>, 'operations');
  if (!snap.ok) return { error: snap.error.message };
  const exq = invoke(user, 'list_operational_exceptions', { ...a, pageSize: 50 }, 'operations');
  const pm = invoke(user, 'get_pm_due_list', a as Record<string, unknown>, 'operations');
  const parts = invoke(user, 'get_inventory_blockers', a as Record<string, unknown>, 'inventory');
  const cap = invoke(user, 'get_technician_capacity', a as Record<string, unknown>, 'planning');
  const fleet = invoke(user, 'get_fleet_sync_status', {}, 'operations');
  const kb = invoke(user, 'search_knowledge', { query: 'readiness definition priority matrix escalation' }, 'maintenance');
  const calls = [snap, exq, pm, parts, cap, fleet, kb].map((r) => r.callId);
  const d = snap.data;
  const db = store.get();
  const items: ExceptionItem[] = exq.ok ? exq.data.items : [];
  const av = d.availability;

  if (!av.total) {
    const b = persistBriefing(user, s, generatedBy, {
      headline: 'Insufficient data: no active equipment matches this scope.', overview: [{ text: 'No active assets in scope, so readiness is N/A. Widen the site, customer or equipment filter.', refs: [] }],
      changes: [], constraints: [], priorities: [], freshness: [], limitations: ['No records to summarize.'], calls, snapshot: d,
    });
    return b;
  }

  const breakdownAssets = db.assets.filter((x) => d.availability && x.availability === 'Breakdown' && s.siteIds.includes(x.siteId) && x.lifecycle === 'Active' && (!s.customerId || x.customerId === s.customerId) && (!s.typeId || x.typeId === s.typeId));
  const repeat = items.find((e) => e.category === 'Repeat fault');
  const sentences: string[] = [];
  sentences.push(`${av.operational} of ${av.total} equipment units are operational (${fmtPct(av.pct, av.pct != null && av.pct % 1 ? 1 : 0)} readiness).`);
  if (av.counts.Breakdown) sentences.push(`${plural(av.counts.Breakdown, 'asset is', 'assets are')} recorded in Breakdown status.`.replace(/^(\w+) asset is/, '$1 asset is'));
  if (repeat) sentences.push(`${repeat.assetId} has ${num(repeat.refs.filter((r) => r.kind === 'fault').length).toLowerCase()} logged similar faults in the demo history; review the linked incidents and request supervisor investigation.`);
  if (d.partsBlocked.length) sentences.push(`${plural(d.partsBlocked.length, 'job is', 'jobs are')} on hold because required parts are unavailable.`);
  sentences.push(`${plural(d.pmDueToday.length, 'PM instance is', 'PM instances are')} due today and ${num(d.pmOverdue.length).toLowerCase()} ${d.pmOverdue.length === 1 ? 'is' : 'are'} overdue.`);

  const overview: BriefingItem[] = [
    { text: `Readiness ${av.operational}/${av.total} (${fmtPct(av.pct, 1)}): ${av.counts.Available} available, ${av.counts['In Use']} in use; ${av.unavailable} unavailable (${av.counts.Breakdown} breakdown, ${av.counts.Maintenance} maintenance, ${av.counts['Awaiting Authorized Release']} awaiting release).`, refs: breakdownAssets.map((x) => ({ kind: 'asset' as const, id: x.id })) },
    { text: `${d.openWorkOrders.total} open work orders (${d.openWorkOrders.counts.Draft} draft, ${d.openWorkOrders.counts.Triaged} triaged, ${d.unassigned.length} unassigned).`, refs: [] },
    { text: `${d.openBreakdowns.length} open breakdown incident${d.openBreakdowns.length === 1 ? '' : 's'}: ${d.openBreakdowns.join(', ') || 'none'}.`, refs: d.openBreakdowns.map((id: string) => ({ kind: 'fault' as const, id })) },
  ];
  const recent = db.audit.filter((x) => x.at >= new Date(nowMs() - 24 * 3600_000).toISOString() && ['Incident opened from fleet alert', 'Work order draft created', 'Assignment approved', 'Availability changed', 'Follow-up requested'].includes(x.action)).slice(-4);
  const changes: BriefingItem[] = recent.length
    ? recent.map((x) => ({ text: `${fmtDateTime(x.at)}: ${x.action}, ${x.detail}`, refs: refFromAudit(x.entity, x.entityId) }))
    : [{ text: 'No recorded changes in the last 24 hours besides the seeded state.', refs: [] }];
  const constraints: BriefingItem[] = [];
  if (pm.ok) constraints.push({ text: `PM: ${pm.data.dueToday.length} due today (${pm.data.dueToday.map((r: any) => r.asset.id).join(', ') || 'none'}), ${pm.data.overdue.length} overdue (${pm.data.overdue.map((r: any) => r.asset.id).join(', ') || 'none'}), ${pm.data.upcoming.length} upcoming in 14 days.`, refs: [...pm.data.overdue, ...pm.data.dueToday].map((r: any) => ({ kind: 'pmInstance' as const, id: r.inst.id })) });
  if (parts.ok && parts.data.length) constraints.push({ text: `Parts: ${parts.data.map((p: any) => `${p.workOrder.id} waiting on ${p.requests.map((r: any) => r.partId).join(', ')}`).join('; ')}. No purchase or stock change is made from M01.`, refs: parts.data.map((p: any) => ({ kind: 'workOrder' as const, id: p.workOrder.id })) });
  if (cap.ok) {
    const r = cap.data.roster;
    const over = cap.data.workload.filter((w: any) => w.flag === 'Over capacity');
    constraints.push({ text: `Staff: ${r.onShift} on shift (${r.occupied} occupied, ${r.available} available), ${r.offShift} off shift; ${r.bookedMinutes} of ${r.capacityMinutes} shift minutes booked.${over.length ? ` Over capacity: ${over.map((w: any) => w.name).join(', ')}.` : ''}`, refs: over.map((w: any) => ({ kind: 'technician' as const, id: w.id })) });
  }
  const priorities: BriefingPriority[] = items.slice(0, 5).map((ex) => ({
    exceptionKey: ex.key, title: ex.title, priority: ex.priority, whyItMatters: `${ex.impact} ${ex.rule}`,
    facts: [{ text: ex.detail, refs: ex.refs }], scope: [ex.siteId && db.sites.find((x) => x.id === ex.siteId)?.name, ex.customerId && db.customers.find((c) => c.id === ex.customerId)?.name].filter(Boolean).join(' · ') || 'Fleet',
    refs: ex.refs, citations: ex.policy, nextStep: ex.nextAction, approver: approverFor(ex),
    limitations: ex.category === 'Repeat fault' ? 'Pattern only; not a diagnosis.' : ex.category === 'Stale fleet data' ? 'Based on last valid sync.' : 'Based on recorded status at the as-of time.',
  }));
  const freshness: string[] = [];
  if (fleet.ok) freshness.push(`Fleet gateway (simulated): ${fleet.data.connection.health}, last sync ${fmtDateTime(fleet.data.connection.lastSyncAt)}.`);
  if (d.freshness.staleAssets.length) freshness.push(`Stale fleet data (>24 h): ${d.freshness.staleAssets.join(', ')}. Their meter-based values may be understated.`);
  const limitations = [
    'Facts are computed from synthetic demo records; recommendations are proposals that need human confirmation.',
    'Commitment targets are example values, not contractual terms.',
    'No technical diagnosis or repair guidance is given; only approved demo policies are cited.',
  ];
  return persistBriefing(user, s, generatedBy, { headline: sentences.join(' '), overview, changes, constraints, priorities, freshness, limitations, calls, snapshot: d });
}

function refFromAudit(entity: string, id: string): RecordRef[] {
  return ['asset', 'workOrder', 'fault', 'followUp', 'proposal'].includes(entity) ? [{ kind: entity as RecordRef['kind'], id }] : [];
}

function persistBriefing(user: User, s: Scope, generatedBy: Briefing['generatedBy'], p: { headline: string; overview: BriefingItem[]; changes: BriefingItem[]; constraints: BriefingItem[]; priorities: BriefingPriority[]; freshness: string[]; limitations: string[]; calls: string[]; snapshot: any }): Briefing {
  const db = store.get();
  const d = p.snapshot;
  return store.meta(user, generatedBy === 'User request' ? 'UI' : 'Automation', (x, audit) => {
    const b: Briefing = {
      id: nextId(x, 'BRF'), key: `briefing:${isoDay(nowMs())}:${scopeKey(s)}`, generatedAt: nowISO(), generatedBy, requestedBy: user.id, scopeLabel: scopeLabel(db, s), scopeKey: scopeKey(s),
      provider: activeProvider().label, headline: p.headline, dataVersion: db.dataVersion, asOf: nowISO(),
      snapshot: {
        operational: d.availability.operational, total: d.availability.total, available: d.availability.counts.Available, breakdown: d.availability.counts.Breakdown,
        openBreakdowns: d.openBreakdowns.length, pmDueToday: d.pmDueToday.length, pmOverdue: d.pmOverdue.length, partsBlocked: d.partsBlocked.length,
        awaitingReview: d.awaitingReview.length, commitmentsAtRisk: d.commitmentsAtRisk.length, downtimeHours: d.downtimeHours,
      },
      overview: p.overview, changes: p.changes, constraints: p.constraints, priorities: p.priorities, freshness: p.freshness, limitations: p.limitations, mcpCallIds: p.calls,
    };
    x.briefings.push(b);
    if (x.briefings.length > 30) x.briefings.splice(0, x.briefings.length - 30);
    if (generatedBy !== 'User request') x.automationRuns.push({ id: nextId(x, 'RUN'), ruleId: 'AR-01', at: nowISO(), idempotencyKey: b.key, outcome: 'Executed', detail: `Briefing ${b.id} for ${b.scopeLabel} (data v${b.dataVersion}).` });
    audit({ action: 'Briefing generated', entity: 'briefing', entityId: b.id, detail: `${b.scopeLabel}; data version ${b.dataVersion}; ${generatedBy}`, agent: 'operations', outcome: 'success' });
    return b;
  });
}

/** AR-01: one automatic briefing per demo day and scope (idempotent). */
export function ensureDailyBriefing(user: User, s: Scope): Briefing | undefined {
  const db = store.get();
  const key = `briefing:${isoDay(nowMs())}:${scopeKey(s)}`;
  const existing = [...db.briefings].reverse().find((b) => b.key === key);
  if (existing) return existing;
  const r = generateBriefing(user, s, 'Automation (daily 06:00 AST)');
  return 'error' in r ? undefined : r;
}
export const latestBriefing = (db: DB, s: Scope) => [...db.briefings].reverse().find((b) => b.scopeKey === scopeKey(s));

// ---------------- Copilot (§9.4) ----------------
export interface CopilotAnswer {
  id: string;
  question: string;
  intent: string;
  agent: AgentId;
  at: string;
  scopeLabel: string;
  status: 'answered' | 'limited' | 'denied' | 'unsupported';
  summary: string;
  facts: BriefingItem[];
  recommendation?: string;
  citations: string[];
  actions: SuggestedAction[];
  limitations: string[];
  mcpCallIds: string[];
}

export const SUPPORTED_QUESTIONS = [
  'Which sites have the lowest GSE readiness?',
  'Why is GPU-024 unavailable?',
  'What preventive maintenance is overdue today?',
  'Which technicians are qualified and available for WO-014?',
  'Which jobs are blocked by spare parts?',
  'Show pending quality reviews at Demo Site B.',
  'Generate an operational summary for the current filter scope.',
  'Prepare a follow-up or draft work order for the selected exception.',
  'What evidence supports the triage for F-101?',
  'Which incidents need escalation now?',
  'Draft an update for the customer on F-103.',
  'Show the next service requirement for GPU-018 and explain why it is overdue.',
  "Prepare next week's preventive maintenance plan.",
  'Create a corrective work order for the GPU-024 breakdown.',
  'What is holding WO-021, and what can I do?',
  'Check the evidence on WO-024 before review.',
  'Generate a service report for WO-026.',
];

export function askCopilot(user: User, question: string, s: Scope, ctx: { exceptionKey?: string } = {}): CopilotAnswer {
  const db = store.get();
  const q = question.trim();
  const l = q.toLowerCase();
  const calls: string[] = [];
  const call = (tool: string, args: Record<string, unknown>, agent: AgentId) => { const r = invoke(user, tool, args, agent); calls.push(r.callId); return r; };
  const base = { id: `Q-${Date.now().toString(36)}`, question: q, at: nowISO(), scopeLabel: scopeLabel(db, s), mcpCallIds: calls, citations: [] as string[], actions: [] as SuggestedAction[], limitations: [] as string[], facts: [] as BriefingItem[] };
  const a = scopeArgs(s);
  const assetId = q.toUpperCase().match(/\b(GPU|BTT|BLT|PST|PBT|ACU|DLY)-\d{3,4}\b/)?.[0];
  const woId = q.toUpperCase().match(/\bWO-\d{3,}\b/)?.[0];
  const siteMatch = l.match(/site\s*([abc])\b/);
  const siteId = siteMatch ? `S-${siteMatch[1].toUpperCase()}` : undefined;
  const customer = db.customers.find((c) => l.includes(c.name.toLowerCase()) || l.includes(c.name.split(' ')[0].toLowerCase()));
  const denied = (intent: string, agent: AgentId, msg: string): CopilotAnswer => ({ ...base, intent, agent, status: 'denied', summary: msg, limitations: ['Access is enforced by the tool layer, not by the assistant.'] });

  // Release requests: always refused (AC19)
  if (/\b(release|return to service|sign off|clear for use)\b/.test(l)) {
    const kb = call('search_knowledge', { query: 'release authority quality reviewer' }, 'quality');
    return { ...base, intent: 'release_request', agent: 'quality', status: 'denied',
      summary: 'I cannot release equipment, and the Command Center has no release action. Release is a protected human decision: an authorized, independent release reviewer records it in the M08 release gate after every gate is satisfied. Ask "why is <asset> still unavailable" to see the blocking gates.',
      citations: kb.ok ? kb.data.hits.slice(0, 1).map((h: any) => h.chunk.id) : ['KB-QA-003@1#1'], limitations: ['Dashboard acknowledgement is not a release.'] };
  }

  // M10 customer and service-commitment intents (internal users only)
  const cm = askCustomers(user, q, { base, call, woId, denied });
  if (cm) return cm;

  // M07 mobile intents (technician field work, customer request status)
  const mob = askMobile(user, q, { base, call, woId, denied });
  if (mob) return mob;

  // M08 quality intents (release explainer, preflight, criteria RAG, queue, review summary)
  const qa = askQuality(user, q, { base, call, woId, assetId, denied });
  if (qa) return qa;

  // M09 inventory intents (approved part, alternative refusal, outlook, purchase draft, stock, discrepancies)
  const inv = askInventory(user, q, { base, call, woId, assetId, denied });
  if (inv) return inv;

  // M06 planning intents (candidates, what-if plan, conflicts, capacity, policy)
  const planAns = askPlanning(user, q, { base, call, woId, denied });
  if (planAns) return planAns;

  // M05 work order intents (draft, blocker, evidence, report)
  const woAns = askWorkOrders(user, q, { base, call, assetId, woId, denied });
  if (woAns) return woAns;

  // M04 preventive maintenance intents
  const pmAns = askPm(user, q, { base, call, assetId, siteId, denied });
  if (pmAns) return pmAns;

  // M03 incident intents (triage, investigation, recovery, communication, escalation)
  const inc = askIncidents(user, q, { base, call, assetId, siteId, denied });
  if (inc) return inc;

  // M02 equipment intents (documents, history, intelligence, data quality)
  const eq = askEquipment(user, q, { base, call, assetId, denied });
  if (eq) return eq;

  // OEM / repair steps: honest limitation (AC10)
  if (/(repair step|how (do|to) (i )?(fix|repair|replace)|procedure|torque|wiring|oem|manual|troubleshoot)/.test(l)) {
    const kb = call('search_knowledge', { query: q, typeId: assetId ? db.assets.find((x) => x.id === assetId)?.typeId : undefined }, 'maintenance');
    const tech = kb.ok ? kb.data.hits.filter((h: any) => h.doc.category === 'Technical reference') : [];
    const facts: BriefingItem[] = [];
    if (assetId) {
      const sum = call('get_asset_summary', { assetId }, 'maintenance');
      if (sum.ok) facts.push({ text: `Recorded history for ${assetId}: ${sum.data.serviceRecords.map((r: any) => `${r.id} (${r.summary})`).join('; ') || 'no service records'}.`, refs: sum.data.serviceRecords.map((r: any) => ({ kind: 'serviceRecord' as const, id: r.id })) });
    }
    return { ...base, intent: 'technical_procedure', agent: 'maintenance', status: 'limited', facts,
      summary: 'The approved demo library has no verified OEM repair procedure for this question, so I will not provide repair steps.',
      recommendation: 'Use the manufacturer’s authorized documentation through your maintenance organization. Once verified documents are loaded (M14 knowledge ingestion), I can cite them.',
      citations: [], limitations: ['No repair guidance is generated without an approved source.', ...(tech.length ? [`Applicable reference records only point to the authorized manual (${[...new Set(tech.map((h: any) => `${h.doc.id} rev ${h.doc.revision}`))].join(', ')}); they contain no procedure.`] : []), kb.ok ? `${kb.data.hits.length} policy passage(s) matched, none of them technical procedures.` : ''].filter(Boolean) };
  }

  // Explicit customer questions: tool-level scope enforcement (AC16)
  if (customer && /(customer|show|status|equipment|jobs|readiness|about)/.test(l)) {
    const r = call('get_operations_snapshot', { ...a, customerId: customer.id }, 'reporting');
    if (!r.ok) return denied('customer_scope', 'reporting', `Access denied: ${r.error.message}`);
    const av = r.data.availability;
    return { ...base, intent: 'customer_summary', agent: 'reporting', status: 'answered', summary: `${customer.name}: ${av.operational} of ${av.total} assets operational (${fmtPct(av.pct, 1)}) in your scope.`,
      facts: [{ text: `Open jobs ${r.data.openWorkOrders.total}; commitments at risk ${r.data.commitmentsAtRisk.join(', ') || 'none'}.`, refs: r.data.commitmentsAtRisk.map((id: string) => ({ kind: 'workOrder' as const, id })) }],
      citations: ['KB-COM-006@1#1'], limitations: ['Commitment targets are demo examples.'] };
  }

  // Why is <asset> unavailable / status
  if (assetId && !/(technician|qualified|assign)/.test(l)) {
    const r = call('get_asset_summary', { assetId }, 'maintenance');
    if (!r.ok) return denied('asset_status', 'maintenance', `I can't show ${assetId}: ${r.error.message}`);
    const x = r.data;
    const kb = call('search_knowledge', { query: 'repeat incidents similar 60 days breakdown priority', typeId: x.asset.typeId }, 'maintenance');
    const ex = call('list_operational_exceptions', { siteIds: [x.asset.siteId], pageSize: 50 }, 'operations');
    const mine: ExceptionItem[] = ex.ok ? ex.data.items.filter((e: ExceptionItem) => e.assetId === assetId) : [];
    const facts: BriefingItem[] = [{ text: `${assetId} is ${x.asset.availability} since ${fmtDateTime(x.asset.availabilitySince)} at ${x.site}${x.customer ? ` (${x.customer})` : ''}.`, refs: [{ kind: 'asset', id: assetId }] }];
    for (const f of x.openIncidents) facts.push({ text: `Open incident ${f.id}: ${f.symptom}, ${f.severity}, from ${f.source.toLowerCase()} at ${fmtDateTime(f.reportedAt)}${f.workOrderId ? `, linked to ${f.workOrderId}` : ', no work order yet'}.`, refs: [{ kind: 'fault', id: f.id }, ...(f.workOrderId ? [{ kind: 'workOrder' as const, id: f.workOrderId }] : [])] });
    const hist = x.incidents60d.filter((f: any) => !x.openIncidents.some((o: any) => o.id === f.id));
    if (hist.length) facts.push({ text: `${x.incidents60d.length} similar incidents in 60 days including the current one. History: ${hist.map((f: any) => `${f.id} (${fmtDateTime(f.reportedAt)}${f.workOrderId ? `, ${f.workOrderId}` : ''})`).join(', ')}.`, refs: hist.map((f: any) => ({ kind: 'fault' as const, id: f.id })) });
    if (x.serviceRecords.length || x.closedJobs.length) facts.push({ text: `Prior repairs: ${[...x.closedJobs.map((w: any) => `${w.id} ${lc(w.description ?? w.title)}`), ...x.serviceRecords.map((r: any) => `${r.id} ${lc(r.summary)}`)].join('; ')}`, refs: [...x.closedJobs.map((w: any) => ({ kind: 'workOrder' as const, id: w.id })), ...x.serviceRecords.map((r: any) => ({ kind: 'serviceRecord' as const, id: r.id }))] });
    if (x.openDowntime.length) facts.push({ text: `Downtime interval open since ${fmtDateTime(x.openDowntime[0].start)} (${fmtDuration((nowMs() - Date.parse(x.openDowntime[0].start)) / 3600_000)}).`, refs: [] });
    const top = mine[0];
    const unavailable = !['Available', 'In Use'].includes(x.asset.availability);
    return { ...base, intent: 'asset_status', agent: 'maintenance', status: 'answered',
      summary: unavailable ? `${assetId} is unavailable because it is recorded in ${x.asset.availability}${x.openIncidents[0] ? ` with open incident ${x.openIncidents[0].id}` : ''}.${x.incidents60d.length >= 3 ? ` It matches the repeat-fault rule (${x.incidents60d.length} similar incidents in 60 days).` : ''}` : `${assetId} is ${x.asset.availability}.`,
      facts, recommendation: top ? `${top.nextAction}. ${top.rule}` : undefined,
      citations: [...new Set([...(top?.policy ?? []), ...(kb.ok ? kb.data.hits.slice(0, 1).map((h: any) => h.chunk.id) : [])])],
      actions: top ? suggestedActions(top) : [], limitations: ['Pattern detection is a review trigger, not a diagnosis.', ...(x.stale ? ['Fleet data for this asset is older than 24 h.'] : [])] };
  }

  // Qualified technicians for a job
  if (woId && /(technician|qualified|available|assign|who can)/.test(l)) {
    const r = call('get_technician_capacity', { jobId: woId }, 'planning');
    if (!r.ok) return denied('technician_candidates', 'planning', `I can't check ${woId}: ${r.error.message}`);
    const el = r.data.candidates.filter((c: any) => c.eligible);
    const ex = r.data.candidates.filter((c: any) => !c.eligible && c.siteId === r.data.job.siteId);
    const facts: BriefingItem[] = [
      { text: `${woId} needs ${r.data.job.estimatedHours} h on ${r.data.job.assetId} at ${db.sites.find((x) => x.id === r.data.job.siteId)?.name}.`, refs: [{ kind: 'workOrder', id: woId }] },
      ...el.map((c: any) => ({ text: `Eligible: ${c.name} (${c.grade}), booked ${c.bookedMinutes} of ${c.capacityMinutes} min${c.warnings.length ? `. Warning: ${c.warnings.join('; ')}` : ''}.`, refs: [{ kind: 'technician' as const, id: c.id }] })),
      ...ex.map((c: any) => ({ text: `Excluded: ${c.name}: ${c.reasons.join('; ')}.`, refs: [{ kind: 'technician' as const, id: c.id }] })),
    ];
    const best = el.find((c: any) => !c.warnings.length) ?? el[0];
    return { ...base, intent: 'technician_candidates', agent: 'planning', status: 'answered',
      summary: el.length ? `${plural(el.length, 'technician is', 'technicians are')} qualified, on shift and at the job site for ${woId}.` : `No qualified, on-shift technician is available at the job site for ${woId}.`,
      facts, recommendation: best ? `Propose ${best.name}. The proposal needs approval from a supervisor or maintenance manager before the job is assigned.` : 'Escalate to the planner for a cross-site or next-shift option (M06).',
      citations: ['KB-PM-004@1#3'], actions: best ? [{ actionType: 'submit_assignment_proposal', target: { kind: 'workOrder', id: woId }, params: { technicianId: best.id }, label: `Propose ${best.name} for ${woId}` }] : [],
      limitations: ['No performance scores are used; eligibility is site, skill, shift and certification only.'] };
  }

  // Lowest readiness sites
  if (/(lowest|worst|least).*(readiness|ready|availability)|readiness by site|which sites?/.test(l)) {
    const r = call('get_operations_snapshot', { ...a }, 'reporting');
    if (!r.ok) return denied('site_readiness', 'reporting', r.error.message);
    const rows = [...r.data.sites].sort((x: any, y: any) => (x.pct ?? 999) - (y.pct ?? 999));
    return { ...base, intent: 'site_readiness', agent: 'reporting', status: 'answered',
      summary: `${db.sites.find((x) => x.id === rows[0].siteId)?.name} has the lowest readiness at ${fmtPct(rows[0].pct, 1)} (${rows[0].operational}/${rows[0].total}).`,
      facts: rows.map((x: any) => ({ text: `${db.sites.find((y) => y.id === x.siteId)?.name}: ${x.operational}/${x.total} ready (${fmtPct(x.pct, 1)}), ${x.unavailable} unavailable, ${x.openIncidents} open incidents, ${x.openJobs} open jobs.`, refs: [] })),
      citations: ['KB-MET-005@1#1'], limitations: ['Readiness is an operational availability measure, not a flight safety measure.'] };
  }

  // PM overdue / due
  if (/(preventive|\bpm\b|overdue|due today|service due)/.test(l)) {
    const r = call('get_pm_due_list', { ...a }, 'planning');
    if (!r.ok) return denied('pm_due', 'planning', r.error.message);
    const row = (x: any) => `${x.asset.id} ${x.policyName.replace(' (demo policy)', '')} (${x.inst.id}${x.openWorkOrderId ? `, ${x.openWorkOrderId}` : ', no job'})`;
    return { ...base, intent: 'pm_due', agent: 'planning', status: 'answered',
      summary: `${plural(r.data.overdue.length, 'PM instance is', 'PM instances are')} overdue and ${num(r.data.dueToday.length).toLowerCase()} ${r.data.dueToday.length === 1 ? 'is' : 'are'} due today.`,
      facts: [
        { text: `Overdue: ${r.data.overdue.map(row).join('; ') || 'none'}.`, refs: r.data.overdue.map((x: any) => ({ kind: 'pmInstance' as const, id: x.inst.id })) },
        { text: `Due today: ${r.data.dueToday.map(row).join('; ') || 'none'}.`, refs: r.data.dueToday.map((x: any) => ({ kind: 'pmInstance' as const, id: x.inst.id })) },
      ],
      recommendation: r.data.overdue.some((x: any) => !x.openWorkOrderId) ? 'Draft one preventive work order per overdue instance that has no job (one draft per instance; intervals unchanged).' : 'All overdue instances have jobs; schedule them.',
      citations: ['KB-PM-004@1#1', 'KB-PM-004@1#2'], limitations: ['Overdue uses the calendar-day rule in KB-PM-004.'] };
  }

  // Parts blockers
  if (/(parts?|spare|stock|blocked)/.test(l)) {
    const r = call('get_inventory_blockers', { ...a }, 'inventory');
    if (!r.ok) return denied('parts_blockers', 'inventory', r.error.message);
    return { ...base, intent: 'parts_blockers', agent: 'inventory', status: 'answered',
      summary: `${plural(r.data.length, 'job is', 'jobs are')} on hold for Parts Unavailable.`,
      facts: r.data.map((p: any) => ({ text: `${p.workOrder.id} (${p.workOrder.assetId}) on hold since ${fmtDateTime(p.holdSince)}: ${p.requests.map((q2: any) => `${q2.partId} ${q2.part?.name} ${q2.status}; stock ${q2.stock.map((st: any) => `${st.siteId.replace('S-', 'Site ')} ${st.onHand - st.reserved} free`).join(', ')}`).join('; ')}.`, refs: [{ kind: 'workOrder' as const, id: p.workOrder.id }, ...p.requests.map((q2: any) => ({ kind: 'partRequest' as const, id: q2.id }))] })),
      recommendation: 'Request a stores follow-up to evaluate inter-site transfer of free stock. Purchases need separate authorization.',
      citations: ['KB-ESC-002@1#3'], limitations: ['Read-only: no reservation, transfer or purchase is made from M01.'] };
  }

  // Pending reviews
  if (/review/.test(l)) {
    const r = call('get_pending_reviews', { ...a, ...(siteId ? { siteIds: [siteId] } : {}) }, 'quality');
    if (!r.ok) return denied('pending_reviews', 'quality', `Access denied: ${r.error.message}`);
    return { ...base, intent: 'pending_reviews', agent: 'quality', status: 'answered',
      summary: `${plural(r.data.reviews.length, 'job is', 'jobs are')} awaiting quality review${siteId ? ` at ${db.sites.find((x) => x.id === siteId)?.name}` : ''}; ${num(r.data.awaitingRelease.length).toLowerCase()} asset${r.data.awaitingRelease.length === 1 ? '' : 's'} awaiting authorized release.`,
      facts: r.data.reviews.map((x: any) => ({ text: `${x.workOrder.id} on ${x.workOrder.assetId}: ${x.review?.missingItems.length ? `evidence gap (${x.review.missingItems.join(', ')})` : 'evidence complete per demo checklist'}.`, refs: [{ kind: 'workOrder' as const, id: x.workOrder.id }, ...(x.review ? [{ kind: 'review' as const, id: x.review.id }] : [])] })),
      recommendation: 'Request reviewer follow-up. The asset stays unavailable until an authorized reviewer releases it in M08.',
      citations: ['KB-QA-003@1#1', 'KB-QA-003@1#2'], limitations: ['M01 cannot complete technical checks or release equipment.'] };
  }

  // Prepare follow-up / draft for selected exception
  if (/(prepare|draft|follow.?up)/.test(l)) {
    const r = call('list_operational_exceptions', { ...a, pageSize: 100 }, 'operations');
    if (!r.ok) return denied('prepare_action', 'operations', r.error.message);
    const ex: ExceptionItem | undefined = r.data.items.find((e: ExceptionItem) => e.key === ctx.exceptionKey) ?? r.data.items[0];
    if (!ex) return { ...base, intent: 'prepare_action', agent: 'operations', status: 'answered', summary: 'The queue is clear for this scope; nothing to prepare.' };
    return { ...base, intent: 'prepare_action', agent: 'automation', status: 'answered',
      summary: `Prepared actions for "${ex.title}"${ctx.exceptionKey ? '' : ' (top of the queue; open an exception to target another)'}. Nothing runs until you review the preview and confirm.`,
      facts: [{ text: ex.detail, refs: ex.refs }], recommendation: `${ex.nextAction}. Approver: ${approverFor(ex)}.`, citations: ex.policy, actions: suggestedActions(ex),
      limitations: ex.existingJobId ? [`${ex.existingJobId} already covers this issue, so a duplicate draft is not offered.`] : [] };
  }

  // Why is this high priority (selected exception)
  if (/(why|priority|critical|important)/.test(l) && ctx.exceptionKey) {
    const r = call('list_operational_exceptions', { ...a, pageSize: 100 }, 'operations');
    const ex: ExceptionItem | undefined = r.ok ? r.data.items.find((e: ExceptionItem) => e.key === ctx.exceptionKey) : undefined;
    if (ex) return { ...base, intent: 'explain_priority', agent: 'operations', status: 'answered', summary: `${ex.priority}: ${ex.rule}`, facts: [{ text: ex.detail, refs: ex.refs }], recommendation: ex.nextAction, citations: ex.policy, actions: suggestedActions(ex), limitations: ['Priority is an operational category, not a safety diagnosis.'] };
  }

  // Summary
  if (/(summary|summari|brief|overview|status)/.test(l)) {
    const b = generateBriefing(user, s);
    if ('error' in b) return denied('summary', 'reporting', b.error);
    calls.push(...b.mcpCallIds);
    return { ...base, intent: 'summary', agent: 'reporting', status: 'answered', summary: b.headline, facts: [...b.overview, ...b.constraints], citations: ['KB-MET-005@1#1'], limitations: b.limitations.slice(0, 2), recommendation: b.priorities[0] ? `Start with: ${b.priorities[0].title}. ${b.priorities[0].nextStep}.` : undefined };
  }

  return { ...base, intent: 'unsupported', agent: 'operations', status: 'unsupported',
    summary: 'That question is outside the supported demo intents, so I will not guess. The simulated assistant answers only from tool results and approved policies.',
    recommendation: `Try: ${SUPPORTED_QUESTIONS.slice(0, 4).join(' · ')}`, limitations: ['A live model connection is not configured in this prototype.'] };
}

export const roleLabel = (u: User) => ROLES[u.role].label;
