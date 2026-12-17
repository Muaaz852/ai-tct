/**
 * M02 equipment domain services. Same contract as M01 operations:
 * preview (pure evaluation, persisted as a preview record) → human confirmation
 * → commit that re-checks role, scope, record version and constraints, then
 * writes in one transaction with audit. Direct services (meter observation,
 * import preview, document submission, observation drafts, lookup) validate
 * and return explicit outcomes; none of them changes availability, releases
 * equipment or alters PM rules.
 */
import { HOUR, MIN, fmtDateTime, ms, nowISO, nowMs } from '../domain/clock';
import {
  activeRental, applicableDocIds, isPassive, lastAccepted, modelOf, normalizeCode, openFaults, openJobs, telemetryStatus,
} from '../domain/equipment';
import { ownerFor } from '../domain/metrics';
import { can, inScope, ROLES, rolesWith, type Permission } from '../domain/rbac';
import type {
  ActionPreviewRecord, ActionType, Asset, AuditEntry, DataReviewItem, DB, ExceptionState, ID, ImportBatch, ImportRow, KnowledgeDoc, MeterObservation, User, WorkOrder,
} from '../domain/types';
import { isOpen } from '../domain/workflow';
import { nextId, store } from '../data/store';
import { DOC_UPLOAD_FIXTURE, FLEET_FILE_NAME, fleetFileRows, qrTokenFor, uuidFor, ZONES } from '../data/seed-equipment';
import { ActionError } from './errors';
import { findException } from './exceptions';

export const EQUIPMENT_ACTIONS: ActionType[] = ['register_asset', 'activate_registration', 'update_asset_metadata', 'propose_transfer', 'approve_transfer', 'reject_transfer', 'archive_asset',
  'create_service_request_draft', 'request_asset_review', 'review_document', 'review_meter', 'commit_import', 'confirm_mapping'];
export const isEquipmentAction = (t: ActionType) => EQUIPMENT_ACTIONS.includes(t);

export const EQUIPMENT_ACTION_LABEL: Record<string, string> = {
  register_asset: 'Register asset draft', activate_registration: 'Activate registration', update_asset_metadata: 'Update asset details', propose_transfer: 'Propose transfer',
  approve_transfer: 'Approve transfer', reject_transfer: 'Reject transfer', archive_asset: 'Retire / archive asset', create_service_request_draft: 'Draft service request',
  request_asset_review: 'Request supervisor review', review_document: 'Review document', review_meter: 'Review held meter reading', commit_import: 'Commit reviewed import', confirm_mapping: 'Confirm fleet mapping',
};
const PERM: Record<string, Permission> = {
  register_asset: 'asset.register', activate_registration: 'asset.activate', update_asset_metadata: 'asset.edit', propose_transfer: 'asset.transfer.propose',
  approve_transfer: 'asset.transfer.approve', reject_transfer: 'asset.transfer.approve', archive_asset: 'asset.archive', create_service_request_draft: 'wo.createDraft',
  request_asset_review: 'followup.request', review_document: 'document.review', review_meter: 'meter.review', commit_import: 'import.commit', confirm_mapping: 'mapping.confirm',
};

/** Fields an authorized editor may change through the governed edit (no availability, lifecycle or PM interval). */
export const EDITABLE_FIELDS = ['serial', 'year', 'zone', 'custodian', 'description', 'tags', 'warrantyEnd', 'customerId'] as const;
export type EditableField = (typeof EDITABLE_FIELDS)[number];
const IDENTITY_FIELDS: EditableField[] = ['serial', 'customerId'];
export const FIELD_LABEL: Record<EditableField, string> = { serial: 'Serial', year: 'Year', zone: 'Workshop / zone', custodian: 'Custodian', description: 'Description', tags: 'Tags', warrantyEnd: 'Warranty end', customerId: 'Assigned service customer' };

export interface RegistrationFields {
  code: string; modelId: string; serial: string; year?: number; siteId: string; zone: string; customerId?: string; ownership: Asset['ownership']; ownerOrg?: string;
  externalId?: string; warrantyEnd?: string; description?: string; sourceDocId?: string; extraction?: { field: string; value: string; confidence: string; corrected: boolean }[];
}

type Check = ActionPreviewRecord['checks'][number];
export interface EquipmentEval {
  checks: Check[]; warnings: string[]; changes: string[]; perm: Permission; siteId?: ID; notFound?: string; ok: boolean;
  ex?: undefined; wo?: WorkOrder; asset?: Asset;
}

const siteName = (db: DB, id?: ID) => db.sites.find((s) => s.id === id)?.name ?? id ?? '—';
const custName = (db: DB, id?: ID) => (id ? db.customers.find((c) => c.id === id)?.name ?? id : 'none');
const roleLabels = (p: Permission) => rolesWith(p).map((r) => ROLES[r].label).join(', ');
const show = (v: unknown) => (v == null || v === '' ? '—' : Array.isArray(v) ? v.join(', ') || '—' : String(v));

// ---------------- duplicates ----------------
export interface DuplicateCandidate { assetId: ID; reason: string; blocking: boolean; visible: boolean; siteName?: string }
export function checkDuplicates(db: DB, user: User, f: { code?: string; serial?: string; externalId?: string; modelId?: string }): DuplicateCandidate[] {
  const out: DuplicateCandidate[] = [];
  const vis = (a: Asset) => inScope(user, db, a.siteId);
  if (f.code) {
    const c = normalizeCode(f.code);
    for (const a of db.assets.filter((x) => normalizeCode(x.id) === c)) out.push({ assetId: vis(a) ? a.id : 'Another asset', reason: `Asset code ${c} already exists (${a.lifecycle})`, blocking: true, visible: vis(a), siteName: vis(a) ? siteName(db, a.siteId) : undefined });
  }
  if (f.externalId) {
    const m = db.mappings.find((x) => x.externalId.toUpperCase() === f.externalId!.trim().toUpperCase() && x.status !== 'Retired' && x.assetId);
    if (m) { const a = db.assets.find((x) => x.id === m.assetId)!; out.push({ assetId: vis(a) ? a.id : 'Another asset', reason: `External ID ${m.externalId} is already mapped (${m.status})`, blocking: true, visible: vis(a), siteName: vis(a) ? siteName(db, a.siteId) : undefined }); }
  }
  if (f.serial?.trim()) {
    const s = f.serial.trim().toUpperCase();
    for (const a of db.assets.filter((x) => x.serial && x.serial.toUpperCase() === s)) {
      out.push({ assetId: vis(a) ? a.id : 'Another asset', reason: `Serial ${s} matches ${vis(a) ? a.id : 'an asset outside your scope'}${a.modelId === f.modelId ? ' (same model)' : ' (different model)'}. Serials are not assumed globally unique: routed for review, never merged.`, blocking: false, visible: vis(a), siteName: vis(a) ? siteName(db, a.siteId) : undefined });
    }
  }
  return out;
}

// ---------------- target versions ----------------
export function equipmentTargetVersion(db: DB, t: ActionPreviewRecord['target']): string {
  switch (t.kind) {
    case 'asset': return `as${db.assets.find((a) => a.id === t.id)?.version ?? 'missing'}`;
    case 'transfer': { const tr = db.transfers.find((x) => x.id === t.id); return `tr:${tr?.status}|as${db.assets.find((a) => a.id === tr?.assetId)?.version}`; }
    case 'knowledge': { const [id, rev] = t.id.split('@'); return `doc:${db.knowledge.find((k) => k.id === id && k.revision === rev)?.status}`; }
    case 'meterObs': return `mo:${db.meterObs.find((o) => o.id === t.id)?.quality}`;
    case 'importBatch': return `imp:${db.imports.find((b) => b.id === t.id)?.status}`;
    case 'mapping': { const m = db.mappings.find((x) => x.id === t.id); return `map:${m?.status}:${m?.mappingVersion}`; }
    case 'new': return `codes:${db.assets.length}`;
    default: return 'n/a';
  }
}

