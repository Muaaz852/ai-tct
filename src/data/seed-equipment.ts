/**
 * M02 seed extension: equipment models, meter definitions and observations,
 * external fleet mappings, effective-dated assignments, model-level documents
 * and the demonstration fixtures (sample fleet file, registration documents).
 *
 * It EXTENDS the M01 snapshot. The 40 active assets, their IDs, sites and
 * availability are unchanged (M02 §11). All records are fictional.
 */
import { DAY, HOUR, rel } from '../domain/clock';
import type {
  Asset, AssetAssignment, AssetExternalMapping, AssetModel, DataReviewItem, DB, EquipmentTypeId, KnowledgeDoc, MeterObservation,
} from '../domain/types';

export const ZONES: Record<string, string[]> = {
  'S-A': ['Workshop A1', 'Apron A-North', 'Apron A-South', 'GSE park A'],
  'S-B': ['Workshop B1', 'Apron B-East', 'GSE park B'],
  'S-C': ['Workshop C1', 'Cargo apron C', 'GSE park C'],
};

const ENG = (rate = 1.05) => ({ id: 'MTR-ENG', type: 'engine_hours' as const, label: 'Engine hours', unit: 'h' as const, source: 'Fleet telemetry' as const, primary: true, maxRatePerHour: rate });
export const ASSET_MODELS: AssetModel[] = [
  { id: 'MDL-GPU-90', categoryId: 'GPU', manufacturer: 'Demo OEM Alpha', model: 'GPU-90 (placeholder)', powerType: 'Diesel', meters: [ENG()], pmPolicyId: 'PM-GPU-A',
    docIds: ['KB-GPU-101', 'KB-GPU-102', 'KB-GPU-190'], attributes: ['Output rating (from approved document only)', 'Cable reel length'], mappingStatus: 'Confirmed', version: 3, status: 'Approved' },
  { id: 'MDL-BTT-25E', categoryId: 'BTT', manufacturer: 'Demo OEM Bravo', model: 'BT-25E (placeholder)', powerType: 'Electric',
    meters: [{ id: 'MTR-OPH', type: 'operating_hours', label: 'Operating hours', unit: 'h', source: 'Fleet telemetry', primary: true, maxRatePerHour: 1.05 },
      { id: 'MTR-KM', type: 'odometer_km', label: 'Odometer', unit: 'km', source: 'Manual', primary: false, maxRatePerHour: 30 }],
    pmPolicyId: 'PM-BTT-B', docIds: ['KB-BTT-201'], attributes: ['Battery capacity (from approved document only)', 'Towing capacity'], mappingStatus: 'Confirmed', version: 2, status: 'Approved' },
  { id: 'MDL-BLT-8', categoryId: 'BLT', manufacturer: 'Demo OEM Charlie', model: 'BL-8 (placeholder)', powerType: 'Diesel', meters: [ENG()], pmPolicyId: 'PM-BLT-A',
    docIds: ['KB-BLT-401'], attributes: ['Conveyor length', 'Max belt load (from approved document only)'], mappingStatus: 'Confirmed', version: 2, status: 'Approved' },
  { id: 'MDL-PBT-120', categoryId: 'PBT', manufacturer: 'Demo OEM Delta', model: 'PB-120 conventional (placeholder)', powerType: 'Diesel', meters: [ENG()], pmPolicyId: 'PM-PBT-A',
    docIds: [], attributes: ['Drawbar pull (from approved document only)', 'Tow bar type'], mappingStatus: 'Confirmed', version: 1, status: 'Approved' },
  { id: 'MDL-PST-40', categoryId: 'PST', manufacturer: 'Demo OEM Echo', model: 'PS-40 self-propelled (placeholder)', powerType: 'Diesel', meters: [ENG()], pmPolicyId: 'PM-PST-B',
    docIds: [], attributes: ['Platform height range', 'Canopy'], mappingStatus: 'Confirmed', version: 1, status: 'Approved' },
  { id: 'MDL-PST-T', categoryId: 'PST', manufacturer: 'Demo OEM Echo', model: 'PS-20T towable (placeholder)', powerType: 'Non-powered',
    meters: [{ id: 'MTR-CAL', type: 'calendar', label: 'Calendar only (no meter)', unit: null, source: 'Not applicable', primary: true }],
    pmPolicyId: 'PM-PST-B', docIds: [], attributes: ['Platform height range', 'Tow eye'], mappingStatus: 'Confirmed', version: 1, status: 'Approved',
    note: 'Non-powered: calendar-based maintenance only. No engine-hour meter and no telemetry.' },
  { id: 'MDL-ACU-60', categoryId: 'ACU', manufacturer: 'Demo OEM Foxtrot', model: 'AC-60 (placeholder)', powerType: 'Diesel', meters: [ENG()], pmPolicyId: 'PM-ACU-A',
    docIds: [], attributes: ['Cooling capacity (from approved document only)', 'Hose diameter'], mappingStatus: 'Confirmed', version: 1, status: 'Approved' },
  { id: 'MDL-DLY-4', categoryId: 'DLY', manufacturer: 'Demo OEM Golf', model: 'DL-4 baggage dolly (placeholder)', powerType: 'Non-powered',
    meters: [{ id: 'MTR-CAL', type: 'calendar', label: 'Calendar only (no meter)', unit: null, source: 'Not applicable', primary: true }],
    docIds: [], attributes: ['Deck size', 'Brake type'], mappingStatus: 'Confirmed', version: 1, status: 'Approved', note: 'Library entry only: no dollies in the demo fleet yet.' },
  { id: 'MDL-PBT-TBL', categoryId: 'PBT', manufacturer: 'Demo OEM Delta', model: 'PB-TL towbarless (placeholder)', powerType: 'Unknown', meters: [],
    docIds: [], attributes: [], mappingStatus: 'Uncertain', version: 1, status: 'Pending review', note: 'Draft model record: power type and meters not yet confirmed from an approved source. No assets may use it until approved.' },
];

