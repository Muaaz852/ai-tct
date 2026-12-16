/**
 * M03 agents (simulated, deterministic templates over shared records):
 * Intake, Triage, Maintenance Investigation, Recovery Planning, Communication
 * and Repeat Fault. Outputs are suggestions and drafts only; every state change
 * goes through a preview in services/incidents.ts. No agent gives repair
 * instructions, safety decisions, failure probabilities or root causes.
 */
import { fmtDateTime, HOUR, ms, nowMs } from '../domain/clock';
import { modelOf, telemetryStatus } from '../domain/equipment';
import {
  incCategory, incidentCommitment, incidentState, incPriority, linkedJobs, openLinkedJobs, repeatGroups,
} from '../domain/incidents';
import { candidatesFor } from '../domain/metrics';
import type { DB, Fault, IncidentCategory, IncidentImpact, IncidentPriority, RecordRef, User, WorkOrder } from '../domain/types';
import { categorize } from '../data/seed-incidents';
import { retrieve } from './rag';

// ---------------- Intake Agent ----------------
export interface IntakeSuggestion {
  title: string; category: IncidentCategory; assetCode?: string; location?: string; observedTime?: string; impact: IncidentImpact; urgencyHint: string;
  missing: string[]; hazardNote?: string; evidence: { field: string; quote: string }[]; limitations: string[];
}
const ASSET_RE = /\b(GPU|BTT|BLT|PST|PBT|ACU|DLY)[\s-]?(\d{3,4})\b/i;
const WORD_NUM: Record<string, string> = { zero: '0', one: '1', two: '2', three: '3', four: '4', five: '5', six: '6', seven: '7', eight: '8', nine: '9' };
const spokenCode = (t: string) => {
  const m = t.match(/\b(gpu|tug|tractor|belt loader|pushback|steps|acu)\s+((?:zero|one|two|three|four|five|six|seven|eight|nine)(?:\s+(?:zero|one|two|three|four|five|six|seven|eight|nine)){2})\b/i);
  if (!m) return undefined;
  const prefix = { gpu: 'GPU', tug: 'BTT', tractor: 'BTT', 'belt loader': 'BLT', pushback: 'PBT', steps: 'PST', acu: 'ACU' }[m[1].toLowerCase()];
  return { code: `${prefix}-0${m[2].split(/\s+/).map((w) => WORD_NUM[w.toLowerCase()]).join('').slice(-2)}`, quote: m[0] };
};

