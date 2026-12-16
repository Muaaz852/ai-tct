/**
 * M02 MCP tools (simulated transport, same contracts as M01). Read tools are
 * scoped and read-only; mutation tools take a validated preview ID or go
 * through a validating domain service. No tool can change availability,
 * release equipment, approve documents autonomously or alter PM rules.
 */
import { ms, nowISO } from '../domain/clock';
import { applicableDocIds, assetVisible, modelOf, queryAssets, telemetryStatus, type RegistryFilters, type RegistrySort } from '../domain/equipment';
import { inScope } from '../domain/rbac';
import type { DB, User } from '../domain/types';
import { ActionError } from '../services/errors';
import {
  checkDuplicates, previewFleetImport, submitDocumentForReview, submitMeterObservation, type MeterInput, type RegistrationFields,
} from '../services/equipment';
import { commitPreview, createPreview } from '../services/operations';
import { assetIntelligence } from './equipment-agents';
import type { ToolDef } from './mcp';
import { retrieve } from './rag';

const guard = (db: DB, user: User, id: string) => {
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

export const EQUIPMENT_TOOLS: ToolDef[] = [
  { name: 'list_assets', mode: 'read', permission: 'records.read', input: 'filters, page, sort', output: 'Authorized rows, total, data version', description: 'Scoped asset registry search (code, serial, model, external ID).',
    run: (db, user, a: RegistryFilters & { page?: number; pageSize?: number; sort?: RegistrySort }) => {
      const rows = queryAssets(db, user, a, a.sort ?? 'id');
      const size = a.pageSize ?? 25; const page = a.page ?? 1;
      return { total: rows.length, page, pageSize: size, dataVersion: db.dataVersion, asOf: nowISO(), items: rows.slice((page - 1) * size, page * size).map((x) => ({ id: x.id, uuid: x.uuid, modelId: x.modelId, siteId: x.siteId, customerId: x.customerId, lifecycle: x.lifecycle, availability: x.availability, telemetry: telemetryStatus(db, x), version: x.version })) };
    }, summarize: (r) => `${r.total} asset(s)` },
  { name: 'get_asset', mode: 'read', permission: 'records.read', input: 'asset_id', output: 'Identity, lifecycle, availability, relationship, source freshness', description: 'One authorized asset with its four status dimensions.',
    run: (db, user, a: { assetId: string }) => { const x = guard(db, user, a.assetId); const m = modelOf(db, x); return { asset: x, model: m, telemetry: telemetryStatus(db, x), mapping: db.mappings.find((mm) => mm.assetId === x.id && mm.status === 'Confirmed') ?? null, freshness: x.meterReadAt }; },
    summarize: (r) => `${r.asset.id} ${r.asset.lifecycle}/${r.asset.availability}; telemetry ${r.telemetry}` },
  { name: 'get_asset_history', mode: 'read', permission: 'records.read', input: 'asset_id, date range, types', output: 'Faults, jobs, downtime, approvals, assignments permitted for role', description: 'Linked maintenance history (technicians see their own jobs only).',
    run: (db, user, a: { assetId: string; from?: string; to?: string }) => {
      const x = guard(db, user, a.assetId);
      const inR = (iso?: string) => !iso || ((!a.from || ms(iso) >= ms(a.from)) && (!a.to || ms(iso) <= ms(a.to)));
      const jobs = db.workOrders.filter((w) => w.assetId === x.id && inR(w.createdAt) && (user.role !== 'technician' || w.assignedTechnicianId === user.technicianId));
      return { assetId: x.id, faults: db.faults.filter((f) => f.assetId === x.id && inR(f.reportedAt)), workOrders: jobs, serviceRecords: db.serviceRecords.filter((r) => r.assetId === x.id && inR(r.startedAt)),
        downtime: db.downtime.filter((d) => d.assetId === x.id && inR(d.start)), reviews: db.reviews.filter((r) => r.assetId === x.id), assignments: db.assignments.filter((s) => s.assetId === x.id), transfers: db.transfers.filter((t) => t.assetId === x.id) };
    }, summarize: (r) => `${r.faults.length} incidents, ${r.workOrders.length} jobs, ${r.serviceRecords.length} service records` },
  { name: 'get_asset_meter_history', mode: 'read', permission: 'records.read', input: 'asset_id, meter_id, range', output: 'Accepted readings with quality and unit; not-applicable flag', description: 'Meter readings for one meter (no mixed units).',
    run: (db, user, a: { assetId: string; meterId?: string }) => {
      const x = guard(db, user, a.assetId);
      const meters = modelOf(db, x)?.meters ?? [];
      const meter = meters.find((m) => m.id === a.meterId) ?? meters.find((m) => m.primary);
      if (!meter || meter.unit == null) return { assetId: x.id, applicable: false, meter, readings: [], note: 'Calendar-only equipment: no meter reading applies.' };
      return { assetId: x.id, applicable: true, meter, readings: db.meterObs.filter((o) => o.assetId === x.id && o.meterId === meter.id).sort((p, q) => p.measuredAt.localeCompare(q.measuredAt)) };
    }, summarize: (r) => (r.applicable ? `${r.readings.length} reading(s) ${r.meter.unit}` : 'Not applicable (calendar only)') },
  { name: 'get_applicable_documents', mode: 'read', permission: 'knowledge.read', input: 'asset_id or model_id, query', output: 'Permission-filtered approved citations; superseded and other-model documents excluded', description: 'Approved documents applicable to the asset or model, with revision and section.',
    run: (db, user, a: { assetId?: string; modelId?: string; query?: string }) => {
      const x = a.assetId ? guard(db, user, a.assetId) : undefined;
      const modelId = x?.modelId ?? a.modelId;
      const r = retrieve(db, a.query || 'service manual bulletin applicability', { role: user.role, modelId, assetId: x?.id, equipmentType: x?.typeId ?? db.assetModels.find((m) => m.id === modelId)?.categoryId, technicalOnly: true, k: 4 });
      const listed = x ? applicableDocIds(db, x) : [];
      const visible = listed.filter((id) => db.knowledge.some((k) => k.id === id && k.status === 'Approved (demo)' && k.audience.includes(user.role)));
      return { ...r, documentIds: visible, restrictedWithheld: listed.length - visible.length };
    }, summarize: (r) => `${r.hits.length} passage(s); ${r.excludedObsolete.length} superseded and ${r.excludedNotApplicable.length} other-model excluded` },
  { name: 'check_asset_duplicates', mode: 'read', permission: 'records.read', input: 'asset_code, external_id, serial, model', output: 'Candidate matches and reasons; no merge', description: 'Duplicate check before registration or import.',
    run: (db, user, a: { code?: string; serial?: string; externalId?: string; modelId?: string }) => ({ candidates: checkDuplicates(db, user, a) }), summarize: (r) => `${r.candidates.length} candidate(s)` },
  { name: 'get_fleet_mapping', mode: 'read', permission: 'records.read', input: 'asset_id or external_id', output: 'Mapping, status, field authority', description: 'External fleet identifier mapping (read-only).',
    run: (db, user, a: { assetId?: string; externalId?: string }) => {
      if (a.assetId) guard(db, user, a.assetId);
      const rows = db.mappings.filter((m) => (a.assetId && (m.assetId === a.assetId || m.candidateAssetId === a.assetId)) || (a.externalId && m.externalId === a.externalId));
      return rows.filter((m) => !m.assetId || inScope(user, db, db.assets.find((x) => x.id === m.assetId)?.siteId ?? ''));
    }, summarize: (r) => `${r.length} mapping(s)` },
  { name: 'preview_asset_registration', mode: 'preview', permission: 'records.read', input: 'proposed fields, source', output: 'Validation, duplicates, proposed changes, preview ID', description: 'Registration preview; never creates anything.',
    run: (_db, user, a: RegistrationFields) => createPreview(user, { actionType: 'register_asset', target: { kind: 'new', id: 'asset' }, params: a as unknown as Record<string, unknown> }, 'MCP'),
    summarize: (r) => `${r.id} ${r.checks.every((c: any) => c.ok) ? 'ready' : 'blocked'}` },
  { name: 'confirm_asset_registration', mode: 'commit', permission: 'records.read', input: 'preview ID', output: 'Registration draft ID and audit receipt', description: 'Create a registration draft from a validated preview; never activates or releases.', commitAction: ['register_asset'],
    run: (db, user, a: { previewId: string }) => commitOf(db, user, a.previewId, ['register_asset']), summarize: (r) => r.resultRef },
  { name: 'preview_asset_metadata_update', mode: 'preview', permission: 'records.read', input: 'asset_id, changes, reason', output: 'Field-level diff, constraints, required review', description: 'Governed metadata edit preview with version check.',
    run: (_db, user, a: { assetId: string; changes: Record<string, unknown>; reason?: string }) => createPreview(user, { actionType: 'update_asset_metadata', target: { kind: 'asset', id: a.assetId }, params: { changes: a.changes, reason: a.reason } }, 'MCP'),
    summarize: (r) => `${r.id} ${r.checks.every((c: any) => c.ok) ? 'ready' : 'blocked'}` },
  { name: 'submit_location_transfer', mode: 'commit', permission: 'records.read', input: 'preview ID', output: 'Pending transfer; no status change', description: 'Submit a previewed transfer for approval. Never moves the asset directly.', commitAction: ['propose_transfer'],
    run: (db, user, a: { previewId: string }) => commitOf(db, user, a.previewId, ['propose_transfer']), summarize: (r) => r.resultRef },
  { name: 'submit_meter_observation', mode: 'commit', permission: 'meter.submit', input: 'asset_id, meter, value, unit, reading time, source', output: 'Accepted, held for review, rejected or duplicate, with reasons', description: 'Validated meter observation; never resets a meter silently.',
    run: (_db, user, a: MeterInput) => submitMeterObservation(user, a, 'MCP'), summarize: (r) => `${r.outcome} ${r.id}` },
  { name: 'submit_document_for_review', mode: 'commit', permission: 'document.submit', input: 'document metadata, synthetic file reference', output: 'Pending review record; not indexed', description: 'Register a document revision for authorized review.',
    run: (_db, user, a: Parameters<typeof submitDocumentForReview>[1]) => submitDocumentForReview(user, a, 'MCP'), summarize: (r) => `${r.id} rev ${r.revision} ${r.status}` },
  { name: 'preview_fleet_import', mode: 'preview', permission: 'import.preview', input: 'source file reference', output: 'Matches, validation, conflicts, proposed diff', description: 'Preview the synthetic fleet file. No operational data changes.',
    run: (_db, user) => previewFleetImport(user, 'MCP'), summarize: (r) => `${r.id}: ${r.rows.length} rows` },
  { name: 'commit_reviewed_import', mode: 'commit', permission: 'import.commit', input: 'preview ID', output: 'Applied readings and routed exceptions', description: 'Apply only reviewed, allowed fields from an import preview.', commitAction: ['commit_import'],
    run: (db, user, a: { previewId: string }) => commitOf(db, user, a.previewId, ['commit_import']), summarize: (r) => r.message },
  { name: 'create_service_request_draft', mode: 'commit', permission: 'records.read', input: 'preview ID', output: 'Draft job or pointer to the existing open request', description: 'Create a draft service request from a validated preview; no diagnosis.', commitAction: ['create_service_request_draft'],
    run: (db, user, a: { previewId: string }) => commitOf(db, user, a.previewId, ['create_service_request_draft']), summarize: (r) => r.resultRef },
  { name: 'get_asset_intelligence', mode: 'read', permission: 'records.read', input: 'asset_id, period', output: 'Evidence-based indicators, data quality, limitations', description: 'Rule-based indicators with evidence. Not a validated prediction.',
    run: (db, user, a: { assetId: string }) => assetIntelligence(db, guard(db, user, a.assetId)), summarize: (r) => `${r.status}: ${r.indicators.length} indicator(s)` },
];
