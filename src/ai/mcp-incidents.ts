/**
 * M03 MCP tools (simulated transport, same contracts as M01/M02). Reads are
 * scoped; previews never execute; commits accept only a validated preview ID
 * and re-check role, scope, version and idempotency in the domain service.
 * No tool can release equipment, dispatch, issue stock or send messages.
 * `submit_assignment_proposal` is the shared M01 tool and is reused as is.
 */
import { nowISO } from '../domain/clock';
import { assetVisible, telemetryStatus, isTelemetryStale, modelOf } from '../domain/equipment';
import {
  closureBlockers, incidentCommitment, incidentState, incidentVisible, incPriority, linkedJobs, openDowntimeFor, queryIncidents, repeatGroups, type IncidentFilters,
} from '../domain/incidents';
import type { DB, User } from '../domain/types';
import { ActionError } from '../services/errors';
import { equivalentJob, previewReportIntake, submitFaultReport, type ReportInput } from '../services/incidents';
import { commitPreview, createPreview } from '../services/operations';
import { draftCustomerMessage, investigate, recoveryPlan, triageProposal } from './incident-agents';
import type { ToolDef } from './mcp';
import { retrieve } from './rag';

const guard = (db: DB, user: User, id: string) => {
  const f = db.faults.find((x) => x.id === id);
  if (!f) throw new ActionError('not_found', `Incident ${id} not found.`);
  if (!incidentVisible(db, user, f)) throw new ActionError('unauthorized', `Incident ${id} is outside your authorized scope. No details are returned.`);
  return f;
};
const assetGuard = (db: DB, user: User, id: string) => {
  const a = db.assets.find((x) => x.id === id);
  if (!a) throw new ActionError('not_found', `Asset ${id} not found.`);
  if (!assetVisible(db, user, a)) throw new ActionError('unauthorized', `Asset ${id} is outside your authorized scope.`);
  return a;
};
const commitOf = (db: DB, user: User, previewId: string, allowed: string[]) => {
  const pv = db.previews.find((x) => x.id === previewId);
  if (!pv) throw new ActionError('not_found', `Preview ${previewId} not found.`);
  if (!allowed.includes(pv.actionType)) throw new ActionError('validation', `This tool cannot execute a ${pv.actionType} preview.`);
  return commitPreview(user, previewId, 'MCP');
};
const row = (db: DB, f: ReturnType<typeof guard>) => ({ id: f.id, assetId: f.assetId, siteId: f.siteId, customerId: f.customerId, state: incidentState(db, f), priority: incPriority(f), category: f.category, ownerUserId: f.ownerUserId, reportedAt: f.reportedAt, jobs: linkedJobs(db, f).map((w) => ({ id: w.id, status: w.status })), version: f.version });