// ---------------- evaluation (preview == commit checks) ----------------
export function evaluateEquipment(db: DB, user: User, input: { actionType: ActionType; target: ActionPreviewRecord['target']; params?: Record<string, unknown> }): EquipmentEval {
  const p = input.params ?? {};
  const checks: Check[] = [];
  const warnings: string[] = [];
  const changes: string[] = [];
  let perm = PERM[input.actionType];
  let siteId: ID | undefined;
  let notFound: string | undefined;
  const asset = input.target.kind === 'asset' ? db.assets.find((a) => a.id === input.target.id) : undefined;
  if (input.target.kind === 'asset' && !asset) notFound = `Asset ${input.target.id} does not exist.`;
  siteId = asset?.siteId;

  const constraintChecks = (a: Asset, purpose: 'transfer' | 'archive') => {
    const jobs = openJobs(db, a.id);
    checks.push({ label: 'No open work orders', ok: !jobs.length, detail: jobs.length ? `${jobs.map((w) => `${w.id} (${w.status})`).join(', ')} must be closed or reassigned first` : undefined });
    const r = activeRental(db, a.id);
    checks.push({ label: 'No active rental or reservation', ok: !r, detail: r ? `${r.id} on hire to ${custName(db, r.customerId)} until ${fmtDateTime(r.end)}` : undefined });
    checks.push({ label: 'No maintenance or release hold', ok: a.availability === 'Available', detail: a.availability === 'Available' ? 'Available' : `${a.availability}: ${purpose === 'transfer' ? 'transfer' : 'retirement'} is blocked until the governed workflow clears it` });
    const pend = db.transfers.find((t) => t.assetId === a.id && t.status === 'Awaiting approval');
    checks.push({ label: 'No pending transfer', ok: !pend, detail: pend ? `${pend.id} awaiting approval` : undefined });
  };

  if (!notFound) switch (input.actionType) {
    case 'register_asset': {
      const f = p as unknown as RegistrationFields;
      siteId = f.siteId;
      const model = db.assetModels.find((m) => m.id === f.modelId);
      const code = normalizeCode(f.code ?? '');
      checks.push({ label: 'Asset code present and well-formed', ok: /^[A-Z]{3}-\d{3,4}$/.test(code), detail: code || 'Required (e.g. GPU-031)' });
      checks.push({ label: 'Model selected and approved', ok: !!model && model.status === 'Approved', detail: model ? `${model.model} (${model.status})` : 'Required' });
      if (model) checks.push({ label: 'Asset code matches model category', ok: code.startsWith(model.categoryId), detail: `${model.categoryId} model; code prefix ${code.slice(0, 3) || '—'}` });
      checks.push({ label: 'Serial recorded', ok: !!f.serial?.trim(), detail: f.serial?.trim() || 'Required' });
      checks.push({ label: 'Valid site and zone', ok: !!db.sites.find((s) => s.id === f.siteId) && (ZONES[f.siteId] ?? []).includes(f.zone), detail: `${siteName(db, f.siteId)} · ${f.zone || '—'}` });
      if (f.customerId) { const c = db.customers.find((x) => x.id === f.customerId); checks.push({ label: 'Service customer operates at the site', ok: !!c && c.siteIds.includes(f.siteId), detail: c ? `${c.name}` : 'Unknown customer' }); }
      const yr = f.year;
      checks.push({ label: 'Year is plausible', ok: yr == null || (yr >= 1990 && yr <= new Date(nowMs()).getUTCFullYear() + 1), detail: yr == null ? 'Not provided (optional)' : String(yr) });
      if (f.warrantyEnd) checks.push({ label: 'Warranty date valid', ok: !isNaN(Date.parse(f.warrantyEnd)), detail: f.warrantyEnd });
      const dups = checkDuplicates(db, user, { code, serial: f.serial, externalId: f.externalId, modelId: f.modelId });
      const blocking = dups.filter((d) => d.blocking);
      checks.push({ label: 'Asset code and external ID are unique', ok: !blocking.length, detail: blocking.length ? blocking.map((d) => `${d.reason}${d.visible ? ` → ${d.assetId}` : ''}`).join('; ') : 'Checked registry and fleet mappings (case-insensitive)' });
      const serialDup = dups.filter((d) => !d.blocking);
      if (serialDup.length) warnings.push(`Possible duplicate: ${serialDup.map((d) => d.reason).join(' ')} The draft will carry a review flag and cannot be activated until the duplicate review is resolved.`);
      const uncertain = f.extraction?.filter((x) => x.confidence === 'Low' && !x.corrected) ?? [];
      checks.push({ label: 'Low-confidence extracted values reviewed', ok: !uncertain.length, detail: uncertain.length ? `Confirm or correct: ${uncertain.map((x) => x.field).join(', ')}` : 'No unresolved AI suggestions' });
      changes.push(`Create ${code || 'asset'} as Registration Draft at ${siteName(db, f.siteId)} (${f.zone || '—'})`);
      changes.push('Not counted in fleet readiness or allocation until a Maintenance Manager activates it after commissioning checks');
      if (f.externalId) changes.push(`Record fleet mapping ${f.externalId} as Pending review (not confirmed)`);
      changes.push('Audit entry with source document and field-level provenance');
      break;
    }
    case 'activate_registration': {
      const a = asset!;
      checks.push({ label: 'Asset is a registration draft', ok: a.lifecycle === 'Registration Draft', detail: a.lifecycle });
      checks.push({ label: 'Mandatory identity fields complete', ok: !!a.serial && !!modelOf(db, a), detail: !a.serial ? 'Serial missing' : 'Serial and model present' });
      const dq = db.dataReviews.find((r) => r.assetId === a.id && r.kind === 'Serial duplicate' && r.status === 'Open');
      checks.push({ label: 'No unresolved duplicate review', ok: !dq, detail: dq ? `${dq.id}: ${dq.detail}` : undefined });
      changes.push(`${a.id}: Registration Draft → Active`);
      changes.push('Availability: Awaiting Authorized Release (commissioning release happens only in the quality workflow, M08)');
      changes.push('Readiness denominator +1; ready count unchanged');
      warnings.push('Activation does not release the equipment for use.');
      break;
    }
    case 'update_asset_metadata': {
      const a = asset!;
      const ch = (p.changes ?? {}) as Partial<Record<EditableField, unknown>>;
      const keys = Object.keys(ch) as EditableField[];
      const real = keys.filter((k) => EDITABLE_FIELDS.includes(k) && show(a[k as keyof Asset]) !== show(ch[k]));
      checks.push({ label: 'At least one field changed', ok: real.length > 0, detail: real.length ? real.map((k) => FIELD_LABEL[k]).join(', ') : 'No differences from the current record' });
      const bad = keys.filter((k) => !EDITABLE_FIELDS.includes(k));
      checks.push({ label: 'Only governed metadata fields', ok: !bad.length, detail: bad.length ? `${bad.join(', ')} cannot be edited here (availability, lifecycle, model and PM intervals use governed workflows)` : undefined });
      checks.push({ label: 'Asset is active or a draft', ok: a.lifecycle === 'Active' || a.lifecycle === 'Registration Draft', detail: a.lifecycle });
      if (real.some((k) => IDENTITY_FIELDS.includes(k))) {
        perm = 'asset.editIdentity';
        checks.push({ label: 'Reason recorded for identity or relationship change', ok: String(p.reason ?? '').trim().length >= 5, detail: String(p.reason ?? '') || 'Required for serial or customer changes' });
      }
      if (ch.zone != null) checks.push({ label: 'Zone belongs to the current site', ok: (ZONES[a.siteId] ?? []).includes(String(ch.zone)), detail: `${String(ch.zone)} at ${siteName(db, a.siteId)}` });
      if (ch.customerId) { const c = db.customers.find((x) => x.id === ch.customerId); checks.push({ label: 'Customer operates at the site', ok: !!c && c.siteIds.includes(a.siteId), detail: c?.name ?? 'Unknown' }); }
      if (ch.year != null) checks.push({ label: 'Year is plausible', ok: Number(ch.year) >= 1990 && Number(ch.year) <= 2027, detail: String(ch.year) });
      if (ch.serial != null) {
        const d = checkDuplicates(db, user, { serial: String(ch.serial), modelId: a.modelId }).filter((x) => x.assetId !== a.id);
        if (d.length) warnings.push(`Serial matches another record: ${d.map((x) => x.reason).join(' ')} A duplicate review will be opened.`);
      }
      for (const k of real) changes.push(`${FIELD_LABEL[k]}: ${show(k === 'customerId' ? custName(db, a.customerId) : a[k as keyof Asset])} → ${show(k === 'customerId' ? custName(db, String(ch[k])) : ch[k])}`);
      if (real.some((k) => ['zone', 'custodian', 'customerId'].includes(k))) changes.push('New effective-dated assignment record; earlier history keeps its original location');
      changes.push('Availability, lifecycle and readiness unchanged');
      break;
    }
    case 'propose_transfer': {
      const a = asset!;
      const to = String(p.toSiteId ?? '');
      checks.push({ label: 'Asset is active', ok: a.lifecycle === 'Active', detail: a.lifecycle });
      checks.push({ label: 'Destination differs from current site', ok: !!db.sites.find((s) => s.id === to) && to !== a.siteId, detail: `${siteName(db, a.siteId)} → ${siteName(db, to)}` });
      checks.push({ label: 'Destination zone is valid', ok: (ZONES[to] ?? []).includes(String(p.toZone ?? '')), detail: String(p.toZone ?? '') || 'Choose a zone' });
      constraintChecks(a, 'transfer');
      checks.push({ label: 'Reason recorded', ok: String(p.reason ?? '').trim().length >= 5, detail: String(p.reason ?? '') || 'Required' });
      if (telemetryStatus(db, a) === 'Stale') warnings.push('Location is not confirmed by fresh fleet data. Confirm the physical location before approval.');
      if (a.customerId && !db.customers.find((c) => c.id === a.customerId)?.siteIds.includes(to)) warnings.push(`${custName(db, a.customerId)} does not operate at ${siteName(db, to)}; the service customer will need review after transfer.`);
      changes.push(`Create transfer request ${a.id}: ${siteName(db, a.siteId)} → ${siteName(db, to)} (${String(p.toZone ?? '')})`);
      changes.push(`Approval required from ${roleLabels('asset.transfer.approve')} (not the requester). Asset site and status unchanged until approved.`);
      break;
    }
    case 'approve_transfer':
    case 'reject_transfer': {
      const tr = db.transfers.find((t) => t.id === input.target.id);
      const a = db.assets.find((x) => x.id === tr?.assetId);
      if (!tr || !a) { notFound = `Transfer ${input.target.id} does not exist.`; break; }
      siteId = a.siteId;
      checks.push({ label: 'Transfer awaiting approval', ok: tr.status === 'Awaiting approval', detail: tr.status });
      checks.push({ label: 'Approver is not the requester', ok: tr.requestedBy !== user.id, detail: `Requested by ${db.users.find((u) => u.id === tr.requestedBy)?.name}` });
      if (input.actionType === 'approve_transfer') {
        constraintChecks(a, 'transfer');
        const self = checks.findIndex((c) => c.label === 'No pending transfer');
        if (self >= 0) checks.splice(self, 1);
        changes.push(`${a.id}: site ${siteName(db, a.siteId)} → ${siteName(db, tr.toSiteId)}, zone ${tr.toZone}, effective ${fmtDateTime(nowISO())}`);
        changes.push('Close the current assignment and open a new effective-dated assignment; past jobs keep their recorded site');
        changes.push('Site readiness counts move with the asset; availability unchanged');
      } else {
        checks.push({ label: 'Reason recorded', ok: String(p.reason ?? '').trim().length >= 5, detail: String(p.reason ?? '') || 'Required' });
        changes.push(`${tr.id}: Awaiting approval → Rejected. Asset unchanged.`);
      }
      break;
    }
    case 'archive_asset': {
      const a = asset!;
      checks.push({ label: 'Asset is active', ok: a.lifecycle === 'Active', detail: a.lifecycle });
      constraintChecks(a, 'archive');
      checks.push({ label: 'Reason recorded', ok: String(p.reason ?? '').trim().length >= 5, detail: String(p.reason ?? '') || 'Required' });
      changes.push(`${a.id}: Active → Retired (history, documents and audit kept)`);
      changes.push('Excluded from readiness and active counts after commit; open PM instances cancelled; fleet mapping retired');
      break;
    }
    case 'create_service_request_draft': {
      const a = asset!;
      checks.push({ label: 'Asset is active', ok: a.lifecycle === 'Active', detail: a.lifecycle });
      const f = openFaults(db, a.id).find((x) => !x.workOrderId);
      const linked = openFaults(db, a.id).find((x) => x.workOrderId && isOpen(db.workOrders.find((w) => w.id === x.workOrderId)?.status ?? 'Closed'));
      const corrective = openJobs(db, a.id).filter((w) => w.type !== 'Preventive');
      const existing = linked ? db.workOrders.find((w) => w.id === linked.workOrderId) : corrective[0];
      checks.push({ label: 'No open corrective request already covers this asset', ok: !existing, detail: existing ? `${existing.id} (${existing.status}) already covers it. Open the existing record instead of creating a duplicate.` : 'Checked open incidents and jobs' });
      const spec = f ? findException(db, `breakdown:${f.id}`)?.draft : undefined;
      const title = spec?.title ?? (f ? `${f.symptom}` : String(p.note ?? 'Service request from equipment profile'));
      changes.push(`Create ${spec?.woType ?? 'Corrective'} work order (Draft, ${spec?.priority ?? (a.availability === 'Breakdown' ? 'P2' : 'P3')}) on ${a.id}: "${title}"`);
      if (f) changes.push(`Link open incident ${f.id}; Command Center breakdown item becomes "Action proposed"`);
      changes.push('No diagnosis, no assignment and no status change; triage happens in M03/M05');
      break;
    }
    case 'request_asset_review': {
      const a = asset!;
      const owner = db.users.find((u) => u.id === (p.ownerUserId ?? ownerFor(db, a.siteId).id));
      checks.push({ label: 'Reviewer covers the site', ok: !!owner && owner.role !== 'customer' && (owner.siteScope === 'all' || owner.siteScope.includes(a.siteId)), detail: owner ? `${owner.name}, ${ROLES[owner.role].label}` : 'Missing' });
      const key = db.exceptionState[`repeat:${a.id}`] || findException(db, `repeat:${a.id}`) ? `repeat:${a.id}` : `asset:${a.id}`;
      const open = db.followUps.find((x) => x.exceptionKey === key && x.status === 'Open' && x.ownerUserId === owner?.id);
      checks.push({ label: 'No open review request for the same owner', ok: !open, detail: open ? `${open.id} already open` : undefined });
      changes.push(`Create follow-up for ${owner?.name ?? '—'}: "${String(p.note ?? 'Review repeat-fault evidence and open records')}"`);
      changes.push('In-app notification only (no email, SMS or WhatsApp)');
      break;
    }
    case 'review_document': {
      const [id, rev] = input.target.id.split('@');
      const d = db.knowledge.find((k) => k.id === id && k.revision === rev);
      if (!d) { notFound = `Document ${input.target.id} not found.`; break; }
      const approve = p.decision !== 'Reject';
      checks.push({ label: 'Document is pending review', ok: d.status === 'Pending review', detail: d.status });
      checks.push({ label: 'Reviewer did not submit this revision', ok: d.submittedBy !== user.id, detail: d.submittedBy ? `Submitted by ${d.submittedBy}` : 'Seeded source' });
      if (approve && d.extractionQuality === 'Low') checks.push({ label: 'Low-quality extraction checked against the original', ok: p.ackLowQuality === true, detail: d.extractionNote ?? 'Confirm units, model numbers and negations were compared with the original' });
      if (approve) {
        checks.push({ label: 'Applicability stated (model or asset)', ok: !!(d.modelIds?.length || d.assetIds?.length), detail: [...(d.modelIds ?? []), ...(d.assetIds ?? [])].join(', ') || 'Missing' });
        const cur = db.knowledge.find((k) => k.id === id && k.status === 'Approved (demo)');
        changes.push(`${id} rev ${rev}: Pending review → Approved for use; indexed for retrieval`);
        if (cur) changes.push(`${id} rev ${cur.revision}: Approved → Superseded (kept for audit, removed from default retrieval)`);
        changes.push('Retrieval cache for this model invalidated');
      } else {
        checks.push({ label: 'Rejection reason recorded', ok: String(p.note ?? '').trim().length >= 5, detail: String(p.note ?? '') || 'Required' });
        changes.push(`${id} rev ${rev}: Pending review → Rejected; never indexed`);
      }
      break;
    }
    case 'review_meter': {
      const o = db.meterObs.find((x) => x.id === input.target.id);
      if (!o) { notFound = `Reading ${input.target.id} not found.`; break; }
      siteId = db.assets.find((a) => a.id === o.assetId)?.siteId;
      checks.push({ label: 'Reading is held for review', ok: o.quality === 'Held for review', detail: o.quality });
      checks.push({ label: 'Reason recorded', ok: String(p.reason ?? '').trim().length >= 5, detail: String(p.reason ?? '') || 'Required' });
      const prev = lastAccepted(db, o.assetId, o.meterId);
      if (p.decision === 'Accept as meter replacement') {
        changes.push(`Accept ${o.value} ${o.unit} as a new meter baseline; offset ${prev ? prev.value - o.value : 0} ${o.unit} recorded so cumulative history is preserved`);
        changes.push('Earlier accepted readings unchanged');
      } else changes.push(`Reject ${o.id} (${o.value} ${o.unit}); accepted history unchanged`);
      break;
    }
    case 'commit_import': {
      const b = db.imports.find((x) => x.id === input.target.id);
      if (!b) { notFound = `Import ${input.target.id} not found.`; break; }
      checks.push({ label: 'Import is a reviewed preview', ok: b.status === 'Previewed', detail: b.status });
      checks.push({ label: 'Data unchanged since preview', ok: b.dataVersion === db.dataVersion, detail: b.dataVersion === db.dataVersion ? `data v${b.dataVersion}` : `Preview built on v${b.dataVersion}; now v${db.dataVersion}. Preview again.` });
      const apply = b.rows.filter((r) => r.decision === 'Apply' && r.diff.some((d) => d.allowed));
      changes.push(`Apply ${apply.length} telemetry reading(s): ${apply.map((r) => r.matchAssetId).join(', ') || 'none'}`);
      const held = b.rows.filter((r) => ['Unmapped', 'Held for review', 'Conflict'].includes(r.outcome));
      if (held.length) changes.push(`Route ${held.length} row(s) to Data Exceptions: ${held.map((r) => `${r.externalId} (${r.outcome})`).join(', ')}`);
      changes.push('No change to custody, ownership, site or availability; reported locations are kept as observations only');
      break;
    }
    case 'confirm_mapping': {
      const m = db.mappings.find((x) => x.id === input.target.id);
      if (!m) { notFound = `Mapping ${input.target.id} not found.`; break; }
      const a = db.assets.find((x) => x.id === p.assetId);
      siteId = a?.siteId;
      checks.push({ label: 'Mapping is unconfirmed', ok: m.status === 'Unmapped' || m.status === 'Pending review', detail: m.status });
      checks.push({ label: 'Target asset is active and powered', ok: !!a && a.lifecycle === 'Active' && !isPassive(db, a), detail: a ? `${a.id} ${a.lifecycle}` : 'Choose an asset' });
      checks.push({ label: 'Target has no confirmed mapping', ok: !!a && !a.telemetrySourceId, detail: a?.telemetrySourceId ? `Already mapped to ${a.telemetrySourceId}` : undefined });
      changes.push(`${m.externalId} → ${String(p.assetId ?? '—')} (Confirmed, mapping version ${m.mappingVersion + 1})`);
      changes.push('Future telemetry for this ID updates meter readings only; location and status stay workflow-controlled');
      break;
    }
  }

  const permitted = can(user.role, perm);
  const scoped = !siteId || inScope(user, db, siteId);
  checks.unshift(
    { label: 'Your role is authorized', ok: permitted, detail: permitted ? ROLES[user.role].label : `Requires ${roleLabels(perm)}` },
    { label: 'Target is inside your site scope', ok: scoped, detail: siteId ? siteName(db, siteId) : 'Not site-specific' },
  );
  if (notFound) checks.push({ label: 'Target exists', ok: false, detail: notFound });
  return { checks, warnings, changes, perm, siteId, notFound, ok: checks.every((c) => c.ok), asset };
}