export function extractIntake(text: string, assetText?: string): IntakeSuggestion {
  const evidence: IntakeSuggestion['evidence'] = [];
  const typed = assetText?.match(ASSET_RE);
  const inText = text.match(ASSET_RE);
  const spoken = spokenCode(text);
  let assetCode: string | undefined;
  if (typed) { assetCode = `${typed[1].toUpperCase()}-${typed[2]}`; evidence.push({ field: 'Asset', quote: assetText! }); }
  else if (inText) { assetCode = `${inText[1].toUpperCase()}-${inText[2]}`; evidence.push({ field: 'Asset', quote: inText[0] }); }
  else if (spoken) {
    // "zero two four" → 024; a spoken code is a suggestion that the user must confirm
    const n = spoken.code.replace(/-0(\d\d)$/, (_, d) => `-0${d}`);
    assetCode = n; evidence.push({ field: 'Asset (spoken, confirm)', quote: spoken.quote });
  }
  const loc = text.match(/\b(workshop [a-c]\d|apron [a-c][- ]?(north|south|east)?|stand \d+|gse park [a-c]|cargo apron [a-c])\b/i)?.[0];
  if (loc) evidence.push({ field: 'Location', quote: loc });
  const time = text.match(/\b(around|at|about)\s+(\d{1,2}[:.]\d{2}|\d{1,2}\s?(am|pm)|seven forty|eight|seven)\b/i)?.[0];
  if (time) evidence.push({ field: 'Observed time', quote: time });
  const category = categorize(text);
  const unavailable = /(will not|won't|cannot|can't|not move|stopped|tagged|parked|out of service|unusable|dropped)/i.test(text);
  const reduced = /(slow|reduced|intermittent|still usable|usable but)/i.test(text);
  const impact: IncidentImpact = unavailable ? 'Unavailable' : reduced ? 'Reduced availability' : 'Uncertain';
  if (unavailable || reduced) evidence.push({ field: 'Impact', quote: text.match(/(will not[^.,]*|won't[^.,]*|stopped[^.,]*|tagged[^.,]*|parked[^.,]*|dropped[^.,]*|slow[^.,]*|still usable[^.,]*)/i)?.[0] ?? '' });
  const missing: string[] = [];
  if (!assetCode) missing.push('Equipment ID');
  if (!loc) missing.push('Location');
  if (!time) missing.push('Observed time');
  if (impact === 'Uncertain') missing.push('Operational impact');
  const hazard = /(smoke|burning|fire|fuel leak|spark|injur)/i.test(text) && !/no smoke/i.test(text);
  const firstSentence = text.split(/[.!?]/)[0].replace(/\s+/g, ' ').trim();
  return {
    title: `${assetCode ? `${assetCode}: ` : ''}${firstSentence.length > 80 ? `${firstSentence.slice(0, 77)}…` : firstSentence}`,
    category, assetCode, location: loc, observedTime: time, impact,
    urgencyHint: impact === 'Unavailable' ? 'Reported unavailable: supervisor validates impact before any status change.' : impact === 'Reduced availability' ? 'Reported as still usable with reduced performance.' : 'Impact not stated.',
    missing, evidence,
    hazardNote: hazard ? 'The report mentions a possible hazard. Stop-use and safety decisions belong to qualified personnel under approved procedures; the assistant gives no instructions.' : undefined,
    limitations: ['Suggestions are extracted from the wording only and must be confirmed. Original text is kept unchanged.', 'No diagnosis or repair advice is given.'],
  };
}

// ---------------- Triage Agent ----------------
export interface TriageProposal { priority: IncidentPriority; category: IncidentCategory; impact: IncidentImpact; reasons: { text: string; refs: RecordRef[] }[]; policy: string[]; dataQuality: string[]; limitations: string[] }
export function triageProposal(db: DB, user: User, f: Fault): TriageProposal {
  const a = db.assets.find((x) => x.id === f.assetId)!;
  const impact: IncidentImpact = f.impact ?? (['Breakdown'].includes(a.availability) ? 'Unavailable' : 'Uncertain');
  const reasons: TriageProposal['reasons'] = [];
  const policy: string[] = [];
  const commit = incidentCommitment(db, f);
  const rep = repeatGroups(db, user).find((g) => g.asset.id === a.id && g.category === incCategory(f) && g.incidents.length >= 3);
  let priority: IncidentPriority;
  if (impact === 'Unavailable' && ((commit && commit.hoursLeft <= 8) || f.severity === 'Critical')) {
    priority = 'Critical';
    if (commit && commit.hoursLeft <= 8) reasons.push({ text: `Unavailable and ${commit.customerName} demo commitment due ${fmtDateTime(commit.dueAt)} (${commit.source}).`, refs: [{ kind: 'customer', id: commit.customerId }] });
    if (f.severity === 'Critical') reasons.push({ text: `Source reported critical severity${f.code ? ` (${f.code})` : ''}; impact must be validated.`, refs: f.sourceEventId ? [{ kind: 'telemetry', id: f.sourceEventId }] : [] });
    policy.push('KB-INC-003@2#2');
  } else if (impact === 'Unavailable' || rep || (impact === 'Reduced availability' && a.customerId)) {
    priority = 'High';
    if (impact === 'Unavailable') reasons.push({ text: `${a.id} reported unavailable (${a.availability} now).`, refs: [{ kind: 'asset', id: a.id }] });
    if (impact === 'Reduced availability' && a.customerId) reasons.push({ text: `Reduced availability on equipment assigned to ${db.customers.find((c) => c.id === a.customerId)?.name}.`, refs: [{ kind: 'asset', id: a.id }] });
    policy.push('KB-INC-003@2#3');
  } else if (impact === 'Reduced availability' || impact === 'Uncertain') {
    priority = 'Medium'; reasons.push({ text: `Impact ${impact.toLowerCase()} on ${a.customerId ? 'customer' : 'pool'} equipment.`, refs: [{ kind: 'asset', id: a.id }] }); policy.push('KB-INC-003@2#4');
  } else { priority = 'Low'; reasons.push({ text: 'No operational impact reported.', refs: [] }); policy.push('KB-INC-003@2#4'); }
  if (rep) { reasons.push({ text: `Repeat pattern: ${rep.incidents.length} ${rep.category.toLowerCase()} incidents in 60 days (${rep.incidents.map((x) => x.id).join(', ')}).`, refs: rep.incidents.map((x) => ({ kind: 'fault' as const, id: x.id })) }); policy.push('KB-MNT-010@1#1'); }
  const dataQuality: string[] = [];
  const tel = telemetryStatus(db, a);
  if (tel === 'Stale') dataQuality.push(`Fleet data for ${a.id} is stale; location and meter are not confirmed.`);
  if (tel === 'Unmapped') dataQuality.push(`${a.id} has no confirmed fleet mapping; only manual reports are available.`);
  if (!f.reportIds?.length) dataQuality.push('No original report linked.');
  return { priority, category: incCategory(f), impact, reasons, policy: [...new Set(policy)], dataQuality,
    limitations: ['Operational category only: not a technical diagnosis, safety assessment or cause.', 'A supervisor confirms, corrects or rejects; the previous priority and reason are kept.'] };
}

// ---------------- Maintenance Investigation Agent ----------------
export function investigate(db: DB, user: User, f: Fault) {
  const a = db.assets.find((x) => x.id === f.assetId)!;
  const m = modelOf(db, a);
  const group = repeatGroups(db, user).find((g) => g.asset.id === a.id && g.category === incCategory(f));
  const prior = db.faults.filter((x) => x.assetId === a.id && x.id !== f.id && ms(x.reportedAt) < ms(f.reportedAt)).sort((x, y) => ms(y.reportedAt) - ms(x.reportedAt));
  const priorJobs = db.workOrders.filter((w) => w.assetId === a.id && w.status === 'Closed' && w.type !== 'Preventive');
  const rag = retrieve(db, `${f.symptom} incident priority repeat review ${incCategory(f)}`, { role: user.role, equipmentType: a.typeId, modelId: m?.id, assetId: a.id, k: 4 });
  const tech = retrieve(db, f.symptom, { role: user.role, equipmentType: a.typeId, modelId: m?.id, assetId: a.id, technicalOnly: true, k: 2 });
  const facts: { text: string; refs: RecordRef[] }[] = [];
  if (group) facts.push({ text: `${group.incidents.length} ${group.category.toLowerCase()} incident(s) on ${a.id} in 60 days: ${group.incidents.map((x) => `${x.id} (${fmtDateTime(x.reportedAt)})`).join(', ')}.`, refs: group.incidents.map((x) => ({ kind: 'fault' as const, id: x.id })) });
  if (priorJobs.length) facts.push({ text: `Documented outcomes: ${priorJobs.map((w) => `${w.id} "${w.title}"${w.description ? `: ${w.description}` : ''}`).join('; ')}.`, refs: priorJobs.map((w) => ({ kind: 'workOrder' as const, id: w.id })) });
  const recs = db.serviceRecords.filter((r) => r.assetId === a.id && r.kind === 'Repair');
  if (recs.length) facts.push({ text: `Service records: ${recs.map((r) => `${r.id} ${r.summary}`).join('; ')}.`, refs: recs.map((r) => ({ kind: 'serviceRecord' as const, id: r.id })) });
  const tel = telemetryStatus(db, a);
  const gaps: string[] = [];
  if (tel !== 'Connected' && tel !== 'Not applicable') gaps.push(`Fleet data ${tel.toLowerCase()} for ${a.id}.`);
  if (!tech.hits.length) gaps.push(`No approved technical document for ${m?.model ?? a.model} in your scope; no repair guidance can be given.`);
  const existing = openLinkedJobs(db, f)[0] ?? db.workOrders.find((w) => w.assetId === a.id && !['Closed', 'Cancelled'].includes(w.status) && w.type !== 'Preventive');
  return {
    facts, prior, priorJobs, group, gaps,
    citations: [...rag.hits, ...tech.hits].map((h) => h.chunk.id).filter((v, i, arr) => arr.indexOf(v) === i),
    hits: [...rag.hits, ...tech.hits], excluded: [...rag.excludedObsolete, ...tech.excludedObsolete].map((h) => `${h.doc.id} rev ${h.doc.revision}`).filter((v, i, arr) => arr.indexOf(v) === i),
    existingJob: existing,
    proposal: existing ? `Follow up on existing ${existing.id} (${existing.status}) instead of creating a duplicate.` : group && group.incidents.length >= 3 ? 'Draft a repeat-fault investigation job and ask the maintenance manager to review the history.' : 'Draft a corrective job after triage.',
    limitations: ['Historical correlation only, not a confirmed root cause.', 'Technical personnel use the current approved documentation for any repair decision.'],
  };
}

// ---------------- Recovery Planning Agent ----------------
export function recoveryPlan(db: DB, f: Fault) {
  const a = db.assets.find((x) => x.id === f.assetId)!;
  const job: WorkOrder | undefined = openLinkedJobs(db, f)[0];
  const probe: WorkOrder = job ?? { id: '(proposed)', title: '', type: 'Corrective', assetId: a.id, siteId: a.siteId, priority: 'P2', status: 'Draft', createdAt: f.reportedAt, createdBy: 'SYSTEM', dueAt: f.reportedAt, estimatedHours: 3, loggedHours: 0, description: '', version: 0, origin: 'Manual', history: [] };
  const cands = candidatesFor(db, probe);
  const eligible = cands.filter((c) => c.eligible);
  const excluded = cands.filter((c) => !c.eligible && c.tech.siteId === a.siteId);
  const parts = job ? db.partRequests.filter((p) => p.workOrderId === job.id).map((p) => {
    const part = db.parts.find((x) => x.id === p.partId)!;
    const here = db.stock.find((s) => s.partId === p.partId && s.siteId === p.siteId);
    const elsewhere = db.stock.filter((s) => s.partId === p.partId && s.siteId !== p.siteId && s.onHand - s.reserved > 0);
    return { req: p, part, available: here ? here.onHand - here.reserved : 0, elsewhere: elsewhere.map((s) => ({ siteId: s.siteId, free: s.onHand - s.reserved })) };
  }) : [];
  const alternatives = db.assets.filter((x) => x.id !== a.id && x.lifecycle === 'Active' && x.typeId === a.typeId && x.siteId === a.siteId && x.availability === 'Available'
    && !db.faults.some((y) => y.assetId === x.id && (y.status === 'Open' || y.status === 'Linked to work order')) && (!x.customerId || x.customerId === a.customerId || !a.customerId));
  return {
    job, eligible, excluded, parts, alternatives,
    noStaff: eligible.length === 0,
    alternativeNote: alternatives.length ? `Same category and site, Available, no open incident. Compatibility for ${a.customerId ? 'the customer operation' : 'the task'} is not confirmed; allocation needs M12 and a supervisor.` : `No available ${a.typeId} at ${db.sites.find((s) => s.id === a.siteId)?.name} without an open incident.`,
    limitations: ['Recommendations only: no dispatch, substitution, stock issue or purchase happens here.'],
  };
}

// ---------------- Communication Agent ----------------
export function customerFacts(db: DB, f: Fault) {
  const st = incidentState(db, f);
  const jobs = linkedJobs(db, f);
  const facts = [
    `Case reference ${f.id}`,
    `Received ${fmtDateTime(f.reportedAt)}`,
    `Equipment ${f.assetId}`,
    `Status: ${({ Reported: 'received and under review', 'Awaiting Information': 'waiting for more information from the reporter', Triaged: 'reviewed by our maintenance team', 'Awaiting Job / Planning': 'work is being planned', 'Work In Progress': 'repair work is in progress', Blocked: 'work is waiting on a dependency', 'Awaiting Verification': 'work is complete and waiting for quality verification', Resolved: 'resolved', 'Cancelled / Duplicate': 'closed' } as Record<string, string>)[st]}`,
  ];
  const excluded = ['Internal notes and observations', 'Technician names', 'Costs and part numbers', 'Cause or repair details', 'Other customers and assets'];
  if (st === 'Blocked') excluded.push(`Hold reason detail (${jobs.find((w) => w.status === 'On Hold')?.holdReason ?? 'n/a'})`);
  return { facts, excluded };
}
export function draftCustomerMessage(db: DB, f: Fault, channel: string) {
  const { facts, excluded } = customerFacts(db, f);
  const cust = db.customers.find((c) => c.id === f.customerId);
  const status = facts[3].replace('Status: ', '');
  const short = channel.startsWith('SMS') || channel.startsWith('WhatsApp');
  const body = short
    ? `TCT GSE (demo): update on ${f.id} for ${f.assetId}. Status: ${status}. We will send the next update through your usual channel.`
    : `Dear ${cust?.name ?? 'customer'} team,\n\nThis is an update on case ${f.id} for equipment ${f.assetId}, received ${fmtDateTime(f.reportedAt)}.\n\nCurrent status: ${status}.\n\nWe will share the next update when the status changes. Please reply through the customer portal if you have new information about the equipment.\n\n(Synthetic demo message. Not sent.)`;
  return { body, facts, excluded };
}

export const hoursSince = (iso: string, at = nowMs()) => (at - ms(iso)) / HOUR;
export { incPriority };