/** Model per asset; two passenger steps are towable (non-powered). */
export function modelFor(id: string, typeId: EquipmentTypeId): string {
  if (id === 'PST-302' || id === 'PST-305') return 'MDL-PST-T';
  return ({ GPU: 'MDL-GPU-90', BTT: 'MDL-BTT-25E', BLT: 'MDL-BLT-8', PBT: 'MDL-PBT-120', PST: 'MDL-PST-40', ACU: 'MDL-ACU-60', DLY: 'MDL-DLY-4' } as const)[typeId];
}
export const PASSIVE = new Set(['PST-302', 'PST-305']);
export const UNMAPPED_POWERED = 'PBT-406'; // powered asset without a confirmed fleet mapping (manual readings only)

/** Deterministic, opaque QR token (no serial, customer or site data). */
export function qrTokenFor(uuid: string): string {
  let h = 2166136261;
  for (const c of uuid) { h ^= c.charCodeAt(0); h = Math.imul(h, 16777619) >>> 0; }
  return `q${h.toString(36)}${uuid.slice(-4)}`;
}
export function uuidFor(n: number): string {
  const hex = (x: number, w: number) => (x >>> 0).toString(16).padStart(w, '0').slice(-w);
  const a = Math.imul(n + 7, 2654435761) >>> 0;
  const b = Math.imul(n + 13, 40503) >>> 0;
  return `${hex(a, 8)}-${hex(b, 4)}-4${hex(a >> 4, 3)}-a${hex(b >> 2, 3)}-${hex(a ^ b, 8)}${hex(n, 4)}`;
}