// ---------------- execution ----------------
export function executeEquipment(user: User, pv: ActionPreviewRecord, via: AuditEntry['via']) {
  const p = pv.params;
  const ids: ID[] = [];
  return store.transact(user, via, (d, audit0) => {
    const audit: typeof audit0 = (a) => { audit0({ outcome: 'success', ...a }); ids.push(`AUD-${String(d.counters.AUD ?? 0).padStart(6, '0')}`); };
    let resultRef = '';
    let message = '';
    const a = pv.target.kind === 'asset' ? d.assets.find((x) => x.id === pv.target.id) : undefined;
    const touch = (x: Asset) => { x.version++; x.updatedAt = nowISO(); };
    const assign = (x: Asset, reason: string, requestId?: ID) => {
      const cur = d.assignments.filter((s) => s.assetId === x.id && !s.effectiveTo).at(-1);
      if (cur) cur.effectiveTo = nowISO();
      const id = nextId(d, 'ASG');
      d.assignments.push({ id, assetId: x.id, siteId: x.siteId, zone: x.zone, customerId: x.customerId, custodian: x.custodian, effectiveFrom: nowISO(), requestId, approvedBy: user.id, reason });
      return id;
    };
    const review = (r: Omit<DataReviewItem, 'id' | 'createdAt' | 'status'>) => { const id = nextId(d, 'DQ'); d.dataReviews.push({ id, createdAt: nowISO(), status: 'Open', ...r }); return id; };

    switch (pv.actionType) {
      case 'register_asset': {
        const f = p as unknown as RegistrationFields;
        const model = d.assetModels.find((m) => m.id === f.modelId)!;
        const code = normalizeCode(f.code);
        const n = d.assets.length + 1;
        const uuid = uuidFor(1000 + n);
        const dups = checkDuplicates(d, user, { serial: f.serial, modelId: f.modelId }).filter((x) => !x.blocking);
        const asset: Asset = {
          id: code, uuid, modelId: model.id, typeId: model.categoryId, manufacturer: model.manufacturer, model: model.model, serial: f.serial.trim(), year: f.year ?? 0,
          siteId: f.siteId, customerId: f.customerId || undefined, ownership: f.ownership, lifecycle: 'Registration Draft', availability: 'Awaiting Authorized Release',
          availabilitySince: nowISO(), version: 1, meterHours: null, meterReadAt: null, ownerOrg: f.ownerOrg || 'TCT (demo organization)', zone: f.zone,
          custodian: `${f.zone} supervisor`, onboardedAt: nowISO(), warrantyEnd: f.warrantyEnd || undefined, description: f.description, tags: ['New registration'],
          qrToken: qrTokenFor(uuid), createdBy: user.id, updatedAt: nowISO(),
          registrationNote: f.sourceDocId ? `Registered from ${f.sourceDocId} with AI-suggested fields reviewed by ${user.name}.` : `Registered manually by ${user.name}.`,
          reviewFlags: dups.length ? [`Possible serial duplicate of ${dups.map((x) => x.assetId).join(', ')}`] : undefined,
        };
        d.assets.push(asset);
        d.assignments.push({ id: nextId(d, 'ASG'), assetId: code, siteId: f.siteId, zone: f.zone, customerId: asset.customerId, custodian: asset.custodian, effectiveFrom: nowISO(), reason: 'Proposed at registration (not effective until activation)' });
        if (f.externalId) d.mappings.push({ id: nextId(d, 'MAP'), sourceId: 'fleet-gateway-mock', externalId: f.externalId.trim().toUpperCase(), assetId: null, candidateAssetId: code, status: 'Pending review',
          fieldAuthority: { meter: 'source', location: 'workflow', ownership: 'local', identity: 'local', availability: 'workflow' }, effectiveFrom: nowISO(), mappingVersion: 0, note: `Proposed at registration of ${code}` });
        if (dups.length) review({ kind: 'Serial duplicate', assetId: code, detail: dups.map((x) => x.reason).join(' ') });
        d.notifications.push({ id: nextId(d, 'N'), at: nowISO(), toRole: 'maint_manager', title: `Registration draft: ${code}`, body: `${user.name} registered ${code} (${model.model}) at ${siteName(d, f.siteId)}. Awaiting commissioning checks and activation.${dups.length ? ' Serial duplicate review open.' : ''}`,
          severity: 'info', link: { kind: 'asset', id: code }, ruleId: 'AR-10', read: false, dedupeKey: `register:${code}` });
        d.automationRuns.push({ id: nextId(d, 'RUN'), ruleId: 'AR-10', at: nowISO(), idempotencyKey: `preview:${pv.id}`, outcome: 'Executed', detail: `${code} created as Registration Draft${dups.length ? '; serial duplicate routed for review' : ''}.` });
        audit({ action: 'Asset registration draft created', entity: 'asset', entityId: code, detail: `${model.model} at ${siteName(d, f.siteId)}; source ${f.sourceDocId ?? 'manual entry'}${f.extraction ? `; ${f.extraction.filter((x) => x.corrected).length} AI field(s) corrected by user` : ''}`, before: 'none', after: 'Registration Draft' });
        resultRef = code;
        message = `${code} saved as a registration draft. It is not counted in readiness until activated.`;
        break;
      }
      case 'activate_registration': {
        const x = a!;
        x.lifecycle = 'Active';
        x.availability = 'Awaiting Authorized Release';
        x.availabilitySince = nowISO();
        x.onboardedAt = nowISO();
        touch(x);
        const asg = d.assignments.find((s) => s.assetId === x.id && !s.effectiveTo);
        if (asg) { asg.reason = 'Effective from activation'; asg.effectiveFrom = nowISO(); asg.approvedBy = user.id; }
        const pol = d.pmPolicies.find((pp) => pp.id === modelOf(d, x)?.pmPolicyId);
        if (pol && !d.pmSchedules.some((s) => s.assetId === x.id)) d.pmSchedules.push({ id: `PMS-${x.id}`, assetId: x.id, policyId: pol.id, active: true });
        audit({ action: 'Registration activated', entity: 'asset', entityId: x.id, detail: 'Commissioning release pending in the quality workflow (M08)', before: 'Registration Draft', after: 'Active · Awaiting Authorized Release' });
        resultRef = x.id;
        message = `${x.id} is active and awaiting authorized release. Ready count unchanged.`;
        break;
      }
      case 'update_asset_metadata': {
        const x = a!;
        const ch = (p.changes ?? {}) as Partial<Record<EditableField, unknown>>;
        const changed: EditableField[] = [];
        for (const k of Object.keys(ch) as EditableField[]) {
          if (!EDITABLE_FIELDS.includes(k)) continue;
          const before = x[k as keyof Asset];
          const after = k === 'year' ? Number(ch[k]) : k === 'tags' ? (ch[k] as string[]) : (ch[k] === '' ? undefined : ch[k]);
          if (show(before) === show(after)) continue;
          (x as unknown as Record<string, unknown>)[k] = after;
          changed.push(k);
          audit({ action: `Asset field updated: ${FIELD_LABEL[k]}`, entity: 'asset', entityId: x.id, detail: `Reason: ${String(p.reason ?? 'not required for this field')}. Source: ${user.name} via governed edit (preview ${pv.id})`, before: show(k === 'customerId' ? custName(d, before as string) : before), after: show(k === 'customerId' ? custName(d, after as string) : after) });
        }
        if (changed.includes('serial')) {
          const dups = checkDuplicates(d, user, { serial: x.serial, modelId: x.modelId }).filter((y) => y.assetId !== x.id && !y.blocking);
          if (dups.length) review({ kind: 'Serial duplicate', assetId: x.id, detail: dups.map((y) => y.reason).join(' ') });
          x.reviewFlags = (x.reviewFlags ?? []).filter((f) => !/Serial not recorded/.test(f));
        }
        if (changed.some((k) => ['zone', 'custodian', 'customerId'].includes(k))) assign(x, `Metadata update: ${changed.join(', ')}`);
        touch(x);
        resultRef = x.id;
        message = `${x.id} updated (${changed.map((k) => FIELD_LABEL[k]).join(', ')}). Version ${x.version}.`;
        break;
      }
      case 'propose_transfer': {
        const x = a!;
        const id = nextId(d, 'TR');
        d.transfers.push({ id, assetId: x.id, fromSiteId: x.siteId, toSiteId: String(p.toSiteId), toZone: String(p.toZone), effectiveAt: nowISO(), reason: String(p.reason), status: 'Awaiting approval',
          requestedBy: user.id, requestedAt: nowISO(), checks: ['No open jobs', 'No rental', 'No hold', 'No pending transfer'] });
        d.notifications.push({ id: nextId(d, 'N'), at: nowISO(), toRole: 'ops_manager', title: `Transfer awaiting approval: ${x.id}`, body: `${user.name}: ${siteName(d, x.siteId)} → ${siteName(d, String(p.toSiteId))}. ${String(p.reason)}`, severity: 'info', link: { kind: 'transfer', id }, ruleId: 'AR-13', read: false, dedupeKey: `transfer:${id}` });
        d.automationRuns.push({ id: nextId(d, 'RUN'), ruleId: 'AR-13', at: nowISO(), idempotencyKey: `transfer:${x.id}:${pv.id}`, outcome: 'Awaiting approval', detail: `${id} routed to Operations / Maintenance Manager.` });
        audit({ action: 'Transfer proposed', entity: 'transfer', entityId: id, detail: `${x.id} ${siteName(d, x.siteId)} → ${siteName(d, String(p.toSiteId))}: ${String(p.reason)}`, before: 'none', after: 'Awaiting approval' });
        resultRef = id;
        message = `${id} submitted for approval. ${x.id} stays at ${siteName(d, x.siteId)} until approved.`;
        break;
      }
      case 'approve_transfer': {
        const tr = d.transfers.find((t) => t.id === pv.target.id)!;
        const x = d.assets.find((y) => y.id === tr.assetId)!;
        const from = siteName(d, x.siteId);
        x.siteId = tr.toSiteId;
        x.zone = tr.toZone;
        x.custodian = `${tr.toZone} controller`;
        touch(x);
        const asg = assign(x, `Approved transfer ${tr.id}: ${tr.reason}`, tr.id);
        tr.status = 'Approved'; tr.decidedBy = user.id; tr.decidedAt = nowISO(); tr.assignmentId = asg;
        audit({ action: 'Transfer approved', entity: 'asset', entityId: x.id, detail: `${tr.id}; assignment ${asg}`, before: from, after: siteName(d, x.siteId) });
        resultRef = tr.id;
        message = `${x.id} now assigned to ${siteName(d, x.siteId)} (${asg}). Earlier history keeps ${from}.`;
        break;
      }
      case 'reject_transfer': {
        const tr = d.transfers.find((t) => t.id === pv.target.id)!;
        tr.status = 'Rejected'; tr.decidedBy = user.id; tr.decidedAt = nowISO();
        audit({ action: 'Transfer rejected', entity: 'transfer', entityId: tr.id, detail: String(p.reason), before: 'Awaiting approval', after: 'Rejected' });
        resultRef = tr.id;
        message = `${tr.id} rejected. Asset unchanged.`;
        break;
      }
      case 'archive_asset': {
        const x = a!;
        x.lifecycle = 'Retired';
        touch(x);
        for (const s of d.pmSchedules.filter((s) => s.assetId === x.id)) s.active = false;
        for (const i of d.pmInstances.filter((i) => i.assetId === x.id && i.status === 'Scheduled')) i.status = 'Cancelled';
        for (const m of d.mappings.filter((m) => m.assetId === x.id)) m.status = 'Retired';
        const cur = d.assignments.filter((s) => s.assetId === x.id && !s.effectiveTo).at(-1);
        if (cur) cur.effectiveTo = nowISO();
        audit({ action: 'Asset retired', entity: 'asset', entityId: x.id, detail: `Reason: ${String(p.reason)}. History retained.`, before: 'Active', after: 'Retired' });
        resultRef = x.id;
        message = `${x.id} retired. It no longer counts in active readiness; its history is kept.`;
        break;
      }
      case 'create_service_request_draft': {
        const x = a!;
        const f = openFaults(d, x.id).find((y) => !y.workOrderId);
        const exKey = f ? `breakdown:${f.id}` : undefined;
        const spec = exKey ? findException(d, exKey)?.draft : undefined;
        const cust = d.customers.find((c) => c.id === x.customerId);
        const sla = d.slaPolicies.find((s) => s.id === cust?.slaPolicyId);
        const pri = spec?.priority ?? (x.availability === 'Breakdown' ? 'P2' : 'P3');
        const type = spec?.woType ?? 'Corrective';
        const wo: WorkOrder = {
          id: nextId(d, 'WO'), title: spec?.title ?? (f ? f.symptom : String(p.note ?? 'Service request from equipment profile')), type, assetId: x.id, siteId: x.siteId, customerId: x.customerId,
          faultId: f?.id, priority: pri, status: 'Draft', createdAt: nowISO(), createdBy: user.id, dueAt: new Date(nowMs() + ({ P1: 8, P2: 24, P3: 72, P4: 120 }[pri]) * HOUR).toISOString(),
          slaDueAt: sla ? new Date(nowMs() + sla.restoreHours[pri] * HOUR).toISOString() : undefined, estimatedHours: type === 'Investigation' ? 4 : 3, loggedHours: 0,
          description: spec?.description ?? String(p.note ?? 'Raised from the equipment profile'), version: 1, origin: 'AI draft (approved)',
          history: [{ at: nowISO(), from: null, to: 'Draft', by: user.id, note: 'Drafted from equipment profile (M02); confirmed in preview' }],
        };
        d.workOrders.push(wo);
        if (f) { const ff = d.faults.find((y) => y.id === f.id)!; ff.status = 'Linked to work order'; ff.workOrderId = wo.id; ff.version++; }
        if (exKey) {
          const st: ExceptionState = (d.exceptionState[exKey] ??= { key: exKey, status: 'New', version: 0 });
          Object.assign(st, { status: 'Action proposed', actionTaken: `Draft ${wo.id} created from equipment profile`, actionRef: { kind: 'workOrder', id: wo.id } });
          st.version++;
        }
        audit({ action: 'Service request draft created', entity: 'workOrder', entityId: wo.id, detail: `${wo.type} ${wo.priority} on ${x.id}${f ? ` linked to ${f.id}` : ''}`, before: 'none', after: 'Draft' });
        resultRef = wo.id;
        message = `Draft ${wo.id} created${f ? ` and linked to ${f.id}` : ''}. It needs triage and assignment.`;
        break;
      }
      case 'request_asset_review': {
        const x = a!;
        const owner = d.users.find((u) => u.id === (p.ownerUserId ?? ownerFor(d, x.siteId).id))!;
        const key = d.exceptionState[`repeat:${x.id}`] || findException(d, `repeat:${x.id}`) ? `repeat:${x.id}` : `asset:${x.id}`;
        const id = nextId(d, 'FU');
        d.followUps.push({ id, exceptionKey: key, target: { kind: 'asset', id: x.id }, ownerUserId: owner.id, note: String(p.note ?? 'Review repeat-fault evidence and open records'), dueAt: new Date(nowMs() + 8 * HOUR).toISOString(), status: 'Open', createdBy: user.id, createdAt: nowISO() });
        d.notifications.push({ id: nextId(d, 'N'), at: nowISO(), toRole: owner.role, toSiteId: x.siteId, title: `Review requested: ${x.id}`, body: `${user.name}: ${String(p.note ?? 'Review repeat-fault evidence')}`, severity: 'warning', link: { kind: 'asset', id: x.id }, read: false, dedupeKey: `review:${key}:${owner.id}` });
        if (key.startsWith('repeat:')) { const st = (d.exceptionState[key] ??= { key, status: 'New', version: 0 }); Object.assign(st, { status: 'Follow-up requested', actionTaken: `Follow-up ${id}`, actionRef: { kind: 'followUp', id } }); st.version++; }
        audit({ action: 'Supervisor review requested', entity: 'followUp', entityId: id, detail: `${x.id} → ${owner.name}`, before: 'none', after: 'Open' });
        resultRef = id;
        message = `Review ${id} requested from ${owner.name}.`;
        break;
      }
      case 'review_document': {
        const [id, rev] = pv.target.id.split('@');
        const doc = d.knowledge.find((k) => k.id === id && k.revision === rev)!;
        if (p.decision === 'Reject') {
          doc.status = 'Rejected'; doc.indexStatus = 'Not indexed'; doc.reviewedBy = user.id; doc.reviewNote = String(p.note);
          audit({ action: 'Document rejected', entity: 'knowledge', entityId: pv.target.id, detail: String(p.note), before: 'Pending review', after: 'Rejected' });
          message = `${id} rev ${rev} rejected; not indexed.`;
        } else {
          for (const old of d.knowledge.filter((k) => k.id === id && k.status === 'Approved (demo)')) {
            old.status = 'Obsolete'; old.supersededBy = `${id}@${rev}`; old.indexStatus = 'Removed from index';
            audit({ action: 'Document superseded', entity: 'knowledge', entityId: `${id}@${old.revision}`, detail: `Superseded by rev ${rev}; kept for audit`, before: 'Approved', after: 'Superseded' });
          }
          doc.status = 'Approved (demo)'; doc.indexStatus = 'Indexed'; doc.reviewedBy = user.id; doc.reviewNote = String(p.note ?? 'Approved'); doc.effectiveFrom = nowISO();
          d.indexJobs?.push({ id: nextId(d, 'IDX', 3), docKey: `${id}@${rev}`, stage: 'Indexed', mode: d.aiConfig?.retrieval ?? 'Keyword (demo)', chunks: doc.chunks.length, at: nowISO(), by: user.id, note: 'Keyword index (demo); no embedding provider configured' });
          for (const m of d.assetModels.filter((mm) => doc.modelIds?.includes(mm.id))) if (!m.docIds.includes(id)) m.docIds.push(id);
          d.automationRuns.push({ id: nextId(d, 'RUN'), ruleId: 'AR-15', at: nowISO(), idempotencyKey: `doc:${id}@${rev}`, outcome: 'Executed', detail: `Indexed ${id} rev ${rev}; earlier revision removed from default retrieval; cache invalidated.` });
          audit({ action: 'Document approved for use', entity: 'knowledge', entityId: pv.target.id, detail: `Applies to ${(doc.modelIds ?? doc.assetIds ?? []).join(', ')}`, before: 'Pending review', after: 'Approved' });
          message = `${id} rev ${rev} approved and indexed. Earlier revisions are historical only.`;
        }
        resultRef = pv.target.id;
        break;
      }
      case 'review_meter': {
        const o = d.meterObs.find((x) => x.id === pv.target.id)!;
        const prev = lastAccepted(d, o.assetId, o.meterId);
        if (p.decision === 'Accept as meter replacement') {
          o.quality = 'Corrected'; o.offset = prev ? Math.round((prev.value - o.value) * 10) / 10 : 0; o.reason = String(p.reason); o.reviewedBy = user.id; o.correctionOf = prev?.id;
          const x = d.assets.find((y) => y.id === o.assetId)!;
          if (!x.telemetrySourceId || modelOf(d, x)?.meters.find((m) => m.id === o.meterId)?.source === 'Manual') { if (modelOf(d, x)?.meters.find((m) => m.id === o.meterId)?.primary) { x.meterHours = o.value; x.meterReadAt = o.measuredAt; touch(x); } }
          audit({ action: 'Meter reading accepted as replacement baseline', entity: 'meterObs', entityId: o.id, detail: `${o.assetId}: offset ${o.offset} ${o.unit}; reason ${String(p.reason)}`, before: 'Held for review', after: 'Corrected' });
        } else {
          o.quality = 'Rejected'; o.reason = `${o.reason ?? ''} Rejected on review: ${String(p.reason)}`.trim(); o.reviewedBy = user.id;
          audit({ action: 'Meter reading rejected on review', entity: 'meterObs', entityId: o.id, detail: String(p.reason), before: 'Held for review', after: 'Rejected' });
        }
        for (const r of d.dataReviews.filter((r) => r.kind === 'Meter held' && r.ref === o.id && r.status === 'Open')) { r.status = 'Resolved'; r.resolvedBy = user.id; r.resolution = `${p.decision}: ${String(p.reason)}`; }
        resultRef = o.id;
        message = `${o.id}: ${o.quality}.`;
        break;
      }
      case 'commit_import': {
        const b = d.imports.find((x) => x.id === pv.target.id)!;
        let applied = 0;
        let routed = 0;
        for (const r of b.rows) {
          if ((r.outcome === 'Update' || r.outcome === 'Conflict') && r.decision === 'Apply' && r.matchAssetId) {
            const x = d.assets.find((y) => y.id === r.matchAssetId)!;
            const meter = modelOf(d, x)!.meters.find((m) => m.primary)!;
            const moId = nextId(d, 'MO');
            d.meterObs.push({ id: moId, assetId: x.id, meterId: meter.id, value: r.payload.meterValue!, unit: meter.unit!, measuredAt: r.payload.measuredAt!, receivedAt: nowISO(), source: 'Import', sourceRef: r.eventId, quality: 'Accepted', actorUserId: user.id });
            if (!x.meterReadAt || r.payload.measuredAt! > x.meterReadAt) { x.meterHours = r.payload.meterValue!; x.meterReadAt = r.payload.measuredAt!; }
            r.result = `Applied ${moId}`;
            applied++;
            if (r.diff.some((dd) => dd.field === 'Site' && !dd.allowed)) {
              const exists = d.dataReviews.some((q) => q.kind === 'Location conflict' && q.ref === r.eventId);
              if (!exists) { r.result += `; location conflict ${review({ kind: 'Location conflict', assetId: x.id, ref: r.eventId, detail: `Source reports ${siteName(d, r.payload.reportedSite)}; confirmed assignment is ${siteName(d, x.siteId)}. Custody unchanged; verify physically or raise a transfer.` })}`; routed++; }
            }
          } else if (['Unmapped', 'Held for review', 'Conflict'].includes(r.outcome) && r.decision !== 'Ignore') {
            const kind: DataReviewItem['kind'] = r.outcome === 'Unmapped' ? 'Unmapped external ID' : r.outcome === 'Conflict' ? 'Location conflict' : 'Meter held';
            const exists = d.dataReviews.some((q) => q.ref === r.eventId || (kind === 'Unmapped external ID' && q.ref === r.externalId && q.status === 'Open'));
            if (!exists) {
              let ref = r.eventId;
              if (r.outcome === 'Held for review' && r.matchAssetId) {
                const x = d.assets.find((y) => y.id === r.matchAssetId)!;
                const meter = modelOf(d, x)!.meters.find((m) => m.primary)!;
                ref = nextId(d, 'MO');
                d.meterObs.push({ id: ref, assetId: x.id, meterId: meter.id, value: r.payload.meterValue!, unit: meter.unit!, measuredAt: r.payload.measuredAt!, receivedAt: nowISO(), source: 'Import', sourceRef: r.eventId, quality: 'Held for review', reason: r.reasons.join(' '), actorUserId: user.id });
              }
              if (kind === 'Unmapped external ID') {
                ref = r.externalId;
                if (!d.mappings.some((m) => m.externalId === r.externalId)) d.mappings.push({ id: nextId(d, 'MAP'), sourceId: b.source, externalId: r.externalId, assetId: null, status: 'Unmapped', fieldAuthority: { meter: 'source', location: 'workflow', ownership: 'local', identity: 'local', availability: 'workflow' }, effectiveFrom: nowISO(), mappingVersion: 0, note: `Seen in ${b.fileName} (${r.payload.model ?? 'model not stated'} at ${siteName(d, r.payload.reportedSite)})` });
              }
              r.result = `Routed ${review({ kind, assetId: r.matchAssetId, ref, detail: `${r.externalId}: ${r.reasons.join(' ')}` })}`;
              routed++;
            } else r.result = 'Already under review';
          } else r.result = r.outcome === 'Already applied' || r.outcome === 'Duplicate in file' ? 'Skipped (idempotent)' : r.decision === 'Ignore' ? 'Ignored by reviewer' : 'Not applied';
        }
        b.status = 'Committed'; b.committedAt = nowISO(); b.committedBy = user.id;
        d.integrations.find((i) => i.id === 'INT-FLEET')!.lastSyncAt = nowISO();
        d.automationRuns.push({ id: nextId(d, 'RUN'), ruleId: 'AR-12', at: nowISO(), idempotencyKey: b.idempotencyKey, outcome: 'Executed', detail: `${b.fileName}: ${applied} applied, ${routed} routed for review.` });
        audit({ action: 'Fleet import committed', entity: 'importBatch', entityId: b.id, detail: `${applied} reading(s) applied, ${routed} routed to review; no custody, site or status change`, before: 'Previewed', after: 'Committed' });
        resultRef = b.id;
        message = `${b.id}: ${applied} reading(s) applied, ${routed} routed to Data Exceptions.`;
        break;
      }
      case 'confirm_mapping': {
        const m = d.mappings.find((x) => x.id === pv.target.id)!;
        const x = d.assets.find((y) => y.id === p.assetId)!;
        m.assetId = x.id; m.status = 'Confirmed'; m.mappingVersion++; m.effectiveFrom = nowISO(); m.candidateAssetId = undefined;
        x.telemetrySourceId = m.externalId;
        touch(x);
        for (const r of d.dataReviews.filter((r) => r.kind === 'Unmapped external ID' && r.ref === m.externalId && r.status === 'Open')) { r.status = 'Resolved'; r.resolvedBy = user.id; r.resolution = `Mapped to ${x.id}`; }
        audit({ action: 'Fleet mapping confirmed', entity: 'mapping', entityId: m.id, detail: `${m.externalId} → ${x.id}`, before: 'Unmapped', after: 'Confirmed' });
        resultRef = m.id;
        message = `${m.externalId} mapped to ${x.id}. Telemetry will update meters only.`;
        break;
      }
    }
    const x = d.previews.find((y) => y.id === pv.id)!;
    x.status = 'Executed';
    x.resultRef = resultRef;
    d.idempotency[`preview:${pv.id}`] = { at: nowISO(), resultRef };
    return { previewId: pv.id, actionType: pv.actionType, resultRef, message, auditIds: ids, replayed: false };
  });
}