export const INCIDENT_TOOLS: ToolDef[] = [
  { name: 'list_incidents', mode: 'read', permission: 'incident.report', input: 'scope, filters, page, sort', output: 'Scoped rows, counts, snapshot time', description: 'Incident register within your role, site and customer scope.',
    run: (db, user, a: IncidentFilters & { page?: number; pageSize?: number }) => {
      const rows = queryIncidents(db, user, a);
      const size = a.pageSize ?? 25; const page = a.page ?? 1;
      return { total: rows.length, page, asOf: nowISO(), dataVersion: db.dataVersion, items: rows.slice((page - 1) * size, page * size).map((f) => row(db, f)) };
    }, summarize: (r) => `${r.total} incident(s)` },
  { name: 'get_incident', mode: 'read', permission: 'incident.report', input: 'incident_id', output: 'Report, state, asset, owner, job refs, evidence (scoped)', description: 'One incident with linked records.',
    run: (db, user, a: { incidentId: string }) => {
      const f = guard(db, user, a.incidentId);
      const internal = user.role !== 'customer';
      return { incident: row(db, f), symptom: f.symptom, reports: internal ? db.reports.filter((r) => f.reportIds?.includes(r.id)) : [], observations: internal ? db.incidentObs.filter((o) => o.incidentId === f.id) : db.incidentObs.filter((o) => o.incidentId === f.id && o.visibility === 'customer-visible'), triage: internal ? db.triage.filter((t) => t.incidentId === f.id) : [] };
    }, summarize: (r) => `${r.incident.id} ${r.incident.state} ${r.incident.priority}` },
  { name: 'get_related_faults', mode: 'read', permission: 'records.read', input: 'asset_id, category, window_days', output: 'Historical matches with rationale', description: 'Same asset + category within a window (transparent heuristic).',
    run: (db, user, a: { assetId: string; category?: string; windowDays?: number }) => {
      assetGuard(db, user, a.assetId);
      const groups = repeatGroups(db, user, a.windowDays ?? 60).filter((g) => g.asset.id === a.assetId && (!a.category || g.category === a.category));
      return { assetId: a.assetId, groups: groups.map((g) => ({ category: g.category, level: g.level, incidents: g.incidents.map((f) => ({ id: f.id, reportedAt: f.reportedAt, status: f.status })), jobs: g.jobs.map((w) => w.id), downtimeHours: Math.round(g.downtimeHours) })),
        rationale: 'Same asset and normalized category within the window. Correlation only; not a cause.' };
    }, summarize: (r) => `${r.groups.length} group(s)` },
  { name: 'get_asset_operational_context', mode: 'read', permission: 'records.read', input: 'asset_id', output: 'Status, downtime/holds, freshness, linked jobs', description: 'Operational context for an incident asset.',
    run: (db, user, a: { assetId: string }) => {
      const x = assetGuard(db, user, a.assetId);
      return { assetId: x.id, availability: x.availability, since: x.availabilitySince, lifecycle: x.lifecycle, telemetry: telemetryStatus(db, x), stale: isTelemetryStale(db, x), lastReading: x.meterReadAt,
        openDowntime: db.downtime.filter((d) => d.assetId === x.id && !d.end), openJobs: db.workOrders.filter((w) => w.assetId === x.id && !['Closed', 'Cancelled'].includes(w.status)).map((w) => ({ id: w.id, type: w.type, status: w.status })) };
    }, summarize: (r) => `${r.assetId} ${r.availability}; ${r.openJobs.length} open job(s)` },
  { name: 'get_incident_events', mode: 'read', permission: 'records.read', input: 'incident_id', output: 'Source events with observed/received time and mapping', description: 'Fleet and report events behind an incident.',
    run: (db, user, a: { incidentId: string }) => {
      const f = guard(db, user, a.incidentId);
      return { incidentId: f.id, fleetEvents: db.fleetEvents.filter((e) => e.incidentId === f.id || db.correlations.some((c) => c.eventId === e.id && c.candidateIncidentId === f.id)), telemetry: db.telemetry.filter((t) => t.id === f.sourceEventId), reports: db.reports.filter((r) => f.reportIds?.includes(r.id)) };
    }, summarize: (r) => `${r.fleetEvents.length + r.telemetry.length} event(s), ${r.reports.length} report(s)` },
  { name: 'query_incident_knowledge', mode: 'read', permission: 'knowledge.read', input: 'asset/model, issue, scope', output: 'Approved applicable citations, limitations', description: 'RAG over approved, current, applicable sources.',
    run: (db, user, a: { assetId?: string; query: string }) => {
      const x = a.assetId ? assetGuard(db, user, a.assetId) : undefined;
      const r = retrieve(db, a.query, { role: user.role, equipmentType: x?.typeId, modelId: x ? modelOf(db, x)?.id : undefined, assetId: x?.id, k: 4 });
      return { hits: r.hits.map((h) => ({ id: h.chunk.id, doc: h.doc.id, revision: h.doc.revision, heading: h.chunk.heading, text: h.chunk.text })), excludedObsolete: [...new Set(r.excludedObsolete.map((h) => `${h.doc.id} rev ${h.doc.revision}`))],
        limitation: r.hits.length ? undefined : 'No approved applicable source. No guidance is given.' };
    }, summarize: (r) => `${r.hits.length} citation(s)` },
  { name: 'get_eligible_owner_or_technicians', mode: 'read', permission: 'assignment.propose', input: 'incident_id', output: 'Eligible candidates and exclusions', description: 'Qualified, on-shift technicians at the site; never invents certifications.',
    run: (db, user, a: { incidentId: string }) => {
      const f = guard(db, user, a.incidentId);
      const p = recoveryPlan(db, f);
      return { incidentId: f.id, job: p.job?.id, eligible: p.eligible.map((c) => ({ id: c.tech.id, name: c.tech.name, warnings: c.warnings, bookedMinutes: c.bookedMinutes })), excluded: p.excluded.map((c) => ({ id: c.tech.id, name: c.tech.name, reasons: c.reasons })), noStaff: p.noStaff };
    }, summarize: (r) => `${r.eligible.length} eligible, ${r.excluded.length} excluded` },
  { name: 'get_incident_parts_context', mode: 'read', permission: 'records.read', input: 'incident_id', output: 'Linked part needs, stock by site', description: 'Parts blockers and stock (read-only).',
    run: (db, user, a: { incidentId: string }) => { const f = guard(db, user, a.incidentId); const p = recoveryPlan(db, f); return { incidentId: f.id, job: p.job?.id, parts: p.parts.map((x) => ({ request: x.req.id, part: x.part.name, status: x.req.status, availableHere: x.available, elsewhere: x.elsewhere })) }; },
    summarize: (r) => `${r.parts.length} part line(s)` },
  { name: 'get_service_commitment_context', mode: 'read', permission: 'records.read', input: 'incident_id', output: 'Demo commitment due time and risk', description: 'Example commitment values only; not contractual.',
    run: (db, user, a: { incidentId: string }) => { const f = guard(db, user, a.incidentId); return { incidentId: f.id, commitment: incidentCommitment(db, f) ?? null, note: 'Example demo values, not TCT contract terms.' }; },
    summarize: (r) => (r.commitment ? `${r.commitment.state}` : 'No customer commitment') },
  { name: 'get_alternative_asset_candidates', mode: 'read', permission: 'records.read', input: 'incident_id', output: 'Available same-category assets with uncertainty', description: 'Read-only alternatives; allocation is M12.',
    run: (db, user, a: { incidentId: string }) => { const f = guard(db, user, a.incidentId); const p = recoveryPlan(db, f); return { incidentId: f.id, candidates: p.alternatives.filter((x) => assetVisible(db, user, x)).map((x) => ({ id: x.id, siteId: x.siteId, zone: x.zone, customerId: x.customerId })), note: p.alternativeNote }; },
    summarize: (r) => `${r.candidates.length} candidate(s)` },
  { name: 'preview_report_intake', mode: 'preview', permission: 'incident.report', input: 'report fields', output: 'Validation errors, match candidates, proposed routing', description: 'Validate a report without saving it.',
    run: (db, user, a: ReportInput) => { const p = previewReportIntake(db, user, a); return { ok: p.ok, errors: p.errors, missing: p.missing, match: p.match?.id, route: p.route }; },
    summarize: (r) => (r.ok ? r.route : `invalid: ${Object.values(r.errors).join(' ')}`) },
  { name: 'submit_fault_report', mode: 'commit', permission: 'incident.report', input: 'report fields + submitKey (idempotency)', output: 'Receipt, routing', description: 'Persist a report and route it. No status change.',
    run: (_db, user, a: ReportInput) => { const r = submitFaultReport(user, a, 'MCP'); return { reportId: r.report.id, incidentId: r.incidentId, correlationId: r.correlationId, replayed: r.replayed, routing: r.routing }; },
    summarize: (r) => `${r.reportId}${r.replayed ? ' (replayed)' : ''}` },
  { name: 'preview_triage', mode: 'preview', permission: 'incident.triage', input: 'incident, priority/category/impact, reason', output: 'Versioned preview with policy checks', description: 'Preview a triage decision (AI proposal included).',
    run: (db, user, a: { incidentId: string; priority?: string; category?: string; impact?: string; reason?: string }) => {
      const f = guard(db, user, a.incidentId);
      const prop = triageProposal(db, user, f);
      const pv = createPreview(user, { actionType: 'confirm_triage', target: { kind: 'fault', id: f.id }, params: { priority: a.priority ?? prop.priority, category: a.category ?? prop.category, impact: a.impact ?? prop.impact, reason: a.reason ?? '' } }, 'MCP');
      return { previewId: pv.id, proposal: prop, checks: pv.checks, changes: pv.proposedChanges };
    }, summarize: (r) => `${r.previewId} (AI proposes ${r.proposal.priority})` },
  { name: 'confirm_triage', mode: 'commit', permission: 'incident.triage', input: 'preview_id', output: 'Receipt', description: 'Commit a reviewed triage preview.', commitAction: ['confirm_triage'],
    run: (db, user, a: { previewId: string }) => commitOf(db, user, a.previewId, ['confirm_triage']), summarize: (r) => r.message },
  { name: 'preview_correlation', mode: 'preview', permission: 'incident.triage', input: 'correlation_id, decision, reason', output: 'Rationale, distinct-issue warning, proposed link', description: 'Preview a correlation decision.',
    run: (db, user, a: { correlationId: string; decision: string; reason?: string }) => {
      const c = db.correlations.find((x) => x.id === a.correlationId);
      if (!c) throw new ActionError('not_found', `Correlation ${a.correlationId} not found.`);
      guard(db, user, c.candidateIncidentId);
      const pv = createPreview(user, { actionType: 'confirm_correlation', target: { kind: 'correlation', id: c.id }, params: { decision: a.decision, reason: a.reason ?? '' } }, 'MCP');
      return { previewId: pv.id, rationale: c.rationale, differences: c.differences, checks: pv.checks };
    }, summarize: (r) => r.previewId },
  { name: 'confirm_correlation', mode: 'commit', permission: 'incident.triage', input: 'preview_id', output: 'Receipt', description: 'Commit a reviewed correlation decision.', commitAction: ['confirm_correlation'],
    run: (db, user, a: { previewId: string }) => commitOf(db, user, a.previewId, ['confirm_correlation']), summarize: (r) => r.message },
  { name: 'preview_corrective_job', mode: 'preview', permission: 'wo.createDraft', input: 'incident_id', output: 'Existing job or eligible draft proposal', description: 'Checks for an equivalent open job before proposing a draft.',
    run: (db, user, a: { incidentId: string }) => {
      const f = guard(db, user, a.incidentId);
      const ex = equivalentJob(db, f);
      const pv = createPreview(user, ex ? { actionType: 'link_existing_job', target: { kind: 'fault', id: f.id }, params: { workOrderId: ex.id } } : { actionType: 'create_corrective_job', target: { kind: 'fault', id: f.id } }, 'MCP');
      return { previewId: pv.id, existingJob: ex?.id, actionType: pv.actionType, checks: pv.checks, changes: pv.proposedChanges };
    }, summarize: (r) => (r.existingJob ? `existing ${r.existingJob}` : r.previewId) },
  { name: 'create_corrective_job_draft', mode: 'commit', permission: 'wo.createDraft', input: 'preview_id', output: 'Shared job ID or existing link', description: 'Commit the reviewed job preview; no dispatch.', commitAction: ['create_corrective_job', 'link_existing_job'],
    run: (db, user, a: { previewId: string }) => commitOf(db, user, a.previewId, ['create_corrective_job', 'link_existing_job']), summarize: (r) => r.message },
  { name: 'draft_incident_communication', mode: 'preview', permission: 'customer.communicate', input: 'incident_id, channel', output: 'Verified-fact draft, excluded items', description: 'Customer-visible draft text; review required, never sent.',
    run: (db, user, a: { incidentId: string; channel?: string }) => { const f = guard(db, user, a.incidentId); if (!f.customerId) throw new ActionError('validation', `${f.id} has no customer recipient.`); return draftCustomerMessage(db, f, a.channel ?? 'Portal'); },
    summarize: (r) => `${r.facts.length} fact(s), ${r.excluded.length} exclusion(s)` },
  { name: 'preview_recovery_followup', mode: 'preview', permission: 'followup.request', input: 'incident_id', output: 'Candidates, parts, alternatives, blockers', description: 'Recovery options; no release, dispatch or substitution.',
    run: (db, user, a: { incidentId: string }) => { const f = guard(db, user, a.incidentId); const p = recoveryPlan(db, f); return { incidentId: f.id, job: p.job?.id, eligible: p.eligible.length, noStaff: p.noStaff, parts: p.parts.length, alternatives: p.alternatives.map((x) => x.id), blockers: closureBlockers(db, f), downtime: openDowntimeFor(db, f)?.id ?? null, limitations: p.limitations }; },
    summarize: (r) => `${r.eligible} eligible tech(s), ${r.alternatives.length} alternative(s)` },
  { name: 'acknowledge_escalation', mode: 'commit', permission: 'incident.acknowledge', input: 'preview_id', output: 'Receipt; incident stays visible', description: 'Commit a reviewed escalation acknowledgement.', commitAction: ['acknowledge_escalation'],
    run: (db, user, a: { previewId: string }) => commitOf(db, user, a.previewId, ['acknowledge_escalation']), summarize: (r) => r.message },
  { name: 'get_incident_audit', mode: 'read', permission: 'records.read', input: 'incident_id', output: 'Scoped action/approval history', description: 'Audit entries for the incident and its linked records.',
    run: (db, user, a: { incidentId: string }) => {
      const f = guard(db, user, a.incidentId);
      const refs = new Set([f.id, ...linkedJobs(db, f).map((w) => w.id), ...(f.reportIds ?? []), f.assetId]);
      return { incidentId: f.id, entries: db.audit.filter((x) => refs.has(x.entityId) || x.detail.includes(f.id)).slice(-80) };
    }, summarize: (r) => `${r.entries.length} entr(ies)` },
];

/** Used by the Copilot: investigation bundle for one incident (reads only). */
export const investigationFor = (db: DB, user: User, id: string) => investigate(db, user, guard(db, user, id));