/** Fill the M02 fields for an asset produced by the M01 seed builder. */
export function assetExtras(a: Pick<Asset, 'id' | 'typeId' | 'siteId' | 'customerId' | 'ownership' | 'availability' | 'year'>, i: number, customerName?: string) {
  const zones = ZONES[a.siteId];
  const zone = ['Breakdown', 'Maintenance', 'Awaiting Authorized Release'].includes(a.availability) ? zones[0] : a.availability === 'In Use' ? zones[1] : zones[zones.length - 1];
  const uuid = uuidFor(i + 1);
  const onboarded = Date.UTC(a.year, 2 + (i % 8), 1 + (i % 20), 6);
  const warrantyEnd = a.id === 'GPU-024' ? rel(20 * 24) : a.id === 'BLT-208' ? rel(12 * 24) : a.year >= 2023 ? new Date(onboarded + 3 * 365 * DAY).toISOString() : undefined;
  return {
    uuid, modelId: modelFor(a.id, a.typeId), zone,
    custodian: zone.startsWith('Workshop') ? `${zone} supervisor` : customerName ? `${customerName} (operator)` : 'TCT GSE pool controller',
    ownerOrg: a.ownership === 'Customer owned' && customerName ? customerName : 'TCT (demo organization)',
    onboardedAt: new Date(onboarded).toISOString(), warrantyEnd, tags: [] as string[], qrToken: qrTokenFor(uuid),
  };
}

// ---------------- Knowledge additions (synthetic, not OEM material) ----------------
const ALL_INTERNAL: KnowledgeDoc['audience'] = ['ops_manager', 'maint_manager', 'supervisor', 'planner', 'technician', 'storekeeper', 'quality', 'admin'];
function doc(id: string, revision: string, status: KnowledgeDoc['status'], title: string, docType: KnowledgeDoc['docType'], effectiveDays: number, chunks: [string, string][],
  o: Partial<KnowledgeDoc> = {}): KnowledgeDoc {
  return {
    id, title, category: 'Technical reference', docType, revision, status, effectiveFrom: rel(effectiveDays * 24), appliesTo: o.appliesTo ?? ['ALL'], audience: o.audience ?? ALL_INTERNAL,
    source: 'Synthetic demo record (not TCT or OEM material)', synthetic: true, language: 'en', indexStatus: status === 'Approved (demo)' ? 'Indexed' : status === 'Obsolete' ? 'Removed from index' : 'Not indexed',
    owner: 'Maintenance engineering (demo)', fileRef: `demo://documents/${id}/${revision}.pdf`,
    chunks: chunks.map(([heading, text], i) => ({ id: `${id}@${revision}#${i + 1}`, heading, text })), ...o,
  };
}
export const M02_KNOWLEDGE: KnowledgeDoc[] = [
  doc('KB-GPU-101', 'C', 'Approved (demo)', 'GPU-90 service manual extract (synthetic sample)', 'OEM manual', -80, [
    ['Document status', 'Synthetic sample standing in for a manufacturer manual. It reproduces no manufacturer procedure. Technicians use the authorized manual held by the maintenance organization.'],
    ['Section 4.2 Output voltage alarms (reference only)', 'Section 4.2 of the authorized manual covers review of output voltage alarms. This demo record only notes that the section exists and that repeat output voltage alarms are referred to the site supervisor for review. No steps are reproduced.'],
    ['Section 6 Service intervals (reference only)', 'Service intervals for this model are set by the approved maintenance policy PM-GPU-A (KB-PM-004). This document does not change intervals.'],
  ], { appliesTo: ['GPU'], modelIds: ['MDL-GPU-90'], supersededBy: undefined }),
  doc('KB-GPU-101', 'B', 'Obsolete', 'GPU-90 service manual extract (synthetic sample)', 'OEM manual', -400, [
    ['Section 4.2 Output voltage alarms (reference only)', 'Earlier revision: output voltage alarms were referred to the workshop lead. Superseded by revision C.'],
  ], { appliesTo: ['GPU'], modelIds: ['MDL-GPU-90'], supersededBy: 'KB-GPU-101@C' }),
  doc('KB-GPU-102', '1', 'Approved (demo)', 'Technical bulletin TB-GPU-07: output regulator monitoring (synthetic)', 'Technical bulletin', -45, [
    ['Applicability', 'Applies to GPU-90 units in the demo fleet (serial range DEMO-GPU-*). Synthetic bulletin; not manufacturer guidance.'],
    ['Bulletin note', 'Units with repeated output voltage alarms within 60 days are placed on a supervisor watch list and reviewed against the authorized manual before further repair decisions.'],
  ], { appliesTo: ['GPU'], modelIds: ['MDL-GPU-90'] }),
  doc('KB-GPU-190', '1', 'Approved (demo)', 'GPU-024 warranty claim file (restricted)', 'Warranty document', -30, [
    ['Claim summary', 'Restricted commercial record. Warranty claim WC-0091 for the voltage regulator module is open with the supplier (synthetic). Warranty cover ends within 30 days.'],
  ], { appliesTo: ['GPU'], assetIds: ['GPU-024'], audience: ['ops_manager', 'maint_manager', 'quality'], expiresAt: rel(20 * 24), owner: 'Commercial (demo)' }),
  doc('KB-BTT-201', '1', 'Approved (demo)', 'BT-25E operator manual extract (synthetic)', 'OEM manual', -120, [
    ['Traction battery output voltage display (reference only)', 'The authorized manual describes the battery output voltage display for the BT-25E tractor. This demo record reproduces no procedure.'],
  ], { appliesTo: ['BTT'], modelIds: ['MDL-BTT-25E'] }),
  doc('KB-BLT-401', '2', 'Approved (demo)', 'BL-8 belt loader service manual extract (synthetic)', 'OEM manual', -60, [
    ['Conveyor tracking (reference only)', 'Revision 2. The authorized manual covers conveyor belt tracking checks for the BL-8. No steps are reproduced in this demo record.'],
  ], { appliesTo: ['BLT'], modelIds: ['MDL-BLT-8'] }),
  doc('KB-BLT-401', '1', 'Obsolete', 'BL-8 belt loader service manual extract (synthetic)', 'OEM manual', -500, [
    ['Conveyor tracking (reference only)', 'Revision 1 (superseded).'],
  ], { appliesTo: ['BLT'], modelIds: ['MDL-BLT-8'], supersededBy: 'KB-BLT-401@2' }),
  doc('KB-PBT-301', '1', 'Rejected', 'Tow bar inspection checklist (synthetic)', 'Inspection checklist', -20, [
    ['Checklist', 'Unreviewed checklist text submitted without a stated model.'],
  ], { appliesTo: ['PBT'], reviewNote: 'Rejected: applicability unclear (model not stated). Resubmit with model and source.', reviewedBy: 'U-MM' }),
  doc('KB-PST-501', '1', 'Pending review', 'PS-40 steps inspection checklist (synthetic)', 'Inspection checklist', -2, [
    ['Checklist', 'Draft checklist awaiting review. Not available to the assistant until approved.'],
  ], { appliesTo: ['PST'], modelIds: ['MDL-PST-40'], submittedBy: 'U-SUP-B' }),
];