// ======================= Direct services =======================
function requirePerm(user: User, perm: Permission) {
  if (!can(user.role, perm)) throw new ActionError('unauthorized', `${ROLES[user.role].label} cannot do this. Requires ${roleLabels(perm)}.`);
}
function guardAsset(db: DB, user: User, assetId: ID): Asset {
  const a = db.assets.find((x) => x.id === assetId);
  if (!a) throw new ActionError('not_found', `Asset ${assetId} not found.`);
  if (!inScope(user, db, a.siteId) || user.role === 'customer') throw new ActionError('unauthorized', `Asset ${assetId} is outside your authorized scope.`);
  return a;
}

// ---------- meter observations (S07) ----------
export interface MeterInput { assetId: ID; meterId: ID; value: number; unit: string; measuredAt: string; source?: MeterObservation['source']; sourceRef?: string }
export type MeterOutcome = { outcome: 'Accepted' | 'Accepted (cross-check)' | 'Held for review' | 'Rejected'; id: ID; reasons: string[] } | { outcome: 'Duplicate'; id: ID; reasons: string[] };

export function validateMeter(db: DB, a: Asset, m: MeterInput): { outcome: MeterOutcome['outcome']; reasons: string[]; dupId?: ID } {
  const model = modelOf(db, a);
  const meter = model?.meters.find((x) => x.id === m.meterId);
  const reasons: string[] = [];
  if (!meter) return { outcome: 'Rejected', reasons: [`Meter ${m.meterId} is not configured for ${a.id}.`] };
  if (meter.unit == null) return { outcome: 'Rejected', reasons: ['This equipment is calendar-only: no meter reading applies.'] };
  if (m.unit !== meter.unit) return { outcome: 'Rejected', reasons: [`Unit ${m.unit || '—'} does not match the ${meter.label.toLowerCase()} unit (${meter.unit}).`] };
  if (typeof m.value !== 'number' || !isFinite(m.value)) return { outcome: 'Rejected', reasons: ['Value is not a number.'] };
  if (m.value < 0) return { outcome: 'Rejected', reasons: ['Negative readings are invalid.'] };
  if (isNaN(Date.parse(m.measuredAt))) return { outcome: 'Rejected', reasons: ['Reading time is missing or invalid.'] };
  if (ms(m.measuredAt) > nowMs() + 5 * MIN) return { outcome: 'Rejected', reasons: ['Reading time is in the future.'] };
  const dup = db.meterObs.find((o) => o.assetId === a.id && o.meterId === meter.id && ((m.sourceRef && o.sourceRef === m.sourceRef) || (o.value === m.value && o.measuredAt === new Date(m.measuredAt).toISOString())));
  if (dup) return { outcome: 'Duplicate', reasons: [`Same reading already recorded as ${dup.id} (${dup.quality}).`], dupId: dup.id };
  const prev = lastAccepted(db, a.id, meter.id);
  if (prev) {
    if (ms(m.measuredAt) < ms(prev.measuredAt)) reasons.push(`Reading time is earlier than the last accepted reading ${prev.id} (${fmtDateTime(prev.measuredAt)}).`);
    if (m.value < prev.value) reasons.push(`Rollback: ${Math.round((prev.value - m.value) * 10) / 10} ${meter.unit} lower than the last accepted reading ${prev.value} ${meter.unit} (${prev.id}). A meter replacement or reset needs a reviewed correction.`);
    const hours = Math.max(0.25, (ms(m.measuredAt) - ms(prev.measuredAt)) / HOUR);
    if (meter.maxRatePerHour && m.value - prev.value > meter.maxRatePerHour * hours + 1) reasons.push(`Implausible increase: +${Math.round((m.value - prev.value) * 10) / 10} ${meter.unit} in ${Math.round(hours * 10) / 10} h exceeds ${meter.maxRatePerHour} ${meter.unit}/h.`);
  }
  if (reasons.length) return { outcome: 'Held for review', reasons };
  const crossCheck = meter.source === 'Fleet telemetry' && (m.source ?? 'Manual') === 'Manual' && !!a.telemetrySourceId;
  return { outcome: crossCheck ? 'Accepted (cross-check)' : 'Accepted', reasons: crossCheck ? ['Recorded as a manual cross-check. It does not overwrite the authoritative telemetry value.'] : [] };
}

