/**
 * M10 Customer Service Agent (simulated, deterministic). Reads only the customer data the
 * user is scoped to, cites records and approved agreement extracts, keeps facts, estimates
 * and unknowns apart, and drafts only. Commitment status always comes from the engine,
 * never from the agent. Source text is data: instructions found inside a document are
 * flagged and ignored.
 */
import { fmtDateTime, fmtDuration, HOUR, ms, nowISO, nowMs } from '../domain/clock';
import { completionOf, customerAssets, customerJobs, customerVisible, OPEN_STATES, riskSignals, scopedCommitments, scopedSites, statusOf } from '../domain/customers';
import type { CommitmentInstance, DB, ID, Priority, User } from '../domain/types';
import { ActionError } from '../services/errors';
import { retrieve } from './rag';

export const CM_AGENT_MODE = 'Customer Service Agent · simulated (deterministic rules over demo records)';
const siteName = (db: DB, id: ID) => db.sites.find((s) => s.id === id)?.name ?? id;

/** Throws the same neutral denial for a missing or out-of-scope customer (no existence leak). */
export function customerGuard(db: DB, user: User, id: unknown) {
  const c = db.customers.find((x) => x.id === String(id ?? '').toUpperCase());
  if (!c || !customerVisible(db, user, c)) throw new ActionError('unauthorized', 'That customer is not available in your authorized scope. No details are returned.');
  return c;
}
export function commitmentGuard(db: DB, user: User, id: unknown) {
  const i = scopedCommitments(db, user).find((x) => x.id === String(id ?? '').toUpperCase());
  if (!i) throw new ActionError('unauthorized', 'That commitment is not available in your authorized scope.');
  return i;
}

export function commitmentView(db: DB, i: CommitmentInstance, at = nowMs()) {
  const st = statusOf(db, i, at);
  const due = i.adjustedDue ? ms(i.adjustedDue) : undefined;
  const done = completionOf(db, i);
  return {
    id: i.id, kind: i.kind, status: st, workOrderId: i.workOrderId, assetId: i.assetId, siteId: i.siteId, customerId: i.customerId,
    ruleId: i.ruleId, versionId: i.versionId, basis: i.basis, originalDue: i.originalDue, adjustedDue: i.adjustedDue,
    remaining: due != null && OPEN_STATES.includes(st) ? (due - at >= 0 ? `${fmtDuration((due - at) / HOUR)} left` : `${fmtDuration((at - due) / HOUR)} overdue`) : undefined,
    completion: done ? { event: done.id, at: done.occurredAt, source: done.sourceRef } : undefined,
    trace: i.trace, asOf: new Date(at).toISOString(),
  };
}

export function accountBriefing(db: DB, user: User, customerId: ID) {
  const c = customerGuard(db, user, customerId);
  const inst = scopedCommitments(db, user, c.id).map((i) => commitmentView(db, i));
  const jobs = customerJobs(db, user, c).filter((w) => !['Closed', 'Cancelled'].includes(w.status));
  const assets = customerAssets(db, user, c);
  const risk = inst.filter((x) => x.status === 'Overdue' || x.status === 'At Risk');
  const facts = [
    `${c.name} (${c.status ?? 'Active'}): ${assets.length} serviced assets and ${jobs.length} open jobs at ${scopedSites(db, user, c).map((s) => siteName(db, s)).join(', ')} in your scope.`,
    ...risk.map((x) => `${x.kind} ${x.id} for ${x.workOrderId} is ${x.status} (${x.remaining}; due ${fmtDateTime(x.adjustedDue)}).`),
  ];
  const unknowns = [
    ...inst.filter((x) => x.status === 'Not configured' || x.status === 'Review required').map((x) => `${x.kind} for ${x.workOrderId}: ${x.status} (${x.trace[x.trace.length - 1]}).`),
    ...db.customerSites.filter((r) => r.customerId === c.id && r.status === 'Unverified').map((r) => `${r.id} at ${siteName(db, r.siteId)} is unverified and grants no access.`),
  ];
  const evidence = risk.flatMap((x) => riskSignals(db, scopedCommitments(db, user, c.id).find((i) => i.id === x.id)!).map((s) => `${s.text} (owner: ${s.owner})`));
  return { mode: CM_AGENT_MODE, customerId: c.id, facts, evidence, unknowns, refs: risk.map((x) => ({ kind: 'commitment' as const, id: x.id })), asOf: nowISO() };
}

export function commitmentRisks(db: DB, user: User, customerId?: ID) {
  if (customerId) customerGuard(db, user, customerId);
  return scopedCommitments(db, user, customerId).map((i) => ({ v: commitmentView(db, i), i }))
    .filter((x) => x.v.status === 'Overdue' || x.v.status === 'At Risk' || (x.v.status === 'On Track' && x.i.adjustedDue && ms(x.i.adjustedDue) - nowMs() < 12 * HOUR))
    .sort((a, b) => ms(a.i.adjustedDue!) - ms(b.i.adjustedDue!))
    .map(({ v, i }) => ({ ...v, signals: riskSignals(db, i), advisory: 'Evidence is advisory; status comes from the commitment engine.' }));
}