/** Upload fixture for flow D: a newer BL-8 revision. */
export const DOC_UPLOAD_FIXTURE = {
  id: 'KB-BLT-401', revision: '3', title: 'BL-8 belt loader service manual extract (synthetic)', docType: 'OEM manual' as const, modelIds: ['MDL-BLT-8'],
  fileName: 'BL-8_service_extract_rev3_SYNTHETIC.pdf', sizeKb: 840, language: 'en' as const,
  extracted: { title: 'BL-8 belt loader service manual extract', revision: '3', model: 'BL-8', effective: '2026-12-15' },
  chunks: [['Conveyor tracking (reference only)', 'Revision 3. The authorized manual covers conveyor belt tracking checks for the BL-8, with an updated reference table. No steps are reproduced in this demo record.']] as [string, string][],
};

// ---------------- Registration documents (synthetic fixtures for the Registration Agent) ----------------
export const REGISTRATION_DOCS = [
  { id: 'REGDOC-01', title: 'Commissioning sheet for a new ground power unit (synthetic text record)', lines: [
    'Equipment: Ground power unit', 'Fleet number: GPU-031', 'Manufacturer: Demo OEM Alpha', 'Model: GPU-90', 'Serial no.: DEMO-GPU-1000',
    'Year of build: 2O25 (handwritten)', 'Delivered to: Demo Site A, Workshop A1', 'Fleet gateway ID: FGW-A-7795', 'Owner: TCT (demo organization)'] },
  { id: 'REGDOC-02', title: 'Delivery note with a conflicting fleet number (synthetic text record)', lines: [
    'Equipment: Ground power unit', 'Fleet number: GPU-024', 'Manufacturer: Demo OEM Alpha', 'Model: GPU-90', 'Serial no.: DEMO-GPU-2290',
    'Year of build: 2026', 'Delivered to: Demo Site A', 'Owner: TCT (demo organization)'] },
];