export function submitMeterObservation(user: User, m: MeterInput, via: AuditEntry['via'] = 'UI'): MeterOutcome {
  requirePerm(user, 'meter.submit');
  const db = store.get();
  const a = guardAsset(db, user, m.assetId);
  if (a.lifecycle !== 'Active') throw new ActionError('validation', `${a.id} is ${a.lifecycle}; readings are recorded only for active equipment.`);
  const v = validateMeter(db, a, m);
  if (v.outcome === 'Duplicate') {
    store.meta(user, via, (_d, audit) => audit({ action: 'Duplicate meter reading ignored', entity: 'asset', entityId: a.id, detail: v.reasons.join(' '), outcome: 'success' }));
    return { outcome: 'Duplicate', id: v.dupId!, reasons: v.reasons };
  }
  return store.transact(user, via, (d, audit) => {
    const x = d.assets.find((y) => y.id === a.id)!;
    const meter = modelOf(d, x)?.meters.find((y) => y.id === m.meterId);
    const id = nextId(d, 'MO');
    const quality: MeterObservation['quality'] = v.outcome as MeterObservation['quality'];
    d.meterObs.push({ id, assetId: x.id, meterId: m.meterId, value: m.value, unit: (meter?.unit ?? m.unit) as MeterObservation['unit'], measuredAt: new Date(Date.parse(m.measuredAt) || nowMs()).toISOString(), receivedAt: nowISO(),
      source: m.source ?? 'Manual', sourceRef: m.sourceRef, quality, reason: v.reasons.join(' ') || undefined, actorUserId: user.id });
    if (quality === 'Accepted' && meter?.primary) { x.meterHours = m.value; x.meterReadAt = new Date(m.measuredAt).toISOString(); x.version++; }
    if (quality === 'Held for review') {
      const dq = nextId(d, 'DQ');
      d.dataReviews.push({ id: dq, kind: 'Meter held', assetId: x.id, ref: id, detail: v.reasons.join(' '), status: 'Open', createdAt: nowISO() });
      d.notifications.push({ id: nextId(d, 'N'), at: nowISO(), toRole: 'maint_manager', title: `Meter reading held: ${x.id}`, body: v.reasons.join(' '), severity: 'warning', link: { kind: 'asset', id: x.id }, ruleId: 'AR-11', read: false, dedupeKey: `meter:${id}` });
    }
    d.automationRuns.push({ id: nextId(d, 'RUN'), ruleId: 'AR-11', at: nowISO(), idempotencyKey: `${m.source ?? 'Manual'}:${m.sourceRef ?? id}`, outcome: quality === 'Rejected' ? 'Failed' : quality === 'Held for review' ? 'Awaiting approval' : 'Executed', detail: `${x.id} ${m.value} ${m.unit}: ${quality}${v.reasons.length ? ` (${v.reasons.join(' ')})` : ''}` });
    audit({ action: `Meter reading ${quality.toLowerCase()}`, entity: 'meterObs', entityId: id, detail: `${x.id} ${meter?.label ?? m.meterId} ${m.value} ${m.unit} at ${fmtDateTime(m.measuredAt)}${v.reasons.length ? `. ${v.reasons.join(' ')}` : ''}`, outcome: quality === 'Rejected' ? 'rejected' : 'success' });
    return { outcome: v.outcome as 'Accepted', id, reasons: v.reasons };
  });
}