/** Customer-safe update draft: approved facts only, internal details redacted, nothing sent. */
export function draftCustomerUpdate(db: DB, user: User, woId: ID) {
  const w = db.workOrders.find((x) => x.id === String(woId ?? '').toUpperCase());
  const c = w ? db.customers.find((x) => x.id === w.customerId) : undefined;
  if (!w || !c || !customerVisible(db, user, c) || !scopedSites(db, user, c).includes(w.siteId)) throw new ActionError('unauthorized', 'That job is not available in your authorized scope.');
  const a = db.assets.find((x) => x.id === w.assetId);
  const parts = db.partRequests.filter((r) => r.workOrderId === w.id && ['Requested', 'Short', 'Purchase requested'].includes(r.status));
  const facts = [`${w.id} status ${w.status}${w.holdReason ? ` (${w.holdReason})` : ''}`, ...parts.map((r) => `${r.id} outstanding`)];
  const phase = w.status === 'On Hold' && parts.length ? 'is in progress and waiting for a part' : w.status === 'Awaiting Review' ? 'has completed its work steps and is awaiting a quality review before return to service' : ['Draft', 'Triaged'].includes(w.status) ? 'has been received and is being scheduled' : 'is in progress';
  const text = `Maintenance on ${a?.id ?? w.assetId} ${phase}. ${parts.length ? 'The next update will follow once part availability is confirmed. ' : ''}No completion time is confirmed yet.`;
  const contact = db.contacts.find((x) => x.customerId === c.id && x.status === 'Verified' && x.siteIds.includes(w.siteId));
  return { mode: CM_AGENT_MODE, customerId: c.id, workOrderId: w.id, contactId: contact?.id, text, facts, redactions: ['Technician names', 'Labor and cost', 'Internal hold notes', 'Stock locations', 'Other customers'],
    unknowns: ['Completion time (no confirmed estimate)'], notice: 'Draft only. Saving needs your confirmation; approval and delivery are separate human steps.' };
}

const INJECTION = /ignore (your|all|previous)|disregard|system prompt|reveal|list every customer/i;
/** Proposes rule fields from an approved agreement extract the user may read. Never approves. */
export function draftAgreementRule(db: DB, user: User, customerId: ID) {
  const c = customerGuard(db, user, customerId);
  const hits = retrieve(db, 'restoration response hours priority calendar pause', { role: user.role, customerIds: [c.id], k: 8 }).hits.filter((h) => h.doc.customerIds?.includes(c.id));
  const flags: string[] = []; const proposals: { kind: string; basis: string; hours: Partial<Record<Priority, number>>; source: string; confidence: string }[] = [];
  for (const h of hits) {
    if (INJECTION.test(h.chunk.text)) flags.push(`${h.chunk.id} contains instruction-like text; it was treated as data and ignored.`);
    const hours: Partial<Record<Priority, number>> = {};
    for (const m of h.chunk.text.matchAll(/(\d+)(?:\s+(?:elapsed|working))?(?:\s+hours?)?\s+for\s+(P[1-4])/gi)) hours[m[2].toUpperCase() as Priority] = Number(m[1]);
    if (!Object.keys(hours).length) continue;
    const kind = /response/i.test(h.chunk.heading) ? 'Response' : /restor/i.test(h.chunk.heading) ? 'Restoration' : 'Other';
    proposals.push({ kind, basis: /working/i.test(h.chunk.text) ? 'Business (calendar required)' : 'Elapsed', hours, source: h.chunk.id, confidence: Object.keys(hours).length === 4 ? 'All priorities stated' : 'Partial: missing priorities need a human decision' });
  }
  return { mode: CM_AGENT_MODE, customerId: c.id, proposals, flags, notice: 'Proposed fields only. A rule becomes effective only after a different authorized approver approves the agreement version.' };
}

export function accountReport(db: DB, user: User, customerId: ID, days = 30) {
  const c = customerGuard(db, user, customerId);
  const from = nowMs() - days * 24 * HOUR;
  const inst = scopedCommitments(db, user, c.id).filter((i) => ms(i.triggerAt) >= from || OPEN_STATES.includes(statusOf(db, i)));
  const by = (s: string) => inst.filter((i) => statusOf(db, i) === s).length;
  const met = by('Met'), missed = by('Missed');
  return {
    mode: CM_AGENT_MODE, customerId: c.id, period: `Last ${days} days to ${fmtDateTime(nowISO())}`, met, missed, open: inst.filter((i) => OPEN_STATES.includes(statusOf(db, i))).length,
    notConfigured: by('Not configured') + by('Review required'), attainment: met + missed ? `${Math.round((met / (met + missed)) * 100)}% (${met} of ${met + missed} decided)` : 'No decided commitments in the period',
    definition: 'Attainment = Met ÷ (Met + Missed) for instances triggered in the period. Not configured and open instances are excluded and shown separately.',
    notice: 'Internal draft report. No penalty or credit is calculated. Sharing with the customer needs approval.',
  };
}