// ---------------- Sample fleet file (flow C) ----------------
export interface FleetFileRow { eventId: string; externalId: string; meterValue?: number; meterUnit?: string; measuredAt: string; reportedSite?: string; reportedZone?: string; model?: string }
export const FLEET_FILE_NAME = 'fleet_export_2026-12-16_SYNTHETIC.csv';
/** Values are anchored to the seeded latest reading so the fixture is reproducible after any commit. */
export function fleetFileRows(db: DB): FleetFileRow[] {
  const m = (id: string) => db.assets.find((a) => a.id === id)!;
  const ext = (id: string) => m(id).telemetrySourceId ?? `FGW-?-${id}`;
  const seedObs = (id: string) => db.meterObs.find((o) => o.assetId === id && (o.sourceRef === `hb-${m(id).telemetrySourceId}-0` || o.sourceRef === 'imp-4990'));
  const base = (id: string) => seedObs(id)?.value ?? 0;
  return [
    { eventId: 'imp-5001', externalId: ext('GPU-018'), meterValue: base('GPU-018') + 0.1, meterUnit: 'h', measuredAt: rel(-0.05), reportedSite: 'S-A', reportedZone: 'Apron A-North' },
    { eventId: 'imp-5002', externalId: ext('BTT-102'), meterValue: base('BTT-102') + 0.3, meterUnit: 'h', measuredAt: rel(-0.1), reportedSite: 'S-B', reportedZone: 'Apron B-East' },
    { eventId: 'imp-5003', externalId: 'FGW-C-8810', meterValue: 312, meterUnit: 'h', measuredAt: rel(-0.7), reportedSite: 'S-C', model: 'GPU-90' },
    { eventId: 'imp-5001', externalId: ext('GPU-018'), meterValue: base('GPU-018') + 0.1, meterUnit: 'h', measuredAt: rel(-0.05), reportedSite: 'S-A', reportedZone: 'Apron A-North' },
    { eventId: 'imp-5004', externalId: ext('GPU-022'), meterValue: base('GPU-022') - 120, meterUnit: 'h', measuredAt: rel(-0.4), reportedSite: 'S-C' },
    { eventId: 'imp-5005', externalId: ext('ACU-501'), meterValue: 15, meterUnit: 'km', measuredAt: rel(-0.4), reportedSite: 'S-A' },
    { eventId: 'imp-5006', externalId: ext('BLT-207'), meterValue: base('BLT-207') + 9, meterUnit: 'h', measuredAt: rel(-0.3), reportedSite: 'S-C' },
    { eventId: 'imp-4990', externalId: ext('GPU-020'), meterValue: base('GPU-020'), meterUnit: 'h', measuredAt: seedObs('GPU-020')?.measuredAt ?? rel(-1), reportedSite: 'S-B' },
  ];
}