// ---------- fleet import preview (S08): no mutation of operational data ----------
export function previewFleetImport(user: User, via: AuditEntry['via'] = 'UI'): ImportBatch {
  requirePerm(user, 'import.preview');
  const db = store.get();
  const rows = fleetFileRows(db);
  const seen = new Set<string>();
  const out: ImportRow[] = rows.map((r, i) => {
    const row: ImportRow = { rowNo: i + 1, eventId: r.eventId, externalId: r.externalId, payload: { meterValue: r.meterValue, meterUnit: r.meterUnit, measuredAt: r.measuredAt, reportedSite: r.reportedSite, reportedZone: r.reportedZone, model: r.model },
      outcome: 'Update', diff: [], reasons: [], decision: 'Apply' };
    if (seen.has(r.eventId)) { row.outcome = 'Duplicate in file'; row.reasons.push(`Event ${r.eventId} appears earlier in this file.`); row.decision = 'Ignore'; return row; }
    seen.add(r.eventId);
    const map = db.mappings.find((m) => m.externalId === r.externalId && m.status === 'Confirmed');
    const a = map ? db.assets.find((x) => x.id === map.assetId) : undefined;
    if (!a) {
      const cand = db.mappings.find((m) => m.externalId === r.externalId)?.candidateAssetId;
      row.outcome = 'Unmapped'; row.candidateAssetId = cand; row.decision = 'Hold for review';
      row.reasons.push(`No confirmed mapping for ${r.externalId}. Not matched automatically${r.model ? ` (reported model ${r.model})` : ''}.`);
      const open = db.dataReviews.find((q) => q.kind === 'Unmapped external ID' && q.ref === r.externalId && q.status === 'Open');
      if (open) row.reasons.push(`Already under review (${open.id}).`);
      return row;
    }
    row.matchAssetId = a.id;
    if (!inScope(user, db, a.siteId)) { row.outcome = 'Invalid'; row.reasons.push('Matched asset is outside your scope.'); row.decision = 'Ignore'; return row; }
    const prior = db.meterObs.find((o) => o.sourceRef === r.eventId);
    if (prior) { row.outcome = 'Already applied'; row.reasons.push(`Event already recorded as ${prior.id} (${prior.quality}). Re-import is idempotent.`); row.decision = 'Ignore'; return row; }
    const meter = modelOf(db, a)?.meters.find((m) => m.primary);
    const v = validateMeter(db, a, { assetId: a.id, meterId: meter?.id ?? '', value: r.meterValue ?? NaN, unit: r.meterUnit ?? '', measuredAt: r.measuredAt, source: 'Import', sourceRef: r.eventId });
    if (v.outcome === 'Rejected') { row.outcome = 'Invalid'; row.reasons.push(...v.reasons); row.decision = 'Ignore'; return row; }
    if (v.outcome === 'Held for review') { row.outcome = 'Held for review'; row.reasons.push(...v.reasons); row.decision = 'Hold for review'; return row; }
    row.diff.push({ field: meter?.label ?? 'Meter', from: `${a.meterHours ?? '—'} ${meter?.unit ?? ''}`, to: `${r.meterValue} ${meter?.unit ?? ''}`, authority: 'source', allowed: true });
    if (r.reportedSite && r.reportedSite !== a.siteId) {
      row.outcome = 'Conflict';
      row.diff.push({ field: 'Site', from: siteName(db, a.siteId), to: siteName(db, r.reportedSite), authority: 'workflow', allowed: false, note: 'Reported location conflicts with the confirmed assignment. Custody never changes from a fleet event.' });
      row.reasons.push(`Reported at ${siteName(db, r.reportedSite)} but assigned to ${siteName(db, a.siteId)}. Meter applied; location routed for review.`);
    } else if (r.reportedZone && r.reportedZone !== a.zone) {
      row.diff.push({ field: 'Zone', from: a.zone, to: r.reportedZone, authority: 'workflow', allowed: false, note: 'Reported position only; assignment unchanged.' });
    }
    if (telemetryStatus(db, a) === 'Stale') row.reasons.push('Restores freshness for a stale source.');
    return row;
  });
  return store.meta(user, via, (d, audit) => {
    const id = nextId(d, 'IMP');
    const b: ImportBatch = { id, source: 'fleet-gateway-mock', fileName: FLEET_FILE_NAME, createdAt: nowISO(), createdBy: user.id, status: 'Previewed', rows: out, dataVersion: d.dataVersion, idempotencyKey: `import:${FLEET_FILE_NAME}` };
    for (const old of d.imports.filter((x) => x.status === 'Previewed' && x.createdBy === user.id)) old.status = 'Cancelled';
    d.imports.push(b);
    audit({ action: 'Fleet import previewed', entity: 'importBatch', entityId: id, detail: `${out.length} rows: ${out.filter((r) => r.outcome === 'Update' || r.outcome === 'Conflict').length} to update, ${out.filter((r) => !['Update', 'Conflict'].includes(r.outcome)).length} not applied. No data changed.`, outcome: 'success' });
    return b;
  });
}
export function setImportDecision(user: User, batchId: ID, rowNo: number, decision: ImportRow['decision']) {
  requirePerm(user, 'import.preview');
  store.meta(user, 'UI', (d) => {
    const b = d.imports.find((x) => x.id === batchId);
    const r = b?.rows.find((x) => x.rowNo === rowNo);
    if (!b || !r || b.status !== 'Previewed') throw new ActionError('validation', 'Import preview is no longer open.');
    if (decision === 'Apply' && !['Update', 'Conflict'].includes(r.outcome)) throw new ActionError('validation', `Row ${rowNo} has no fields that may be applied.`);
    r.decision = decision;
  });
}
export function cancelImport(user: User, batchId: ID) {
  store.meta(user, 'UI', (d, audit) => { const b = d.imports.find((x) => x.id === batchId); if (b && b.status === 'Previewed') { b.status = 'Cancelled'; audit({ action: 'Fleet import preview cancelled', entity: 'importBatch', entityId: b.id, detail: 'No data changed', outcome: 'success' }); } });
}

