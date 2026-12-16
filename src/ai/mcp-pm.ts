/**
 * M04 MCP tools (simulated transport, same contracts as M01–M03). Reads are
 * scoped by role and site before the query; previews never execute; commits take
 * only a validated preview ID and re-check role, scope, version and idempotency
 * in the domain service. No tool can complete a PM, move a due target, approve its
 * own policy, release equipment, issue stock or send messages.
 */
import { nowISO } from '../domain/clock';
import { assetVisible, modelOf } from '../domain/equipment';
import { checkPolicyFields, dueState, estimateThreshold, intervalText, jobFor, occurrences, occVisible, pmMetrics, policyLabel, policyOf, remaining, triggerLabel, workState, type PmFilters, type PolicyFields } from '../domain/pm';
import { candidatesFor } from '../domain/metrics';
import type { DB, PMInstance, User, WorkOrder } from '../domain/types';
import { ActionError } from '../services/errors';
import { commitPreview, createPreview } from '../services/operations';
import { correctiveContext, draftGenerationEnabled } from '../services/pm';
import type { ToolDef } from './mcp';
import { retrieve } from './rag';

const occGuard = (db: DB, user: User, id: string): PMInstance => {
  const i = db.pmInstances.find((x) => x.id === id);
  if (!i) throw new ActionError('not_found', `PM occurrence ${id} not found.`);
  const a = db.assets.find((x) => x.id === i.assetId)!;
  if (!occVisible(db, user, a)) throw new ActionError('unauthorized', `Occurrence ${id} is outside your authorized scope. No details are returned.`);
  return i;
};
const assetGuard = (db: DB, user: User, id: string) => {
  const a = db.assets.find((x) => x.id === id);
  if (!a) throw new ActionError('not_found', `Asset ${id} not found.`);
  if (!assetVisible(db, user, a) || user.role === 'customer') throw new ActionError('unauthorized', `Asset ${id} is outside your authorized scope.`);
  return a;
};
const commitOf = (db: DB, user: User, previewId: string, allowed: string[]) => {
  const pv = db.previews.find((x) => x.id === previewId);
  if (!pv) throw new ActionError('not_found', `Preview ${previewId} not found.`);
  if (!allowed.includes(pv.actionType)) throw new ActionError('validation', `This tool cannot execute a ${pv.actionType} preview.`);
  return commitPreview(user, previewId, 'MCP');
};
const occRow = (db: DB, i: PMInstance) => {
  const j = jobFor(db, i);
  const r = remaining(db, i);
  return { id: i.id, assetId: i.assetId, enrollmentId: i.enrollmentId, policy: policyOf(db, i.boundPolicyId) ? policyLabel(policyOf(db, i.boundPolicyId)!) : 'legacy', trigger: triggerLabel(db, i), dueBasis: i.dueBasis, dueAt: i.dueAt, targetMeter: i.targetMeter, remaining: r.text,
    dueState: dueState(i), workState: workState(db, i), jobId: j?.id, jobStatus: j?.status, plannedSlot: i.plannedSlot, needsData: i.needsData, version: i.version };
};