// ---------------- Extension applied to the M01 seed ----------------
export function extendWithM02(db: DB): void {
  // Clone shared seed constants so repeated seeding (reset, tests) never accumulates records.
  db.knowledge = [...structuredClone(db.knowledge).map((k) => ({ ...k, docType: k.docType ?? 'Policy', indexStatus: k.indexStatus ?? (k.status === 'Approved (demo)' ? 'Indexed' : 'Removed from index'), language: k.language ?? 'en', owner: k.owner ?? 'Operations excellence (demo)' }) as KnowledgeDoc), ...structuredClone(M02_KNOWLEDGE)];
  db.assetModels = structuredClone(ASSET_MODELS);
  db.equipmentTypes = [...structuredClone(db.equipmentTypes), { id: 'DLY', name: 'Baggage trailer / dolly', meterUnit: 'h' }];
  db.automationRules = structuredClone(db.automationRules);
  db.sites = structuredClone(db.sites); db.customers = structuredClone(db.customers); db.users = structuredClone(db.users); db.parts = structuredClone(db.parts); db.slaPolicies = structuredClone(db.slaPolicies); db.pmPolicies = structuredClone(db.pmPolicies);

  // Data gaps and review flags on specific seeded assets
  const acu502 = db.assets.find((a) => a.id === 'ACU-502')!;
  acu502.serial = '';
  acu502.reviewFlags = ['Serial not recorded at onboarding'];
  const acu505 = db.assets.find((a) => a.id === 'ACU-505')!;
  acu505.reviewFlags = ['Model mapping uncertain: nameplate partly illegible'];
  db.assets.find((a) => a.id === 'GPU-024')!.tags = ['Watch list'];
  db.assets.find((a) => a.id === 'BTT-107')!.tags = ['Watch list'];

  // Mappings
  const mappings: AssetExternalMapping[] = [];
  let mapN = 0;
  const authority = { meter: 'source', location: 'workflow', ownership: 'local', identity: 'local', availability: 'workflow' } as const;
  for (const a of db.assets) {
    if (!a.telemetrySourceId) continue;
    mappings.push({ id: `MAP-${String(++mapN).padStart(4, '0')}`, sourceId: 'fleet-gateway-mock', externalId: a.telemetrySourceId, assetId: a.id,
      status: a.lifecycle === 'Retired' ? 'Retired' : 'Confirmed', fieldAuthority: { ...authority }, effectiveFrom: a.onboardedAt, mappingVersion: 1 });
  }
  mappings.push({ id: `MAP-${String(++mapN).padStart(4, '0')}`, sourceId: 'fleet-gateway-mock', externalId: 'FGW-A-7781', assetId: null, status: 'Unmapped', candidateAssetId: UNMAPPED_POWERED,
    fieldAuthority: { ...authority }, effectiveFrom: rel(-5 * 24), mappingVersion: 0, note: 'Gateway reports a PB-120 unit at Demo Site A. Possible match PBT-406 (same site, category and model) is not confirmed.' });
  db.mappings = mappings;

  // Assignments (effective-dated). GPU-024 moved from Site B to Site A 200 days ago.
  const assignments: AssetAssignment[] = [];
  let asg = 0;
  for (const a of db.assets) {
    if (a.id === 'GPU-024') {
      assignments.push({ id: `ASG-${String(++asg).padStart(4, '0')}`, assetId: a.id, siteId: 'S-B', zone: 'GSE park B', customerId: 'C-01', custodian: 'TCT GSE pool controller', effectiveFrom: a.onboardedAt, effectiveTo: rel(-200 * 24), reason: 'Initial onboarding' });
      assignments.push({ id: `ASG-${String(++asg).padStart(4, '0')}`, assetId: a.id, siteId: a.siteId, zone: 'GSE park A', customerId: a.customerId, custodian: 'TCT GSE pool controller', effectiveFrom: rel(-200 * 24), effectiveTo: a.availabilitySince, requestId: 'TR-H01', approvedBy: 'U-OPS', reason: 'Fleet rebalancing (historic transfer)' });
      assignments.push({ id: `ASG-${String(++asg).padStart(4, '0')}`, assetId: a.id, siteId: a.siteId, zone: a.zone, customerId: a.customerId, custodian: a.custodian, effectiveFrom: a.availabilitySince, reason: 'Moved to workshop after breakdown F-101' });
      continue;
    }
    assignments.push({ id: `ASG-${String(++asg).padStart(4, '0')}`, assetId: a.id, siteId: a.siteId, zone: a.zone, customerId: a.customerId, custodian: a.custodian, effectiveFrom: a.onboardedAt, reason: a.lifecycle === 'Registration Draft' ? 'Proposed at registration (not effective until activation)' : 'Initial onboarding' });
  }
  db.assignments = assignments;

  // Meter observations: weekly accepted history for powered assets; manual-only for the unmapped asset; odometer for tractors.
  const obs: MeterObservation[] = [];
  let mo = 0;
  const push = (o: Omit<MeterObservation, 'id'>) => obs.push({ id: `MO-${String(++mo).padStart(5, '0')}`, ...o });
  db.assets.forEach((a, i) => {
    if (a.meterHours == null || a.meterReadAt == null || a.lifecycle === 'Registration Draft') return;
    const model = db.assetModels.find((m) => m.id === a.modelId)!;
    const meter = model.meters.find((x) => x.primary)!;
    const manual = !a.telemetrySourceId;
    const rate = 0.22 + (i % 6) * 0.05; // engine hours per elapsed hour (synthetic utilization)
    const last = Date.parse(a.meterReadAt);
    for (let k = 6; k >= 0; k--) {
      const at = last - k * 7 * DAY;
      const value = Math.round((a.meterHours - rate * k * 7 * 24) * 10) / 10;
      const ref = a.id === 'GPU-020' && k === 0 ? 'imp-4990' : manual ? `manual-${a.id}-${k}` : `hb-${a.telemetrySourceId}-${k}`;
      push({ assetId: a.id, meterId: meter.id, value, unit: meter.unit!, measuredAt: new Date(at).toISOString(), receivedAt: new Date(at + 4 * 60_000).toISOString(),
        source: manual ? 'Manual' : 'Fleet telemetry', sourceRef: ref, quality: 'Accepted', actorUserId: manual ? 'U-SUP-A' : 'SYSTEM' });
    }
    if (a.typeId === 'BTT') {
      const kmBase = 9000 + i * 517;
      for (let k = 3; k >= 0; k--) push({ assetId: a.id, meterId: 'MTR-KM', value: kmBase - k * 140, unit: 'km', measuredAt: rel(-48 - k * 7 * 24), receivedAt: rel(-47.9 - k * 7 * 24),
        source: 'Manual', sourceRef: `manual-km-${a.id}-${k}`, quality: 'Accepted', actorUserId: 'U-SUP-A' });
    }
  });
  // One earlier suspect manual reading on GPU-021 held for review (seeded review case)
  const g21 = db.assets.find((a) => a.id === 'GPU-021')!;
  push({ assetId: 'GPU-021', meterId: 'MTR-ENG', value: (g21.meterHours ?? 0) - 400, unit: 'h', measuredAt: rel(-30), receivedAt: rel(-29.5), source: 'Manual', sourceRef: 'manual-GPU-021-rollback',
    quality: 'Held for review', reason: 'Rollback: 400 h lower than the last accepted reading. Possible meter replacement; reason not provided.', actorUserId: 'U-SUP-B' });
  db.meterObs = obs;

  const reviews: DataReviewItem[] = [
    { id: 'DQ-001', kind: 'Unmapped external ID', ref: 'FGW-A-7781', assetId: undefined, detail: 'Fleet gateway reports FGW-A-7781 (PB-120 at Demo Site A) with no confirmed asset mapping. Possible match PBT-406 needs human confirmation.', status: 'Open', createdAt: rel(-5 * 24) },
    { id: 'DQ-002', kind: 'Model mapping uncertain', assetId: 'ACU-505', detail: 'Nameplate partly illegible at onboarding. Model AC-60 is assumed; confirm from an approved record.', status: 'Open', createdAt: rel(-60 * 24) },
    { id: 'DQ-003', kind: 'Meter held', assetId: 'GPU-021', ref: obs.at(-1)!.id, detail: 'Manual reading 400 h lower than the last accepted reading (rollback). Held for review.', status: 'Open', createdAt: rel(-29.5) },
  ];
  db.dataReviews = reviews;
  db.transfers = [];
  db.observations = [];
  db.imports = [];

  db.automationRules.push(
    { id: 'AR-10', name: 'Asset registration draft', module: 'M02', trigger: 'Registration confirmed from preview', conditions: 'Required fields, unique code and external ID, scope', action: 'Create Registration Draft (not counted in readiness); flag serial duplicates for review', approver: 'Maintenance Manager activates', enabled: true, idempotency: 'preview:{previewId}', retry: 'None (user retries)' },
    { id: 'AR-11', name: 'Meter observation received', module: 'M02', trigger: 'Manual entry, import row or fleet heartbeat', conditions: 'Mapping, unit, time, plausibility, duplicate check', action: 'Accept, or hold for review with reason; never reset silently', approver: 'Maintenance Manager reviews held readings', enabled: true, idempotency: '{source}:{eventId}', retry: 'Idempotent replay' },
    { id: 'AR-12', name: 'Fleet import reviewed', module: 'M02', trigger: 'Reviewed import committed', conditions: 'Allowed fields only (telemetry); mapping confirmed', action: 'Apply meter readings; route unmapped, conflicts and suspect rows to Data Exceptions', approver: 'Maintenance Manager or Administrator', enabled: true, idempotency: 'import:{file}:{eventId}', retry: 'Idempotent replay' },
    { id: 'AR-13', name: 'Transfer requested', module: 'M02', trigger: 'Transfer proposal submitted', conditions: 'No open job, hold, rental or pending transfer', action: 'Route for approval; on approval record new effective-dated assignment', approver: 'Operations or Maintenance Manager', enabled: true, idempotency: 'transfer:{assetId}:{previewId}', retry: 'None' },
    { id: 'AR-14', name: 'Warranty or document nearing expiry', module: 'M02', trigger: 'Daily check', conditions: 'Approved expiry date within 30 days', action: 'Notify owner in-app; no assumption of replacement', approver: 'None', enabled: true, idempotency: 'expiry:{ref}:{date}', retry: 'Next daily run' },
    { id: 'AR-15', name: 'Document approved', module: 'M02', trigger: 'Authorized review decision', conditions: 'Applicability and revision checked', action: 'Index approved revision; remove superseded revision from retrieval (kept for audit)', approver: 'Maintenance Manager or Quality', enabled: true, idempotency: 'doc:{id}@{rev}', retry: 'None' },
  );
  db.notifications.push(
    { id: 'N-006', at: rel(-1.5), toRole: 'maint_manager', title: 'Warranty ending soon: GPU-024', body: 'Warranty cover for GPU-024 ends in 20 days (approved record KB-GPU-190). No replacement is assumed.', severity: 'info', link: { kind: 'asset', id: 'GPU-024' }, ruleId: 'AR-14', read: false, dedupeKey: 'expiry:GPU-024:2026-12-16' },
    { id: 'N-007', at: rel(-1.5), toRole: 'maint_manager', title: 'Warranty ending soon: BLT-208', body: 'Warranty cover for BLT-208 ends in 12 days. No replacement is assumed.', severity: 'info', link: { kind: 'asset', id: 'BLT-208' }, ruleId: 'AR-14', read: false, dedupeKey: 'expiry:BLT-208:2026-12-16' },
  );
  db.automationRuns.push({ id: 'RUN-0008', ruleId: 'AR-14', at: rel(-1.5), idempotencyKey: 'expiry:2026-12-16', outcome: 'Executed', detail: 'Two warranty expiries within 30 days; owner notified (N-006, N-007).' });
  // Routine service history (synthetic) so every active asset has a last-service date.
  let srn = 0;
  db.assets.filter((a) => a.lifecycle === 'Active' && !db.serviceRecords.some((r) => r.assetId === a.id)).forEach((a, i) => {
    const tech = db.technicians.find((t) => t.siteId === a.siteId && t.skills.includes(a.typeId)) ?? db.technicians.find((t) => t.siteId === a.siteId);
    if (!tech) return;
    const startH = -(20 + ((i * 11) % 70)) * 24 - 30;
    srn += 1;
    db.serviceRecords.push({ id: `SR-R${String(srn).padStart(2, '0')}`, assetId: a.id, siteId: a.siteId, kind: 'Preventive', summary: `Routine ${PASSIVE.has(a.id) ? 'calendar inspection' : 'A-service'} completed (synthetic history).`, startedAt: rel(startH), completedAt: rel(startH + (PASSIVE.has(a.id) ? 2 : 5)), technicianId: tech.id });
  });
  Object.assign(db.counters, { N: 7, RUN: 8, MO: mo, MAP: mapN, ASG: asg, TR: 0, OBS: 0, IMP: 0, DQ: reviews.length });
  void HOUR;
}