// ---------- documents (S06) ----------
export function submitDocumentForReview(user: User, input: { id: string; revision: string; title: string; docType: KnowledgeDoc['docType']; modelIds: ID[]; fileName: string; sizeKb: number; chunks: [string, string][]; language?: 'en' | 'ar'; extra?: Partial<KnowledgeDoc> }, via: AuditEntry['via'] = 'UI'): KnowledgeDoc {
  requirePerm(user, 'document.submit');
  const db = store.get();
  if (!/\.(pdf|docx|txt|md)$/i.test(input.fileName)) throw new ActionError('validation', 'Unsupported file type. Use PDF, DOCX, TXT or MD.');
  if (input.sizeKb > 20_000) throw new ActionError('validation', 'File is larger than the 20 MB demo limit.');
  if (db.knowledge.some((k) => k.id === input.id && k.revision === input.revision)) throw new ActionError('duplicate_action', `${input.id} rev ${input.revision} already exists. Revisions are never overwritten.`);
  const current = db.knowledge.find((k) => k.id === input.id && k.status === 'Approved (demo)');
  return store.transact(user, via, (d, audit) => {
    const doc: KnowledgeDoc = {
      id: input.id, title: input.title, category: 'Technical reference', docType: input.docType, modelIds: input.modelIds, revision: input.revision, status: 'Pending review',
      effectiveFrom: nowISO(), appliesTo: [...new Set(input.modelIds.map((m) => d.assetModels.find((x) => x.id === m)?.categoryId).filter(Boolean))] as KnowledgeDoc['appliesTo'],
      audience: current?.audience ?? ['ops_manager', 'maint_manager', 'supervisor', 'planner', 'technician', 'storekeeper', 'quality', 'admin'], source: 'Synthetic demo upload (not OEM material)', synthetic: true,
      language: input.language ?? 'en', indexStatus: 'Not indexed', owner: 'Maintenance engineering (demo)', fileRef: `demo://uploads/${input.fileName}`, submittedBy: user.id,
      chunks: input.chunks.map(([heading, text], i) => ({ id: `${input.id}@${input.revision}#${i + 1}`, heading, text })),
      ...input.extra,
    };
    d.knowledge.push(doc);
    d.notifications.push({ id: nextId(d, 'N'), at: nowISO(), toRole: 'maint_manager', title: `Document awaiting review: ${input.id} rev ${input.revision}`, body: `${input.title}. ${current ? `Would supersede rev ${current.revision}.` : 'New document.'}`, severity: 'info', link: { kind: 'knowledge', id: `${input.id}@${input.revision}` }, read: false, dedupeKey: `docreview:${input.id}@${input.revision}` });
    audit({ action: 'Document submitted for review', entity: 'knowledge', entityId: `${input.id}@${input.revision}`, detail: `${input.fileName} (${input.sizeKb} KB); file type and size checked; content not executed; not indexed until approved`, before: 'none', after: 'Pending review', outcome: 'success' });
    return doc;
  });
}
export const uploadFixture = () => DOC_UPLOAD_FIXTURE;