export const PM_TOOLS: ToolDef[] = [
  { name: 'list_pm_policies', mode: 'read', permission: 'pm.read', input: 'scope, category/model, status, page', output: 'Policies, revisions, effective dates', description: 'Authorized PM policies and revisions (demo fixture intervals).',
    run: (db, _u, a: { typeId?: string; state?: string; code?: string }) => ({ asOf: nowISO(), items: db.pmDefs.filter((p) => (!a.typeId || p.typeIds.includes(a.typeId as never)) && (!a.state || p.state === a.state) && (!a.code || p.code === a.code))
      .map((p) => ({ id: p.id, code: p.code, revision: p.revision, state: p.state, interval: intervalText(p), cadence: p.cadence, source: `${p.sourceDoc} rev ${p.sourceRevision}`, effectiveFrom: p.effectiveFrom, linkedAssets: db.pmEnrollments.filter((e) => e.policyId === p.id && e.state === 'Active').length })) }),
    summarize: (r) => `${r.items.length} policies` },
  { name: 'get_pm_policy', mode: 'read', permission: 'pm.read', input: 'policy_id (code@rN)', output: 'Applicable approved source and rules; explicit revision', description: 'One policy revision with source and rules.',
    run: (db, user, a: { policyId: string }) => {
      const p = policyOf(db, a.policyId) ?? db.pmDefs.filter((x) => x.code === a.policyId && x.state === 'Approved')[0];
      if (!p) throw new ActionError('not_found', `Policy ${a.policyId} not found.`);
      const src = db.knowledge.find((k) => k.id === p.sourceDoc && k.revision === p.sourceRevision);
      const visible = !!src && src.audience.includes(user.role);
      return { policy: { ...p, history: undefined }, interval: intervalText(p), source: visible ? { id: src!.id, revision: src!.revision, status: src!.status } : { restricted: true, note: 'The source document is outside your authorized scope.' }, demoFixture: 'Synthetic demonstration interval, not an OEM recommendation.' };
    }, summarize: (r) => `${policyLabel(r.policy)} ${r.policy.state}` },
  { name: 'get_asset_pm_enrollment', mode: 'read', permission: 'pm.read', input: 'asset_id', output: 'Enrollment(s), policy binding, baseline, latest accepted meter', description: 'PM enrollments for one asset.',
    run: (db, user, a: { assetId: string }) => {
      const x = assetGuard(db, user, a.assetId);
      const m = modelOf(db, x)?.meters.find((y) => y.primary);
      return { assetId: x.id, latestAcceptedMeter: x.meterHours, unit: m?.unit ?? null, meterReadAt: x.meterReadAt, calendarOnly: !m?.unit,
        enrollments: db.pmEnrollments.filter((e) => e.assetId === x.id).map((e) => ({ id: e.id, state: e.state, policy: policyLabel(policyOf(db, e.policyId)!), baselineDate: e.baselineDate, baselineMeter: e.baselineMeter ?? null, baselineSource: e.baselineSource, lastServiceAt: e.lastServiceAt, openOccurrence: db.pmInstances.find((i) => i.enrollmentId === e.id && i.status === 'Scheduled')?.id })) };
    }, summarize: (r) => `${r.enrollments.length} enrollment(s)` },
  { name: 'list_pm_occurrences', mode: 'read', permission: 'pm.read', input: 'filters, due/work status, window, page', output: 'Accurate counts and linked records', description: 'Occurrences with due state and work state kept separate.',
    run: (db, user, a: PmFilters & { page?: number; pageSize?: number }) => {
      const rows = occurrences(db, user, { state: 'Open', ...a });
      const size = a.pageSize ?? 50;
      return { asOf: nowISO(), dataVersion: db.dataVersion, total: rows.length, counts: { 'Due today': rows.filter((r) => r.state === 'Due today').length, Overdue: rows.filter((r) => r.state === 'Overdue').length, Upcoming: rows.filter((r) => r.state === 'Upcoming').length, 'Needs data': rows.filter((r) => r.state === 'Needs data').length }, items: rows.slice(((a.page ?? 1) - 1) * size, (a.page ?? 1) * size).map((r) => occRow(db, r.inst)) };
    }, summarize: (r) => `${r.total} occurrence(s)` },
  { name: 'get_pm_occurrence', mode: 'read', permission: 'pm.read', input: 'occurrence_id', output: 'Trigger, target, status, plan, job, calculation facts', description: 'One occurrence with the formula behind its due state.',
    run: (db, user, a: { occurrenceId: string }) => {
      const i = occGuard(db, user, a.occurrenceId);
      const asset = db.assets.find((x) => x.id === i.assetId)!;
      const p = policyOf(db, i.boundPolicyId);
      const est = i.dueBasis === 'estimate' && i.targetMeter != null ? estimateThreshold(db, i.assetId, i.targetMeter) : undefined;
      return { ...occRow(db, i), asOf: nowISO(), latestAcceptedMeter: asset.meterHours, meterReadAt: asset.meterReadAt, qualifiedAt: i.qualifiedAt, qualifyingObservation: i.qualifyingObsId, dateTarget: i.dateTargetAt,
        formula: p ? `${policyLabel(p)}: ${intervalText(p)}, ${p.cadence === 'fixed' ? 'fixed anchor' : 'completion-based'}. Confirmed due uses accepted evidence only.` : 'Legacy schedule', estimate: est ?? null, acknowledged: i.ackAt ? { by: i.ackBy, at: i.ackAt } : null, corrective: (() => { const c = correctiveContext(db, i.assetId); return { jobs: c.jobs.map((w) => w.id), incidents: c.incidents.map((f) => f.id) }; })() };
    }, summarize: (r) => `${r.id} ${r.dueState}` },
  { name: 'evaluate_pm_due_preview', mode: 'preview', permission: 'pm.read', input: 'occurrence_id, as_of', output: 'Deterministic status, reason, exception; no mutation', description: 'Deterministic due evaluation at a chosen date. Never changes data.',
    run: (db, user, a: { occurrenceId: string; asOf?: string }) => {
      const i = occGuard(db, user, a.occurrenceId);
      const at = a.asOf ? Date.parse(a.asOf) : Date.now();
      const when = a.asOf && !isNaN(at) ? at : undefined;
      const state = when ? dueState(i, when) : dueState(i);
      return { occurrenceId: i.id, asOf: when ? new Date(when).toISOString() : nowISO(), state, reason: i.needsData ?? (i.dueBasis === 'estimate' ? 'Meter-driven, not yet reached. Any date shown is an estimate.' : `Confirmed ${i.dueBasis} target ${i.dueAt}`), exception: i.needsData ?? null, mutation: 'none' };
    }, summarize: (r) => `${r.occurrenceId}: ${r.state}` },
  { name: 'get_pm_history', mode: 'read', permission: 'pm.read', input: 'asset or policy, period', output: 'Completed service records with timing and approvals', description: 'Completed PM history with on-time or late result.',
    run: (db, user, a: { assetId?: string; policyCode?: string }) => {
      if (a.assetId) assetGuard(db, user, a.assetId);
      const rows = db.pmCompletions.filter((c) => { const i = db.pmInstances.find((x) => x.id === c.occurrenceId); const as = db.assets.find((x) => x.id === i?.assetId); return !!as && assetVisible(db, user, as) && (!a.assetId || as.id === a.assetId) && (!a.policyCode || policyOf(db, c.policyId)?.code === a.policyCode); });
      return { items: rows.map((c) => ({ id: c.id, occurrenceId: c.occurrenceId, actualAt: c.actualAt, dueAt: c.dueAt, onTime: c.onTime, lateDays: c.lateDays, policy: policyLabel(policyOf(db, c.policyId)!), job: c.jobId, verification: c.verification, source: c.source, next: c.nextOccurrenceId })) };
    }, summarize: (r) => `${r.items.length} completion(s)` },
  { name: 'get_pm_resource_context', mode: 'read', permission: 'pm.read', input: 'occurrence IDs / window', output: 'Eligible capacity, parts needs, conflicts, commitments', description: 'Planning context for occurrences (read-only).',
    run: (db, user, a: { occurrenceIds: string[] }) => ({ items: a.occurrenceIds.map((id) => {
      const i = occGuard(db, user, id);
      const asset = db.assets.find((x) => x.id === i.assetId)!;
      const hours = policyOf(db, i.boundPolicyId)?.estimatedHours ?? 4;
      const cands = candidatesFor(db, { assetId: i.assetId, siteId: asset.siteId, estimatedHours: hours, loggedHours: 0 } as WorkOrder);
      const j = jobFor(db, i);
      const cc = correctiveContext(db, i.assetId);
      return { occurrenceId: i.id, hours, eligible: cands.filter((c) => c.eligible).map((c) => ({ id: c.tech.id, name: c.tech.name, bookedMinutes: c.bookedMinutes, warnings: c.warnings })), excluded: cands.filter((c) => !c.eligible).map((c) => ({ id: c.tech.id, name: c.tech.name, reasons: c.reasons })),
        parts: j ? db.partRequests.filter((p) => p.workOrderId === j.id).map((p) => ({ id: p.id, status: p.status, partId: p.partId })) : [], conflicts: [...(asset.availability !== 'Available' && asset.availability !== 'In Use' ? [`${asset.id} is ${asset.availability}`] : []), ...cc.jobs.map((w) => `Open corrective ${w.id}`), ...cc.incidents.map((f) => `Active incident ${f.id}`), ...(db.rentals.some((r) => r.assetId === asset.id && r.status === 'On hire') ? ['Asset is on hire'] : [])],
        commitment: j?.slaDueAt ?? null, note: 'Shift roster for future days is planned in M06.' };
    }) }), summarize: (r) => `${r.items.length} occurrence(s)` },
  { name: 'query_approved_pm_knowledge', mode: 'read', permission: 'knowledge.read', input: 'asset/model, policy/revision, question', output: 'Approved applicable citations, limitations', description: 'RAG over approved, current, applicable PM sources only.',
    run: (db, user, a: { assetId?: string; query: string }) => {
      const x = a.assetId ? assetGuard(db, user, a.assetId) : undefined;
      const r = retrieve(db, a.query, { role: user.role, equipmentType: x?.typeId, modelId: x ? modelOf(db, x)?.id : undefined, assetId: x?.id, k: 5 });
      return { hits: r.hits.map((h) => ({ id: h.chunk.id, doc: h.doc.id, revision: h.doc.revision, heading: h.chunk.heading, text: h.chunk.text })),
        excludedObsolete: [...new Set(r.excludedObsolete.map((h) => `${h.doc.id} rev ${h.doc.revision}`))], excludedNotApplicable: [...new Set(r.excludedNotApplicable.map((h) => `${h.doc.id} rev ${h.doc.revision}`))], filteredByPermission: r.filteredByPermission,
        limitation: r.hits.length ? undefined : 'No approved applicable source found. No guidance or interval is given.' };
    }, summarize: (r) => `${r.hits.length} citation(s)` },
  { name: 'preview_policy_draft', mode: 'preview', permission: 'pm.read', input: 'candidate fields, source reference', output: 'Schema, applicability, interval checks, impact, reviewer', description: 'Validate a candidate policy without saving. Intervals are never inferred.',
    run: (db, user, a: PolicyFields & { typeIds?: string[] }) => {
      const checks = checkPolicyFields(db, a);
      const impact = db.pmEnrollments.filter((e) => e.state === 'Active' && policyOf(db, e.policyId)?.code === a.code).length;
      const pv = createPreview(user, { actionType: 'pm_create_policy_draft', target: { kind: 'new', id: 'pmPolicy' }, params: a as Record<string, unknown> }, 'MCP');
      return { previewId: pv.id, ok: checks.every((c) => c.ok), checks, impactEnrollments: impact, requiredReviewer: 'Maintenance Manager (not the author)', allChecks: pv.checks };
    }, summarize: (r) => `${r.previewId}: ${r.ok ? 'valid' : 'blocked'}` },
  { name: 'submit_policy_for_approval', mode: 'commit', permission: 'pm.read', input: 'preview_id', output: 'Draft or approval proposal; never AI-approved', description: 'Commit a reviewed policy draft or submission. Cannot approve.', commitAction: ['pm_create_policy_draft', 'pm_submit_policy'],
    run: (db, user, a: { previewId: string }) => commitOf(db, user, a.previewId, ['pm_create_policy_draft', 'pm_submit_policy']), summarize: (r) => r.message },
  { name: 'preview_asset_enrollment', mode: 'preview', permission: 'pm.read', input: 'asset_id, policy, baseline', output: 'Validation, duplicate/impact, proposed occurrence', description: 'Preview enrolling an asset in an approved policy.',
    run: (db, user, a: { assetId: string; policyId: string; baselineDate?: string; baselineMeter?: number }) => {
      assetGuard(db, user, a.assetId);
      const pv = createPreview(user, { actionType: 'pm_confirm_enrollment', target: { kind: 'asset', id: a.assetId }, params: { policyId: a.policyId, baselineDate: a.baselineDate, baselineMeter: a.baselineMeter } }, 'MCP');
      return { previewId: pv.id, checks: pv.checks, changes: pv.proposedChanges, warnings: pv.warnings };
    }, summarize: (r) => `${r.previewId} (${r.checks.every((c: any) => c.ok) ? 'ready' : 'blocked'})` },
  { name: 'confirm_enrollment', mode: 'commit', permission: 'pm.read', input: 'preview_id', output: 'Enrollment or review proposal; no implicit release', description: 'Commit a reviewed enrollment preview.', commitAction: ['pm_confirm_enrollment', 'pm_approve_enrollment'],
    run: (db, user, a: { previewId: string }) => commitOf(db, user, a.previewId, ['pm_confirm_enrollment', 'pm_approve_enrollment']), summarize: (r) => r.message },
  { name: 'preview_pm_job', mode: 'preview', permission: 'pm.read', input: 'occurrence_id', output: 'Existing job link or validated draft proposal', description: 'Checks for an equivalent active job before proposing a draft.',
    run: (db, user, a: { occurrenceId: string }) => {
      const i = occGuard(db, user, a.occurrenceId);
      const pv = createPreview(user, { actionType: 'pm_create_job_draft', target: { kind: 'pmInstance', id: i.id } }, 'MCP');
      return { previewId: pv.id, existingJob: jobFor(db, i)?.id, generationEnabled: draftGenerationEnabled(db), checks: pv.checks, changes: pv.proposedChanges, warnings: pv.warnings, template: policyOf(db, i.boundPolicyId)?.checklistRef };
    }, summarize: (r) => (r.existingJob ? `existing ${r.existingJob}` : r.previewId) },
  { name: 'create_pm_job_draft', mode: 'commit', permission: 'pm.read', input: 'preview_id', output: 'Exactly one linked draft or existing record', description: 'Commit the reviewed PM job preview; no dispatch or assignment.', commitAction: ['pm_create_job_draft'],
    run: (db, user, a: { previewId: string }) => commitOf(db, user, a.previewId, ['pm_create_job_draft']), summarize: (r) => r.message },
  { name: 'preview_pm_plan_slot', mode: 'preview', permission: 'pm.read', input: 'occurrence, slot day, technician, hours', output: 'Eligibility, conflicts, unchanged due target, approval requirement', description: 'Preview a planned slot. The due target never moves.',
    run: (db, user, a: { occurrenceId: string; slotDay: string; technicianId?: string; hours?: number }) => {
      const i = occGuard(db, user, a.occurrenceId);
      const pv = createPreview(user, { actionType: 'pm_plan_slot', target: { kind: 'pmInstance', id: i.id }, params: { slotDay: a.slotDay, technicianId: a.technicianId, hours: a.hours } }, 'MCP');
      return { previewId: pv.id, checks: pv.checks, changes: pv.proposedChanges, warnings: pv.warnings, dueTargetUnchanged: true, approvalRequired: !pv.requiredRoles.includes(user.role) || user.role === 'planner' };
    }, summarize: (r) => `${r.previewId} (${r.checks.every((c: any) => c.ok) ? 'ready' : 'blocked'})` },
  { name: 'submit_pm_plan_proposal', mode: 'commit', permission: 'pm.read', input: 'preview_id', output: 'Confirmed slot or routed proposal with audit', description: 'Commit a reviewed slot proposal or decision.', commitAction: ['pm_plan_slot', 'pm_decide_slot'],
    run: (db, user, a: { previewId: string }) => commitOf(db, user, a.previewId, ['pm_plan_slot', 'pm_decide_slot']), summarize: (r) => r.message },
  { name: 'preview_pm_data_correction', mode: 'preview', permission: 'pm.read', input: 'record/version, reason', output: 'Meter/policy conflict, affected occurrences, approval needed', description: 'Read-only impact of a meter or baseline correction. Corrections run through M02.',
    run: (db, user, a: { occurrenceId: string; reason?: string }) => {
      const i = occGuard(db, user, a.occurrenceId);
      const held = db.meterObs.filter((o) => o.assetId === i.assetId && o.quality === 'Held for review').map((o) => o.id);
      return { occurrenceId: i.id, affected: db.pmInstances.filter((x) => x.assetId === i.assetId && x.status === 'Scheduled').map((x) => x.id), heldReadings: held, approval: 'Maintenance Manager through the M02 meter review. No value is changed here.', reason: a.reason ?? null };
    }, summarize: (r) => `${r.affected.length} affected, ${r.heldReadings.length} held reading(s)` },
  { name: 'request_pm_followup', mode: 'commit', permission: 'pm.read', input: 'preview_id (or occurrence, owner, note to open a preview)', output: 'Scoped request receipt; no status reset', description: 'Commit a reviewed follow-up request. Without a preview ID it only opens a preview.', commitAction: ['pm_request_followup'],
    run: (db, user, a: { previewId?: string; occurrenceId?: string; ownerUserId?: string; note?: string }) => {
      if (a.previewId) return commitOf(db, user, a.previewId, ['pm_request_followup']);
      const i = occGuard(db, user, String(a.occurrenceId));
      const pv = createPreview(user, { actionType: 'pm_request_followup', target: { kind: 'pmInstance', id: i.id }, params: { ownerUserId: a.ownerUserId, note: a.note } }, 'MCP');
      return { previewId: pv.id, message: `Preview ${pv.id} opened; confirm it to create the follow-up.`, resultRef: pv.id };
    }, summarize: (r) => r.message ?? r.previewId },
  { name: 'get_pm_automation_runs', mode: 'read', permission: 'pm.read', input: 'filters, scope', output: 'Evaluation, generation, retry and dedup outcomes', description: 'PM automation run log (rule revision, key, result).',
    run: (db, user, a: { outcome?: string; occurrenceId?: string }) => ({ items: db.pmRuns.filter((r) => (!a.outcome || r.outcome === a.outcome) && (!a.occurrenceId || r.occurrenceId === a.occurrenceId) && (!r.occurrenceId || (() => { const as = db.assets.find((x) => x.id === db.pmInstances.find((i) => i.id === r.occurrenceId)?.assetId); return !!as && assetVisible(db, user, as); })())).slice(-60) }),
    summarize: (r) => `${r.items.length} run(s)` },
  { name: 'get_pm_metrics', mode: 'read', permission: 'pm.read', input: 'filters, date range, as_of', output: 'Counts, compliance with definitions and evidence', description: 'Actual PM counts and compliance (same source as M01).',
    run: (db, user, a: PmFilters & { period?: 'today' | '7d' | '30d' }) => {
      const m = pmMetrics(db, user, a, a.period ?? 'today');
      const id = (r: { inst: PMInstance }) => r.inst.id;
      return { asOf: nowISO(), dueToday: m.dueToday.map(id), overdue: m.overdue.map(id), upcoming: m.upcoming.map(id), counts: { dueToday: m.dueToday.length, overdue: m.overdue.length, upcoming: m.upcoming.length, needsData: m.needsData.length, awaitingReview: m.awaitingReview.length, partsBlocked: m.partsBlocked.length, scheduled: m.scheduled.length },
        instanceVsJob: { occurrences: m.activeCount, distinctJobs: m.jobCount }, compliance: { onTime: m.compliance.num, eligible: m.compliance.den, pct: m.compliance.pct }, definitions: 'Instance counts, not job counts. Compliance = completed on or before due day / instances due in the period; N/A with no denominator (KB-MET-005).' };
    }, summarize: (r) => `${r.counts.dueToday} due today, ${r.counts.overdue} overdue, ${r.counts.upcoming} upcoming` },
];