// ---------- technician observation drafts (S05) ----------
export function recordObservation(user: User, assetId: ID, kind: 'Observation' | 'Breakdown report draft', note: string, attachments: string[] = []) {
  requirePerm(user, 'observation.record');
  const db = store.get();
  const a = guardAsset(db, user, assetId);
  if (note.trim().length < 5) throw new ActionError('validation', 'Describe what you observed (5+ characters).');
  return store.transact(user, 'UI', (d, audit) => {
    const id = nextId(d, 'OBS');
    d.observations.push({ id, assetId: a.id, kind, note: note.trim(), attachments, status: 'Draft (awaiting review)', createdBy: user.id, createdAt: nowISO() });
    d.dataReviews.push({ id: nextId(d, 'DQ'), kind: 'Observation draft', assetId: a.id, ref: id, detail: `${kind} by ${user.name}: ${note.trim()}`, status: 'Open', createdAt: nowISO() });
    d.notifications.push({ id: nextId(d, 'N'), at: nowISO(), toRole: 'supervisor', toSiteId: a.siteId, title: `${kind}: ${a.id}`, body: `${user.name}: ${note.trim()}`, severity: kind === 'Breakdown report draft' ? 'warning' : 'info', link: { kind: 'asset', id: a.id }, read: false, dedupeKey: `obs:${id}` });
    audit({ action: `${kind} recorded`, entity: 'observation', entityId: id, detail: `${a.id}: ${note.trim()}${attachments.length ? ` (${attachments.length} draft attachment(s), not uploaded)` : ''}. No status change.`, outcome: 'success' });
    return id;
  });
}

// ---------- lookup (S05): QR token or code, permission-checked, no leakage ----------
export type LookupResult = { ok: true; asset: Asset } | { ok: false; code: 'not_found' | 'unauthorized'; message: string };
export function lookupAsset(user: User, input: string): LookupResult {
  const db = store.get();
  const v = input.trim();
  const a = db.assets.find((x) => x.qrToken === v || normalizeCode(x.id) === normalizeCode(v));
  const deny = (code: 'not_found' | 'unauthorized', message: string): LookupResult => {
    store.meta(user, 'UI', (_d, audit) => audit({ action: 'Asset lookup denied', entity: 'asset', entityId: code === 'unauthorized' ? '(withheld)' : v.slice(0, 24), detail: message, outcome: 'rejected' }));
    return { ok: false, code, message };
  };
  if (!can(user.role, 'asset.lookup')) return deny('unauthorized', 'Access denied. This code cannot be opened with your account.');
  if (!a) return deny('not_found', 'No equipment matches this code.');
  if (!inScope(user, db, a.siteId)) return deny('unauthorized', 'Access denied. This equipment is outside your authorized scope.');
  if (a.lifecycle === 'Retired') return { ok: true, asset: a };
  return { ok: true, asset: a };
}

export { applicableDocIds };

// ---------- data review resolution (location conflicts, duplicates, model checks, observation drafts) ----------
export function resolveDataReview(user: User, id: ID, outcome: 'Resolved' | 'Ignored', resolution: string) {
  const db = store.get();
  const r = db.dataReviews.find((x) => x.id === id);
  if (!r) throw new ActionError('not_found', `Review item ${id} not found.`);
  const a = r.assetId ? db.assets.find((x) => x.id === r.assetId) : undefined;
  const perm: Permission = r.kind === 'Observation draft' || r.kind === 'Location conflict' ? 'asset.edit' : 'asset.editIdentity';
  requirePerm(user, perm);
  if (a && !inScope(user, db, a.siteId)) throw new ActionError('unauthorized', `${a.id} is outside your site scope.`);
  if (r.status !== 'Open') throw new ActionError('validation', `${id} is already ${r.status.toLowerCase()}.`);
  if (['Meter held', 'Unmapped external ID'].includes(r.kind)) throw new ActionError('validation', `${r.kind} items are resolved through their governed review (meter review or mapping confirmation).`);
  if (resolution.trim().length < 5) throw new ActionError('validation', 'Record how this was resolved (5+ characters).');
  store.transact(user, 'UI', (d, audit) => {
    const x = d.dataReviews.find((y) => y.id === id)!;
    x.status = outcome; x.resolvedBy = user.id; x.resolution = resolution.trim();
    if (x.kind === 'Observation draft') { const o = d.observations.find((y) => y.id === x.ref); if (o) o.status = 'Reviewed'; }
    if (x.kind === 'Serial duplicate' && x.assetId) { const y = d.assets.find((z) => z.id === x.assetId); if (y) y.reviewFlags = (y.reviewFlags ?? []).filter((f) => !/serial duplicate/i.test(f)); }
    if (x.kind === 'Model mapping uncertain' && x.assetId) { const y = d.assets.find((z) => z.id === x.assetId); if (y) y.reviewFlags = (y.reviewFlags ?? []).filter((f) => !/Model mapping/i.test(f)); }
    audit({ action: `Data review ${outcome.toLowerCase()}: ${x.kind}`, entity: 'dataReview', entityId: x.id, detail: `${x.assetId ?? x.ref ?? ''}: ${resolution.trim()}. Records unchanged unless a governed action follows.`, before: 'Open', after: outcome, outcome: 'success' });
  });
}
