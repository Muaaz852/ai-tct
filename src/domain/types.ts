/**
 * Shared domain model for all 18 modules (master spec §5).
 * Every module reads and writes these entities through the shared store and
 * domain services. Production replaces the store with a .NET API + relational DB
 * implementing the same contracts (see src/data/contracts.ts).
 */

export type ID = string;
export type ISO = string; // ISO-8601 UTC timestamp

// ---------- Organization, people, access ----------
export type RoleId =
  | 'ops_manager'
  | 'maint_manager'
  | 'supervisor'
  | 'planner'
  | 'technician'
  | 'storekeeper'
  | 'quality'
  | 'customer'
  | 'admin'
  | 'auditor';

export interface Site {
  id: ID;
  code: string;
  name: string;
  region: string;
  timezone: 'Asia/Riyadh';
  workshopName: string;
  // M10 site master (optional so M01–M09 fixtures stay valid)
  type?: 'Airport service location (fictional)' | 'Workshop' | 'Other';
  status?: 'Draft' | 'Active' | 'Restricted' | 'Inactive';
  accessStatus?: 'Verified for demo' | 'Unknown' | 'Restricted';
  accessNote?: string;
  calendarId?: ID;
  supervisorId?: ID;
}

export interface Customer {
  id: ID;
  name: string;
  type: 'Airline' | 'Ground handler' | 'Cargo operator' | 'Charter operator';
  siteIds: ID[];
  slaPolicyId: ID;
  contactRole: string;
  // M10 account master
  status?: 'Draft' | 'Active' | 'Suspended' | 'Inactive';
  coordinatorId?: ID;
  source?: string;
  version?: number;
  statusReason?: string;
}

export interface User {
  id: ID;
  name: string;
  role: RoleId;
  siteScope: ID[] | 'all';
  customerScope?: ID; // customer users only
  technicianId?: ID;
  title: string;
  // M18 account lifecycle (demo local accounts; no production identity provider)
  status?: 'Active' | 'Suspended' | 'Revoked';
  authSource?: string;
}

export type ShiftState = 'On shift' | 'Off shift' | 'Leave' | 'Training';

export interface Technician {
  id: ID;
  name: string;
  siteId: ID;
  skills: EquipmentTypeId[];
  grade: 'Technician I' | 'Technician II' | 'Senior Technician' | 'Lead Technician';
  certifications: { name: string; status: 'Valid' | 'Expiring' | 'Expired'; expiresAt: ISO }[];
  shift: ShiftState;
  shiftStart?: ISO;
  shiftEnd?: ISO;
  shiftHoursToday: number; // productive capacity today
}

// ---------- Equipment ----------
export type EquipmentTypeId = 'GPU' | 'BTT' | 'BLT' | 'PST' | 'PBT' | 'ACU' | 'DLY';

export interface EquipmentType {
  id: EquipmentTypeId;
  name: string;
  meterUnit: 'h';
}

// ---------- M02 equipment model, meters, mappings ----------
export type PowerType = 'Diesel' | 'Electric' | 'Non-powered' | 'Unknown';
export type MeterType = 'engine_hours' | 'operating_hours' | 'odometer_km' | 'cycle_count' | 'calendar';
export type MeterUnit = 'h' | 'km' | 'cycles';
export interface MeterDefinition {
  id: ID; // e.g. MTR-ENG
  type: MeterType;
  label: string;
  unit: MeterUnit | null; // null = calendar-only, no reading
  source: 'Fleet telemetry' | 'Manual' | 'Not applicable';
  primary: boolean;
  maxRatePerHour?: number; // plausibility: max increase per elapsed hour
}
export interface AssetModel {
  id: ID; // MDL-...
  categoryId: EquipmentTypeId;
  manufacturer: string; // fictional
  model: string;
  powerType: PowerType;
  meters: MeterDefinition[];
  pmPolicyId?: ID;
  docIds: ID[]; // applicable knowledge doc ids (model-level)
  attributes: string[];
  mappingStatus: 'Confirmed' | 'Uncertain';
  version: number;
  status: 'Approved' | 'Pending review';
  note?: string;
}
export interface AssetExternalMapping {
  id: ID; // MAP-...
  sourceId: string; // fleet-gateway-mock
  externalId: string; // FGW-A-4100
  assetId: ID | null;
  status: 'Confirmed' | 'Unmapped' | 'Pending review' | 'Retired';
  candidateAssetId?: ID; // uncertain suggestion, never auto-confirmed
  fieldAuthority: Record<string, 'local' | 'source' | 'workflow'>;
  effectiveFrom: ISO;
  mappingVersion: number;
  note?: string;
}
export interface AssetAssignment {
  id: ID; // ASG-...
  assetId: ID;
  siteId: ID;
  zone: string;
  customerId?: ID;
  custodian: string;
  effectiveFrom: ISO;
  effectiveTo?: ISO;
  requestId?: ID;
  approvedBy?: ID;
  reason: string;
}
export interface TransferRequest {
  id: ID; // TR-...
  assetId: ID;
  fromSiteId: ID;
  toSiteId: ID;
  toZone: string;
  effectiveAt: ISO;
  reason: string;
  status: 'Awaiting approval' | 'Approved' | 'Rejected';
  requestedBy: ID;
  requestedAt: ISO;
  checks: string[];
  decidedBy?: ID;
  decidedAt?: ISO;
  assignmentId?: ID;
}
export interface MeterObservation {
  id: ID; // MO-...
  assetId: ID;
  meterId: ID;
  value: number;
  unit: MeterUnit;
  measuredAt: ISO;
  receivedAt: ISO;
  source: 'Fleet telemetry' | 'Manual' | 'Import';
  sourceRef?: string; // external event id / import row
  quality: 'Accepted' | 'Accepted (cross-check)' | 'Held for review' | 'Rejected' | 'Corrected';
  reason?: string;
  actorUserId: ID;
  correctionOf?: ID;
  offset?: number; // meter replacement offset preserved for cumulative history
  reviewedBy?: ID;
}
export interface AssetObservation {
  id: ID; // OBS-...
  assetId: ID;
  kind: 'Observation' | 'Breakdown report draft';
  note: string;
  attachments: string[]; // draft placeholders (photo/voice), never auto-uploaded
  status: 'Draft (awaiting review)' | 'Reviewed';
  createdBy: ID;
  createdAt: ISO;
}
export interface ImportRow {
  rowNo: number;
  eventId: string;
  externalId: string;
  payload: { meterValue?: number; meterUnit?: string; measuredAt?: string; reportedSite?: string; reportedZone?: string; model?: string };
  matchAssetId?: ID;
  candidateAssetId?: ID;
  outcome: 'Update' | 'Already applied' | 'Duplicate in file' | 'Unmapped' | 'Held for review' | 'Invalid' | 'Conflict';
  diff: { field: string; from: string; to: string; authority: 'source' | 'local' | 'workflow'; allowed: boolean; note?: string }[];
  reasons: string[];
  decision: 'Apply' | 'Hold for review' | 'Ignore' | 'Create registration draft';
  result?: string;
}
export interface ImportBatch {
  id: ID; // IMP-...
  source: string;
  fileName: string;
  createdAt: ISO;
  createdBy: ID;
  status: 'Previewed' | 'Committed' | 'Cancelled';
  rows: ImportRow[];
  dataVersion: number;
  committedAt?: ISO;
  committedBy?: ID;
  idempotencyKey: string;
}
export interface DataReviewItem {
  id: ID; // DQ-...
  kind: 'Meter held' | 'Unmapped external ID' | 'Location conflict' | 'Serial duplicate' | 'Model mapping uncertain' | 'Observation draft';
  assetId?: ID;
  ref?: string;
  detail: string;
  status: 'Open' | 'Resolved' | 'Ignored';
  createdAt: ISO;
  resolvedBy?: ID;
  resolution?: string;
}

export type Availability = 'Available' | 'In Use' | 'Breakdown' | 'Maintenance' | 'Awaiting Authorized Release';

export type Lifecycle = 'Registration Draft' | 'Active' | 'Inactive' | 'Retired';
export interface Asset {
  id: ID; // e.g. GPU-024, human-readable unique asset code
  uuid: string; // immutable internal identifier
  modelId: ID;
  typeId: EquipmentTypeId;
  manufacturer: string; // fictional
  model: string;
  serial: string;
  year: number;
  siteId: ID;
  customerId?: ID; // operator/customer using or owning it
  ownership: 'TCT owned' | 'Customer owned' | 'Leased to customer' | 'Rental pool';
  rentalRef?: ID;
  lifecycle: Lifecycle;
  availability: Availability;
  availabilitySince: ISO;
  version: number;
  meterHours: number | null; // primary meter, latest authoritative accepted value; null = not applicable
  meterReadAt: ISO | null;
  telemetrySourceId?: string; // confirmed external fleet id (denormalized from mappings)
  ownerOrg: string; // owning organization (TCT demo or customer)
  zone: string;
  custodian: string;
  onboardedAt: ISO;
  warrantyEnd?: ISO;
  description?: string;
  tags: string[];
  qrToken: string; // opaque, non-sensitive lookup token
  registrationNote?: string;
  reviewFlags?: string[];
  createdBy?: ID;
  updatedAt?: ISO;
}

export interface TelemetryEvent {
  id: ID;
  source: string; // e.g. 'fleet-gateway-mock'
  externalId: string; // dedupe key part
  externalAssetRef: string;
  assetId: ID;
  kind: 'fault' | 'meter' | 'location' | 'heartbeat';
  code?: string;
  severity?: 'info' | 'warning' | 'critical';
  message: string;
  occurredAt: ISO;
  receivedAt: ISO;
  synthetic: true;
  // M15: optional measurement payload (raw; never written to accepted meter history by M15)
  signal?: string; value?: number; unit?: string; sequence?: number;
}

// ---------- Faults, work orders, downtime ----------
export type Priority = 'P1' | 'P2' | 'P3' | 'P4';

export interface Fault {
  id: ID;
  assetId: ID;
  siteId: ID;
  source: 'Fleet alert' | 'Operator report' | 'Technician' | 'Customer request' | 'Inspection';
  sourceEventId?: ID;
  symptom: string;
  severity: 'Critical' | 'Major' | 'Minor';
  reportedAt: ISO;
  status: 'Open' | 'Linked to work order' | 'Resolved' | 'Cancelled' | 'Duplicate';
  workOrderId?: ID;
  resolvedAt?: ISO;
  version: number;
  // ---- M03 incident fields (optional for backward compatibility) ----
  channel?: ReportChannel;
  reportIds?: ID[];
  code?: string; // fault code as supplied by the source (not a diagnosis)
  category?: IncidentCategory;
  priority?: IncidentPriority;
  impact?: IncidentImpact;
  customerId?: ID; // snapshot at report time
  zone?: string; // location snapshot
  triagedAt?: ISO;
  triagedBy?: ID;
  ownerUserId?: ID;
  acknowledgedAt?: ISO;
  acknowledgedBy?: ID;
  awaitingInfo?: string[];
  disposition?: { kind: 'Duplicate' | 'False alarm' | 'Cancelled'; reason: string; survivingId?: ID; by: ID; at: ISO };
  closure?: { by: ID; at: ISO; note: string };
  validatedUnavailableAt?: ISO;
}

// ---------------- M03 breakdown & corrective maintenance ----------------
export type ReportChannel = 'Service desk' | 'Customer portal' | 'Technician mobile' | 'Fleet event' | 'Supervisor';
export type IncidentPriority = 'Critical' | 'High' | 'Medium' | 'Low';
export type IncidentImpact = 'Unavailable' | 'Reduced availability' | 'Uncertain' | 'No operational impact';
export type IncidentCategory = 'Electrical output' | 'Drive / traction' | 'Hydraulic' | 'Conveyor' | 'Structural / body' | 'Cooling' | 'Safety equipment' | 'Engine' | 'Other / unclassified';
export type IncidentState = 'Reported' | 'Awaiting Information' | 'Triaged' | 'Awaiting Job / Planning' | 'Work In Progress' | 'Blocked' | 'Awaiting Verification' | 'Resolved' | 'Cancelled / Duplicate';

export interface FaultReport {
  id: ID; // RPT-xxxx
  channel: ReportChannel;
  reporterUserId?: ID;
  reporterName: string;
  contactPreference?: 'In-app' | 'Phone (demo)' | 'Email (demo)';
  assetId?: ID; // only when identified and authorized
  assetText?: string; // as typed or scanned
  siteId?: ID;
  customerId?: ID;
  externalEventId?: ID;
  observedAt: ISO; // as reported (source time)
  receivedAt: ISO; // receiver time
  location?: string;
  statusAsReported?: string; // not authoritative
  symptom: string; // original wording
  category?: IncidentCategory;
  impact: IncidentImpact;
  attachments: { name: string; type: string; sizeKb: number; kind: 'photo' | 'document' | 'voice' }[];
  transcript?: string;
  transcriptSimulated?: boolean;
  aiSuggestion?: { title: string; category?: IncidentCategory; missing: string[]; urgencyHint: string; accepted: boolean };
  requestedAction?: string;
  relatedRef?: string;
  validation: 'Valid' | 'Needs information' | 'Duplicate submit';
  missing: string[];
  incidentId?: ID;
  idempotencyKey: string;
  portal?: PortalRequestMeta; // M11 customer portal request details
}
export type PortalRequestType = 'Equipment issue' | 'Maintenance service' | 'Inspection request' | 'Information or support';
export interface PortalRequestMeta {
  requestType: PortalRequestType; siteId: ID; original?: string; aiDrafted?: boolean; aiEdited?: boolean; linkedWorkOrderIds?: ID[];
  withdrawal?: { requestedAt: ISO; reason: string; status: 'Requested' | 'Approved' | 'Declined'; decidedBy?: ID; decidedAt?: ISO; note?: string };
}

export interface IncidentObservation {
  id: ID; // IO-xxxx
  incidentId: ID;
  observedAt: ISO;
  receivedAt: ISO;
  authorUserId?: ID;
  source: string;
  kind: 'Report' | 'Fleet event' | 'Note' | 'Photo' | 'Voice note' | 'System' | 'Customer update';
  text: string;
  verified: boolean; // approved note vs unverified observation
  visibility: 'internal' | 'customer-visible';
  ref?: RecordRef;
}

export interface FleetIncidentEvent {
  id: ID; // EV-xxxx
  source: string;
  externalId: string;
  externalAssetRef: string;
  assetId?: ID;
  code: string;
  severity: 'info' | 'warning' | 'critical';
  message: string;
  observedAt: ISO;
  receivedAt: ISO;
  payloadRef: string;
  quality: 'Fresh' | 'Stale' | 'Invalid' | 'Out of order';
  result: 'New incident' | 'Duplicate (no-op)' | 'Correlation review' | 'Linked as observation' | 'Unmapped' | 'Rejected' | 'Held';
  reason?: string;
  incidentId?: ID;
  reportId?: ID;
  correlationId?: ID;
}

export interface IncidentCorrelation {
  id: ID; // COR-xxx
  eventId?: ID;
  reportId?: ID;
  candidateIncidentId: ID;
  rationale: string[];
  differences: string[];
  confidence: 'Possible' | 'Low';
  status: 'Review required' | 'Linked as observation' | 'New incident' | 'Rejected' | 'Held';
  decidedBy?: ID;
  decidedAt?: ISO;
  reason?: string;
  resultIncidentId?: ID;
}

export interface TriageDecision {
  id: ID; // TRG-xxx
  incidentId: ID;
  at: ISO;
  by: ID;
  aiProposal?: { priority: IncidentPriority; category: IncidentCategory; impact: IncidentImpact; reasons: string[]; policy: string[] };
  previousPriority?: IncidentPriority;
  priority: IncidentPriority;
  category: IncidentCategory;
  impact: IncidentImpact;
  reason: string;
  policy: string;
  availabilityChange?: string;
}

export interface EscalationRule {
  id: ID; // ESC-R1
  name: string;
  metric: 'acknowledge' | 'triage' | 'owner' | 'job_overdue' | 'review_overdue' | 'stale_data' | 'repeat' | 'no_staff' | 'awaiting_info';
  thresholdHours: number;
  priorities: IncidentPriority[];
  toRole: RoleId;
  policy: string;
  enabled: boolean;
}
export interface IncidentEscalation {
  id: ID; // ESC-xxx
  incidentId: ID;
  ruleId: ID;
  key: string; // unique per incident+rule (no spam)
  triggeredAt: ISO;
  toRole: RoleId;
  reason: string;
  notificationId: ID;
  acknowledgedBy?: ID;
  acknowledgedAt?: ISO;
}

export interface CustomerUpdateDraft {
  id: ID; // CU-xxx
  incidentId: ID;
  channel: 'Email (simulated)' | 'WhatsApp (simulated)' | 'SMS (simulated)' | 'Portal';
  body: string;
  facts: string[];
  excluded: string[];
  status: 'Draft' | 'Approved for simulated preview';
  createdBy: ID;
  createdAt: ISO;
  approvedBy?: ID;
  approvedAt?: ISO;
}

export interface PartsInquiry {
  id: ID; // PI-xxx
  incidentId: ID;
  workOrderId?: ID;
  partId: ID;
  siteId: ID;
  note: string;
  status: 'Draft for stores';
  createdBy: ID;
  createdAt: ISO;
}

export type WOStatus =
  | 'Draft'
  | 'Triaged'
  | 'Assigned'
  | 'In Progress'
  | 'On Hold'
  | 'Completed by Technician'
  | 'Awaiting Review'
  | 'Correction Required'
  | 'Closed'
  | 'Cancelled';

export type WOType = 'Corrective' | 'Preventive' | 'Inspection' | 'Investigation';
export type HoldReason = 'Parts Unavailable' | 'Access' | 'Awaiting customer' | 'Other';

export interface WorkOrder {
  id: ID;
  title: string;
  type: WOType;
  assetId: ID;
  siteId: ID;
  customerId?: ID;
  faultId?: ID;
  pmInstanceId?: ID;
  priority: Priority;
  status: WOStatus;
  holdReason?: HoldReason;
  holdNote?: string;
  createdAt: ISO;
  createdBy: ID;
  dueAt: ISO;
  slaDueAt?: ISO; // customer commitment (example values)
  assignedTechnicianId?: ID;
  scheduledStart?: ISO; // booked interval start (today)
  estimatedHours: number;
  loggedHours: number;
  repairStartedAt?: ISO;
  technicianCompletedAt?: ISO;
  closedAt?: ISO;
  cancelReason?: string;
  description: string;
  version: number;
  origin: 'Manual' | 'AI draft (approved)' | 'Automation' | 'Seed';
  history: { at: ISO; from: WOStatus | null; to: WOStatus; by: ID; note?: string }[];
  // ---- M05 extensions (optional so M01–M04 records stay valid) ----
  source?: WOSource;
  serviceRequestId?: ID;
  reworkOf?: ID; // follow-up / rework of a previous job
  originalReport?: string; // immutable source text
  scope?: string; // approved service scope
  templateId?: ID; // bound template (exact revision in the id)
  distinctScopeReason?: string; // justification when another open job covers the same source
  assignmentHistory?: { at: ISO; technicianId: ID; by: ID; reason?: string; slotStart?: ISO }[];
  closure?: { at: ISO; by: ID; reviewRef: ID; note: string };
}

export type WOSource = 'Manual request' | 'Incident' | 'PM occurrence' | 'Service request' | 'Inspection' | 'Follow-up';
/** Approved, versioned job template (synthetic demo fixture; never OEM repair steps). */
export interface WOTemplate {
  id: ID; // code@revision
  code: string;
  revision: string;
  name: string;
  woTypes: WOType[];
  typeIds: (EquipmentTypeId | 'ALL')[];
  state: 'Approved (demo)' | 'Draft' | 'Superseded';
  kbRef: string; // knowledge chunk the template is derived from
  tasks: { label: string; required: boolean; evidence: boolean }[];
}
export interface WOTask {
  id: ID;
  workOrderId: ID;
  order: number;
  label: string;
  templateId: ID;
  required: boolean;
  evidenceRequired: boolean;
  status: 'Open' | 'Done' | 'Not applicable' | 'Reopened';
  note?: string;
  completedBy?: ID;
  completedAt?: ISO;
}
export interface WOLabor {
  id: ID;
  workOrderId: ID;
  technicianId: ID;
  start: ISO;
  end: ISO;
  minutes: number;
  category: 'Repair' | 'Diagnosis' | 'Travel' | 'Waiting';
  source: 'Technician entry' | 'Supervisor entry' | 'Seed';
  note?: string;
  status: 'Valid' | 'Superseded';
  correctionOf?: ID;
  correctionReason?: string;
  createdBy: ID;
  createdAt: ISO;
}
export interface WOEvidence {
  id: ID;
  workOrderId: ID;
  taskId?: ID;
  kind: 'Note' | 'Photo (synthetic demo)' | 'Measurement' | 'Voice note (manual transcript)';
  label: string;
  text?: string;
  authorId: ID;
  at: ISO;
  synthetic: true;
}
export interface WOHold {
  id: ID;
  workOrderId: ID;
  reason: HoldReason;
  note: string;
  ownerUserId: ID;
  openedAt: ISO;
  nextReviewAt?: ISO;
  resolvedAt?: ISO;
  resolution?: string;
}
export interface WOSubmission {
  id: ID;
  workOrderId: ID;
  version: number;
  inspectionRef?: string; // M08: INS id + template revision frozen with this version
  inspectionSnapshot?: InspectionResult[]; // M08: immutable copy of the checklist at submission
  submittedAt: ISO;
  submittedBy: ID;
  tasksDone: number;
  tasksRequired: number;
  evidenceIds: ID[];
  laborMinutes: number;
  outcome: 'Pending' | 'Correction requested' | 'Verified (demo fixture)' | 'Accepted';
  decidedBy?: ID;
  decidedAt?: ISO;
  reason?: string;
  reopenedTaskIds?: ID[];
  verificationRef?: ID; // QD-… M08 acceptance decision (QV-… on legacy demo records)
}

export interface DowntimeEvent {
  id: ID;
  assetId: ID;
  siteId: ID;
  reason: 'Breakdown' | 'Preventive' | 'Corrective' | 'Awaiting release';
  planned: boolean;
  start: ISO;
  end?: ISO;
  workOrderId?: ID;
  faultId?: ID;
  serviceRecordId?: ID;
}

export interface QualityReview {
  id: ID;
  workOrderId: ID;
  assetId: ID;
  submittedAt: ISO;
  reviewerRole: 'quality';
  status: 'Pending' | 'Correction requested' | 'Approved';
  missingItems: string[];
  // ---- M08 fields (optional for older saves) ----
  revision?: number; // submission version under review
  assignedTo?: ID;
  decidedBy?: ID;
  decidedAt?: ISO;
  decisionNote?: string;
}

// ---------- M08 inspection, quality review and authorized release ----------
export interface InspectionItemDef { id: ID; label: string; kind: 'Observation' | 'Measurement (approved unit)' | 'Evidence'; required: boolean; evidenceRequired: boolean; naAllowed: boolean; ref: string }
export interface InspectionTemplate { id: ID; revision: number; title: string; status: 'Draft' | 'In Review' | 'Approved' | 'Superseded' | 'Revoked'; appliesTo: EquipmentTypeId[]; kinds: InspectionKind[]; sourceRef: string; items: InspectionItemDef[]; independentRelease: boolean; approvedBy?: string; effectiveFrom: ISO; synthetic: true }
export type InspectionKind = 'Post-breakdown' | 'Post-PM' | 'Corrective rework' | 'Periodic quality' | 'Onboarding / return';
export interface InspectionResult { itemId: ID; outcome: 'Observed as required' | 'Not as required' | 'Not observed' | 'Not applicable'; note?: string; evidenceId?: ID; by: ID; at: ISO }
export interface Inspection { id: ID; assetId: ID; siteId: ID; workOrderId: ID; kind: InspectionKind; templateId: ID; templateRevision: number; assignedTo?: ID; state: 'Draft' | 'In Progress' | 'Submitted' | 'Cancelled'; forSubmission: number; results: InspectionResult[]; submittedAt?: ISO; submittedBy?: ID; version: number }
export interface QualityFinding { id: ID; reviewId: ID; workOrderId: ID; submissionVersion: number; itemRef?: string; type: 'Administrative gap' | 'Evidence gap' | 'Deviation'; severity: 'Minor' | 'Major'; description: string; correction: string; owner: ID; status: 'Open' | 'Resolved' | 'Dismissed'; resolution?: string; resolvedBy?: ID; createdBy: ID; at: ISO }
export interface QualityDecision { id: ID; reviewId: ID; workOrderId: ID; submissionVersion: number; outcome: 'Assigned' | 'Correction requested' | 'Accepted'; by: ID; authorityId?: ID; note: string; at: ISO }
export interface EquipmentHold { id: ID; assetId: ID; source: 'Customer report' | 'Quality finding' | 'Incident' | 'Manual'; sourceRef?: string; reason: string; state: 'Active' | 'Cleared'; ownerRole: RoleId; siteId: ID; openedBy: ID; openedAt: ISO; clearedBy?: ID; clearedAt?: ISO; clearNote?: string }
export interface ReviewAuthority { id: ID; userId: ID; kind: 'Inspector' | 'Release'; siteIds: ID[]; typeIds: (EquipmentTypeId | 'ALL')[]; issuedBy: string; validFrom: ISO; expiresAt: ISO; revokedAt?: ISO; synthetic: true }
export interface ReleaseRecord { id: ID; assetId: ID; siteId: ID; workOrderIds: ID[]; reviewIds: ID[]; submissionVersions: number[]; disposition: 'Return to service'; decidedBy: ID; authorityId: ID; reason: string; at: ISO; before: Availability; after: Availability; holdsChecked: ID[]; simulated: true }

// ---------- Preventive maintenance ----------
export interface PMPolicy {
  id: ID;
  typeId: EquipmentTypeId;
  name: string;
  intervalDays: number;
  intervalHours: number;
  estimatedHours: number;
  knowledgeRef: ID;
  approved: true;
}

export interface PMSchedule {
  id: ID;
  assetId: ID;
  policyId: ID;
  active: boolean;
}

/** One due occurrence of a schedule. Status is stored; due/overdue is derived from dueAt and the demo clock. */
export interface PMInstance {
  id: ID;
  scheduleId: ID;
  assetId: ID;
  policyId: ID;
  dueAt: ISO;
  dueMeterHours?: number;
  status: 'Scheduled' | 'Completed' | 'Cancelled';
  completedAt?: ISO;
  workOrderId?: ID;
  serviceRecordId?: ID;
  // ---- M04 occurrence fields (all optional so M01–M03 data stays valid) ----
  enrollmentId?: ID;
  sequence?: number;
  boundPolicyId?: ID; // PMPolicyDef.id (code + revision)
  /** date = confirmed calendar target; meter = accepted reading reached target; estimate = projected from usage (never a confirmed due date). */
  dueBasis?: 'date' | 'meter' | 'estimate';
  dateTargetAt?: ISO; // calendar trigger target (combined policies keep both)
  targetMeter?: number;
  meterUnit?: string;
  qualifiedAt?: ISO; // first accepted observation at/over the meter target
  qualifyingObsId?: ID;
  needsData?: string; // reason the due state cannot be established
  plannedSlot?: { start: ISO; hours: number; technicianId?: ID; proposalId?: ID; status: 'Confirmed' | 'Awaiting approval' };
  ackBy?: ID;
  ackAt?: ISO;
  completionId?: ID;
  version?: number;
}

export type PMTriggerUnit = 'days' | 'weeks' | 'months';
export interface PMPolicyDef {
  id: ID; // code@rN
  code: string; // e.g. PM-DEMO-DATE-A
  revision: number;
  name: string;
  state: 'Draft' | 'Pending approval' | 'Approved' | 'Rejected' | 'Superseded';
  fixture: true; // synthetic demonstration interval, never an OEM recommendation
  typeIds: EquipmentTypeId[];
  modelIds?: ID[];
  date?: { every: number; unit: PMTriggerUnit };
  meter?: { type: 'engine_hours' | 'odometer_km' | 'cycles'; unit: string; every: number };
  combination: 'date' | 'meter' | 'earliest';
  cadence: 'fixed' | 'completion';
  monthEnd: 'clamp';
  marginDays: number;
  marginMeter: number;
  sourceDoc: string; // knowledge doc id
  sourceRevision: string;
  sourceSection: string;
  checklistRef: string;
  estimatedHours: number;
  skills: string[];
  effectiveFrom: ISO;
  effectiveTo?: ISO;
  authorId: ID;
  approverId?: ID;
  reviewNote?: string;
  supersedes?: ID;
  legacyPolicyId?: ID;
  version: number;
  history: { at: ISO; by: ID; text: string }[];
}
export interface PMEnrollment {
  id: ID; // EN-xxx
  assetId: ID;
  policyId: ID;
  state: 'Active' | 'Pending approval' | 'Needs review' | 'Paused' | 'Retired';
  baselineDate?: ISO;
  baselineMeter?: number;
  baselineSource: string;
  lastServiceAt?: ISO;
  nextSequence: number;
  effectiveFrom: ISO;
  proposedBy?: ID;
  approvedBy?: ID;
  note?: string;
  version: number;
}
export interface PMProposal {
  id: ID; // PSP-xxx
  occurrenceId: ID;
  slotStart: ISO;
  hours: number;
  technicianId?: ID;
  reason: string;
  dueAt: ISO;
  pastDue: boolean;
  status: 'Awaiting approval' | 'Confirmed' | 'Rejected' | 'Superseded';
  createdBy: ID;
  createdAt: ISO;
  decidedBy?: ID;
}
export interface PMCompletion {
  id: ID; // PCM-xxx
  occurrenceId: ID;
  key: string; // completion key: occurrence + verified event
  enrollmentId?: ID;
  jobId?: ID;
  actualAt: ISO;
  actualMeter?: number;
  policyId: ID;
  dueAt: ISO;
  onTime: boolean;
  lateDays: number;
  nextOccurrenceId?: ID;
  nextNote: string;
  verification: string;
  source: 'Seeded history' | 'Demo fixture (simulated verified event)';
  recordedBy: ID;
  recordedAt: ISO;
}
export interface PMException {
  id: ID; // PXE-xxx
  key: string;
  kind: 'Missing baseline' | 'Suspect meter reading' | 'Stale meter data' | 'Overlapping enrollment' | 'Missed occurrences' | 'Planning conflict' | 'Deferral request' | 'No applicable policy' | 'Failed generation';
  severity: 'High' | 'Medium' | 'Low';
  assetId: ID;
  occurrenceId?: ID;
  policyId?: ID;
  detail: string;
  facts: string[];
  nextStep: string;
  detectedAt: ISO;
  status: 'Open' | 'Acknowledged' | 'Resolved';
  ownerUserId?: ID;
  requestedBy?: ID;
  decision?: string;
}
export interface PMRun {
  id: ID; // PRN-xxx
  at: ISO;
  ruleId: ID;
  ruleRevision: string;
  key: string; // idempotency key
  eventId?: string;
  occurrenceId?: ID;
  outcome: 'Generated' | 'Qualified' | 'No-op (duplicate)' | 'Held for review' | 'Notified' | 'Completed' | 'Failed' | 'Evaluated';
  detail: string;
  retries: number;
  auditId?: ID;
}

/** Historical completed work imported as synthetic history (before the current work order set). */
export interface ServiceRecord {
  id: ID;
  assetId: ID;
  siteId: ID;
  kind: 'Repair' | 'Preventive';
  faultId?: ID;
  summary: string;
  startedAt: ISO;
  completedAt: ISO;
  technicianId: ID;
}

// ---------- Inventory ----------
export interface Part {
  id: ID;
  partNumber: string;
  name: string;
  /** Catalog listing only (where stores stocks it). Approved applicability lives in PartCompatibility (M09). */
  compatibleTypes: EquipmentTypeId[];
  unit: 'ea' | 'set' | 'L';
  /** Example demo reorder point; undefined = no approved policy (M09 shows a configuration gap). */
  reorderPoint?: number;
  // M09 catalog fields (optional so earlier fixtures stay valid)
  category?: string;
  tracking?: 'Bulk' | 'Lot' | 'Serial';
  lifecycle?: 'Active' | 'Draft (unverified)' | 'Inactive';
  revision?: number;
  docRef?: string;
  barcode?: string;
  synonyms?: string[];
}

/** Per-site projection rebuilt from M09 buckets and reservations (syncInventory). onHand = eligible on-hand; never edit directly. */
export interface StockLevel {
  partId: ID;
  siteId: ID;
  onHand: number;
  reserved: number;
  physical?: number;
  restricted?: number;
}

export interface PartRequest {
  id: ID;
  workOrderId: ID;
  partId: ID;
  siteId: ID;
  qty: number;
  status: 'Requested' | 'Reserved' | 'Issued' | 'Short' | 'Purchase requested' | 'Released';
  requestedAt: ISO;
  requestedBy?: ID;
  reason?: string;
  fixtureNote?: string; // synthetic M09 receipt
  expectedAt?: ISO;
  // M09 quantities, derived from reservations and movements by syncInventory (status vocabulary kept for M01–M08)
  reservedQty?: number;
  issuedQty?: number;
  returnedQty?: number;
  cancelReason?: string;
}

// ---------- M09 inventory ledger ----------
export type StockCondition = 'Eligible' | 'Quarantine' | 'Inspection pending' | 'Damaged';
export interface StoreLocation { id: ID; siteId: ID; name: string; bins: string[]; active: boolean }
/** One balance bucket. Quantities change only through StockMovement posted by services/inventory.ts. */
export interface StockBucket { id: ID; partId: ID; storeId: ID; siteId: ID; bin: string; condition: StockCondition; ownership: 'TCT internal' | ID; lot?: string; serial?: string; qty: number; reason?: string; version: number }
export type MovementType = 'Opening balance' | 'Issue' | 'Return' | 'Condition change' | 'Transfer dispatch' | 'Transfer receipt' | 'Receipt' | 'Adjustment';
export interface StockMovement {
  id: ID; type: MovementType; partId: ID; qty: number; unit: Part['unit'];
  fromBucketId?: ID; toBucketId?: ID; siteId: ID;
  workOrderId?: ID; requestId?: ID; reservationId?: ID; transferId?: ID; receiptId?: ID; countId?: ID; sourceIssueId?: ID;
  reason: string; actor: ID; at: ISO; idempotencyKey: string; synthetic?: boolean;
  receivedBy?: ID; // collection acknowledgement (separate from posting)
}
export interface Reservation {
  id: ID; partId: ID; bucketId: ID; siteId: ID; requestId?: ID; workOrderId?: ID; transferId?: ID;
  qty: number; remaining: number; status: 'Active' | 'Partially Consumed' | 'Consumed' | 'Released' | 'Invalidated';
  createdBy: ID; createdAt: ISO; closedAt?: ISO; reason?: string;
}
export interface InvTransfer {
  id: ID; partId: ID; fromStoreId: ID; toStoreId: ID; qty: number; receivedQty: number; requestId?: ID;
  status: 'Requested' | 'Approved' | 'In Transit' | 'Partially Received' | 'Received' | 'Cancelled';
  reservationId?: ID; requestedBy: ID; requestedAt: ISO; approvedBy?: ID; dispatchedBy?: ID; dispatchedAt?: ISO; receivedBy?: ID; receivedAt?: ISO;
  discrepancy?: string; transitEstimate: string; reason: string; version: number;
}
export interface InvReceipt { id: ID; partId: ID; storeId: ID; source: string; expectedQty: number; receivedQty: number; condition: StockCondition; lot?: string; serial?: string; discrepancy?: string; by: ID; at: ISO; synthetic: true }
export interface StockCount {
  id: ID; storeId: ID; siteId: ID; partId: ID; bin: string; snapshotAt: ISO; expected: number; counted?: number; countedBy?: ID; countedAt?: ISO;
  status: 'Open' | 'Counted' | 'Adjusted' | 'Rejected' | 'Matched'; reason?: string; decidedBy?: ID; decidedAt?: ISO; movementId?: ID;
}
export interface PurchaseRequest {
  id: ID; partId: ID; siteId: ID; qty: number; sourceRequestIds: ID[]; justification: string;
  status: 'Draft' | 'Pending Approval' | 'Approved Internal Request' | 'Rejected' | 'Cancelled';
  cost: 'Unknown'; leadTime: 'Unknown'; supplierRef?: string; createdBy: ID; createdAt: ISO; submittedBy?: ID; submittedAt?: ISO;
  decidedBy?: ID; decidedAt?: ISO; decisionNote?: string; revision: number; aiDrafted: boolean; inputsSnapshot: string; version: number;
}
export interface PartCompatibility { id: ID; partId: ID; typeId: EquipmentTypeId; model?: string; status: 'Approved for demo' | 'Proposed' | 'Revoked'; docRef: string; authority: string; restrictions?: string; effectiveFrom: ISO }
export interface InvAuthority { id: ID; userId: ID; kind: 'Stores approval' | 'Procurement approval' | 'Condition disposition'; siteIds: ID[]; validFrom: ISO; expiresAt: ISO; revokedAt?: ISO; synthetic: true }

// ---------- Commercial ----------
export interface SLAPolicy {
  id: ID;
  name: string;
  exampleOnly: true; // never actual TCT terms
  responseHours: Record<Priority, number>;
  restoreHours: Record<Priority, number>;
}

/**
 * One asset, one interval (M12 reservation + assignment lifecycle on the same record, so M02's
 * activeRental and transfer checks keep working). Booked = confirmed reservation; On hire =
 * active assignment after a recorded handover; Returned = received, awaiting review; Closed after
 * an authorized review. Not ownership transfer and not a commercial contract.
 */
export interface Rental {
  id: ID;
  assetId: ID;
  customerId: ID;
  start: ISO;
  end: ISO;
  status: 'Booked' | 'On hire' | 'Returned' | 'Closed' | 'Cancelled';
  siteId?: ID;
  demandId?: ID;
  originalEnd?: ISO; // first confirmed end, kept across extensions
  replaces?: ID;
  replacedBy?: ID;
  confirmedBy?: ID;
  confirmedAt?: ISO;
  handedOverAt?: ISO;
  returnedAt?: ISO;
  handoverId?: ID;
  returnId?: ID;
  returnHoldId?: ID;
  review?: { by: ID; at: ISO; decision: 'Return to pool' | 'Route to maintenance'; note: string; releaseId?: ID; workOrderId?: ID };
  cancelReason?: string;
  idempotencyKey?: string;
  version?: number;
  history?: { at: ISO; by: ID; note: string }[];
}

// ---------- M12 rental and fleet availability ----------
export interface RentalDemand {
  id: ID; customerId: ID; siteId: ID; typeId: EquipmentTypeId; modelIds?: ID[]; quantity: number; start: ISO; end: ISO; purpose: string;
  source: 'Internal' | 'Customer portal'; original?: string; aiDrafted?: boolean;
  requested: { typeId: EquipmentTypeId; modelIds?: ID[]; quantity: number; start: ISO; end: ISO }; // as first submitted, kept after review edits
  status: 'Submitted' | 'Reviewed' | 'Rejected' | 'Cancelled';
  createdBy: ID; createdAt: ISO; reviewedBy?: ID; reviewedAt?: ISO; reason?: string; version: number; idempotencyKey?: string;
  history: { at: ISO; by: ID; note: string }[];
}
export interface RentalEligibility { id: ID; assetId: ID; customerIds: ID[] | 'ANY'; siteIds: ID[]; applicability: 'Verified' | 'Unverified'; policyRef: string; validFrom: ISO; validTo: ISO; note?: string }
export interface HandoverRecord {
  id: ID; rentalId: ID; assetId: ID; kind: 'Handover' | 'Return'; at: ISO; by: ID; scannedCode: string; meterHours?: number;
  checklistRef: string; checklist: { item: string; result: 'OK' | 'Observation' }[]; condition: string; evidence: string[];
  acknowledgedBy?: string; discrepancy?: string; synthetic: true;
}

export interface ServiceRequest {
  id: ID;
  customerId: ID;
  siteId: ID;
  assetId?: ID;
  summary: string;
  createdAt: ISO;
  status: 'New' | 'Acknowledged' | 'Linked to work order' | 'Resolved';
  workOrderId?: ID;
}

// ---------- AI, knowledge, automation, audit ----------
export type DocType = 'OEM manual' | 'Technical bulletin' | 'Company procedure' | 'Service report' | 'Inspection checklist' | 'Warranty document' | 'Parts catalog' | 'Asset record' | 'Policy';
export interface KnowledgeDoc {
  id: ID; // e.g. KB-OPS-001
  title: string;
  category: 'Operational policy' | 'Maintenance policy' | 'Technical reference' | 'Quality procedure' | 'Inventory procedure' | 'Service commitment';
  docType?: DocType;
  modelIds?: ID[]; // explicit model applicability (M02)
  assetIds?: ID[]; // explicit asset applicability (M02)
  language?: 'en' | 'ar';
  expiresAt?: ISO;
  indexStatus?: 'Indexed' | 'Not indexed' | 'Removed from index';
  owner?: string;
  fileRef?: string; // synthetic file reference (no real file)
  submittedBy?: ID;
  reviewedBy?: ID;
  reviewNote?: string;
  revision: string;
  status: 'Approved (demo)' | 'Obsolete' | 'Draft' | 'Pending review' | 'Rejected' | 'Revoked';
  effectiveFrom: ISO;
  supersededBy?: ID; // doc key with revision e.g. KB-OPS-001@C
  appliesTo: (EquipmentTypeId | 'ALL')[];
  audience: RoleId[]; // permission filter for retrieval
  customerIds?: ID[]; // M10: customer-restricted source (agreements); retrieved only inside that customer's scope
  // M14 knowledge lifecycle
  sourceClass?: 'Manufacturer' | 'Company policy' | 'Customer agreement' | 'Historical' | 'FAQ';
  contentHash?: string; // fingerprint of the extracted text (duplicate detection)
  extractionQuality?: 'Good' | 'Low';
  extractionNote?: string;
  conflictsWith?: string[]; // doc ids that disagree on the same topic (both cited, review required)
  revokedBy?: ID; revokedAt?: ISO; revokeReason?: string;
  source: string;
  synthetic: true;
  chunks: { id: ID; heading: string; text: string }[];
}

export interface Notification {
  id: ID;
  at: ISO;
  toRole: RoleId;
  toSiteId?: ID;
  title: string;
  body: string;
  severity: 'info' | 'warning' | 'critical';
  link?: { kind: RecordKind; id: ID };
  ruleId?: ID;
  read: boolean;
  dedupeKey: string;
  toCustomerId?: ID; // M11: customer-visible in-app notification for this account
  toUserId?: ID; // M11: restrict to one portal user
  ackedAt?: ISO; // M16: acknowledgement is separate from read and from resolving the source record
  ackedBy?: ID;
}

export interface AutomationRule {
  id: ID;
  name: string;
  module: ModuleId;
  trigger: string;
  conditions: string;
  action: string;
  approver: string;
  enabled: boolean;
  idempotency: string;
  retry: string;
}

export interface AutomationRun {
  id: ID;
  ruleId: ID;
  at: ISO;
  idempotencyKey: string;
  outcome: 'Executed' | 'Skipped (duplicate)' | 'Failed' | 'Awaiting approval';
  detail: string;
}

export interface McpInvocation {
  id: ID;
  at: ISO;
  tool: string;
  mode: 'read' | 'draft' | 'commit';
  actorRole: RoleId;
  actorUserId: ID;
  agent?: AgentId;
  args: Record<string, unknown>;
  outcome: 'ok' | 'denied' | 'invalid' | 'error';
  resultSummary: string;
  durationMs: number;
}

export type AgentId =
  | 'operations'
  | 'maintenance'
  | 'planning'
  | 'technician'
  | 'inventory'
  | 'quality'
  | 'customer'
  | 'reporting'
  | 'equipment_intel'
  | 'fleet'
  | 'automation'
  | 'integration'
  | 'security';

export interface AuditEntry {
  id: ID;
  at: ISO;
  actorUserId: ID;
  actorRole: RoleId;
  agent?: AgentId;
  outcome?: 'success' | 'rejected' | 'failed';
  before?: string;
  after?: string;
  action: string;
  entity: RecordKind | 'exception' | 'briefing' | 'system';
  entityId: ID;
  detail: string;
  via: 'UI' | 'MCP' | 'Automation' | 'Integration' | 'System';
  prevHash?: string; // M18 append-only chain: hash of the previous entry
  hash?: string;
}

export type ExceptionStatus = 'New' | 'Acknowledged' | 'Follow-up requested' | 'Action proposed' | 'Dismissed';
export interface ExceptionState {
  key: string; // deterministic exception key
  status: ExceptionStatus;
  version: number;
  ownerUserId?: ID;
  acknowledgedBy?: ID;
  acknowledgedAt?: ISO;
  dismissedReason?: string;
  actionTaken?: string;
  actionRef?: { kind: RecordKind; id: ID };
  notifiedAt?: ISO;
}

export interface FollowUp {
  id: ID;
  exceptionKey: string;
  target: RecordRef;
  ownerUserId: ID;
  note: string;
  dueAt: ISO;
  status: 'Open' | 'Done';
  createdBy: ID;
  createdAt: ISO;
}

export interface AssignmentProposal {
  id: ID;
  workOrderId: ID;
  technicianId: ID;
  proposedBy: ID;
  createdAt: ISO;
  status: 'Awaiting approval' | 'Approved' | 'Rejected';
  approverRoles: RoleId[];
  checks: string[];
  decidedBy?: ID;
  decidedAt?: ISO;
  decisionNote?: string;
}

export type ActionType = 'create_work_order_draft' | 'acknowledge_exception' | 'request_follow_up' | 'submit_assignment_proposal' | 'approve_assignment' | 'dismiss_exception' | 'assign_owner'
  | 'register_asset' | 'activate_registration' | 'update_asset_metadata' | 'propose_transfer' | 'approve_transfer' | 'reject_transfer' | 'archive_asset'
  | 'create_service_request_draft' | 'request_asset_review' | 'review_document' | 'review_meter' | 'commit_import' | 'confirm_mapping'
  | 'confirm_triage' | 'acknowledge_incident' | 'assign_incident_owner' | 'request_incident_info' | 'create_corrective_job' | 'link_existing_job'
  | 'confirm_correlation' | 'dispose_incident' | 'record_incident_closure' | 'acknowledge_escalation' | 'approve_customer_update' | 'draft_parts_inquiry'
  | 'pm_create_policy_draft' | 'pm_submit_policy' | 'pm_review_policy' | 'pm_confirm_enrollment' | 'pm_approve_enrollment' | 'pm_transition_enrollment' | 'pm_create_job_draft'
  | 'pm_plan_slot' | 'pm_decide_slot' | 'pm_acknowledge' | 'pm_request_followup' | 'pm_request_deferral' | 'pm_decide_deferral' | 'pm_ack_exception' | 'pm_parts_inquiry'
  | 'wo_create_draft' | 'wo_triage' | 'wo_assign' | 'wo_start' | 'wo_hold' | 'wo_resume' | 'wo_part_request' | 'wo_submit'
  | 'wo_request_correction' | 'wo_close' | 'wo_cancel'
  | 'plan_slot_change' | 'plan_propose' | 'plan_publish' | 'plan_reject' | 'roster_exception_request' | 'roster_exception_decide' | 'schedule_ack'
  | 'q_assign' | 'q_accept' | 'q_release' | 'q_hold_raise' | 'q_hold_clear'
  | 'inv_reserve' | 'inv_release' | 'inv_issue' | 'inv_return' | 'inv_disposition' | 'inv_transfer_request' | 'inv_transfer_approve' | 'inv_transfer_dispatch'
  | 'inv_transfer_receive' | 'inv_receipt' | 'inv_adjust' | 'inv_pr_submit' | 'inv_pr_decide'
  // M10 customer, site and service commitments
  | 'cm_customer_draft' | 'cm_customer_status' | 'cm_contact_status' | 'cm_asset_service' | 'cm_agreement_approve'
  | 'cm_pause' | 'cm_milestone' | 'cm_followup' | 'cm_update_save' | 'cm_update_approve'
  // M11 customer portal
  | 'portal_request_submit' | 'portal_reply' | 'portal_feedback' | 'portal_clarify' | 'portal_publish' | 'portal_withdraw_decide'
  // M12 rental and fleet availability
  | 'rnt_demand_submit' | 'rnt_demand_review' | 'rnt_reserve' | 'rnt_cancel' | 'rnt_handover' | 'rnt_return' | 'rnt_return_review' | 'rnt_extend' | 'rnt_replace'
  | 'rpt_template' | 'rpt_revision' | 'rpt_approve' | 'rpt_publish' | 'rpt_revoke' | 'rpt_schedule' | 'rpt_schedule_run'
  | 'kb_revoke'
  | 'intel_review' | 'intel_case' | 'intel_outcome' | 'intel_rule'
  | 'auto_rule';
export interface ActionPreviewRecord {
  id: ID;
  actionType: ActionType;
  target: RecordRef | { kind: 'exception'; id: string } | { kind: 'new'; id: string };
  params: Record<string, unknown>;
  proposedChanges: string[];
  checks: { label: string; ok: boolean; detail?: string }[];
  warnings: string[];
  requiredRoles: RoleId[];
  createdBy: ID;
  createdAt: ISO;
  expiresAtReal: number; // wall-clock ms, preview expiry
  targetVersion: string;
  dataVersion: number;
  status: 'Open' | 'Executed' | 'Cancelled' | 'Failed';
  resultRef?: string;
}

export interface IntegrationConnection {
  id: ID;
  name: string;
  kind: 'Fleet telemetry' | 'ERP' | 'Email/SMS' | 'CRM' | 'Documents' | 'Identity' | 'Reporting';
  mode: 'Simulated' | 'Not connected';
  health: 'Healthy' | 'Degraded' | 'Down' | 'n/a';
  staleThresholdHours?: number;
  lastSyncAt?: ISO;
  freshnessHours?: number;
  note: string;
  // ---- M17 connection registry (mode 'Simulated' = Mock adapter; never 'Connected' without a verified live source) ----
  state?: 'Draft' | 'Active' | 'Paused' | 'Revoked';
  sourceId?: string; // source namespace, e.g. fleet-gateway-mock
  ownerRole?: RoleId;
  scope?: ID[] | 'ALL';
  endpointRef?: string; // reference only, never a URL secret
  credentialRef?: string; // secret-store reference only; the value is never stored here
  schemaVersion?: string;
  writeBack?: 'Disabled' | 'Approved';
  capabilities?: { name: string; state: 'Verified (mock)' | 'Pending verification' | 'Unsupported' }[];
  syncPolicy?: { cadenceMinutes: number; pageSize: number; maxRetries: number; maxPayloadBytes: number };
  cursor?: number; // mock adapter page checkpoint
  lastHeartbeatAt?: ISO;
  lastReceivedAt?: ISO;
  lastAcceptedAt?: ISO;
  version?: number;
}
export type SourceStatus = 'Accepted' | 'Held for review' | 'Duplicate' | 'Unmapped' | 'Quarantined' | 'Rejected' | 'Failed' | 'Observation only' | 'Reprocessed';
export interface ScopeGrant { id: ID; userId: ID; siteId: ID; from: ISO; to?: ISO; issuedBy: ID; approvedBy?: ID; reason: string; status: 'Active' | 'Revoked'; revokedAt?: ISO }
export interface RoleChange { id: ID; role: RoleId; perm: string; op: 'add' | 'remove'; status: 'Active' | 'Rolled back'; draftedBy: ID; approvedBy: ID; at: ISO; version: number }
export interface ConfigVersion { id: ID; key: string; value: string | number; version: number; state: 'Active' | 'Superseded'; owner: RoleId; reason: string; draftedBy: ID; approvedBy?: ID; at: ISO }
export type AccessKind = 'scope_grant' | 'role_change' | 'authority_grant' | 'config_change';
export interface AccessRequest {
  id: ID; // ACR-...
  kind: AccessKind;
  summary: string;
  payload: Record<string, unknown>;
  status: 'Pending' | 'Approved' | 'Rejected' | 'Conflict';
  draftedBy: ID;
  requiredRole: RoleId[];
  reason: string;
  createdAt: ISO;
  decidedBy?: ID;
  decidedAt?: ISO;
  decision?: string;
  receipt?: string;
  baseVersion: string;
}
export interface SecurityFlag { id: ID; actorUserId: ID; pattern: string; evidence: string[]; severity: 'Low' | 'Medium'; status: 'Open' | 'Closed'; disposition?: string; createdAt: ISO; advisory: true }
export interface BackupRun { id: ID; at: ISO; kind: 'Local synthetic snapshot'; sizeBytes: number; hash: string; counts: Record<string, number>; restoreCheck: 'Passed' | 'Failed'; restoreDetail: string; actorUserId: ID }
export interface DemoResetRun { id: string; at: ISO; actorUserId: ID; status: 'Succeeded' | 'Failed' | 'Refused'; detail: string; baseline?: Record<string, number> }
export interface SourceEvent {
  id: ID; // SRC-...
  connectionId: ID;
  source: string;
  externalId: string;
  revision: number;
  schema: string;
  type: string; // meter | heartbeat | location | status | fault
  hash: string;
  rawRef: string; // protected raw reference (demo://...)
  preview: Record<string, unknown>; // redacted payload preview
  externalAssetRef?: string;
  occurredAt?: ISO;
  receivedAt: ISO;
  sequence?: number;
  siteId?: ID;
  mappingVersion?: number;
  status: SourceStatus;
  reason: string;
  normalized?: { assetId: ID; values: Record<string, string | number | null>; trace: string[] };
  refs: RecordRef[];
  correlationId: string;
  syncRunId?: ID;
  reprocessOf?: ID;
}
export interface SyncRun {
  id: ID; // SYN-...
  connectionId: ID;
  startedAt: ISO;
  finishedAt: ISO;
  cursorFrom: number;
  cursorTo: number;
  pagesDone: number;
  counts: Record<'received' | 'accepted' | 'duplicate' | 'rejected' | 'unmapped' | 'quarantined' | 'held' | 'observation' | 'failed', number>;
  status: 'Succeeded' | 'Partial (checkpointed)' | 'Failed' | 'Nothing new';
  attempts: number;
  note: string;
  actorUserId: ID;
}
export interface ReconCase {
  id: ID; // RC-...
  connectionId: ID;
  sourceEventId: ID;
  kind: 'Unmapped ID' | 'Ambiguous mapping' | 'Conflicting duplicate' | 'Invalid value' | 'Unknown schema' | 'Source mismatch';
  evidence: string;
  ownerRole: RoleId;
  siteId?: ID;
  status: 'Open' | 'Resolved' | 'Left as conflict';
  decision?: string;
  decidedBy?: ID;
  decidedAt?: ISO;
  createdAt: ISO;
}
export interface ConnectorCommand {
  id: ID; // XCMD-...
  connectionId: ID;
  action: string;
  target: string;
  payload: Record<string, unknown>;
  status: 'Blocked (write-back disabled)' | 'Refused (prohibited)' | 'Dry run (not sent)';
  reason: string;
  requestedBy: ID;
  at: ISO;
}

export type RecordKind =
  | 'asset'
  | 'workOrder'
  | 'fault'
  | 'downtime'
  | 'pmSchedule'
  | 'partRequest'
  | 'technician'
  | 'review'
  | 'knowledge'
  | 'telemetry'
  | 'customer'
  | 'notification'
  | 'pmInstance'
  | 'serviceRecord'
  | 'followUp'
  | 'proposal'
  | 'transfer'
  | 'meterObs'
  | 'importBatch'
  | 'mapping'
  | 'dataReview'
  | 'observation'
  | 'assetModel'
  | 'report'
  | 'fleetEvent'
  | 'correlation'
  | 'escalation'
  | 'customerUpdate'
  | 'partsInquiry'
  | 'pmPolicy'
  | 'pmEnrollment'
  | 'pmProposal'
  | 'pmException'
  | 'pmRun'
  | 'pmCompletion'
  | 'plan'
  | 'planSlot'
  | 'rosterException'
  | 'inspection'
  | 'hold'
  | 'release'
  | 'part'
  | 'reservation'
  | 'invTransfer'
  | 'purchaseRequest'
  | 'stockCount'
  | 'bucket'
  | 'movement'
  | 'site'
  | 'commitment'
  | 'agreement'
  | 'contact'
  | 'commDraft'
  | 'publication'
  | 'caseMessage'
  | 'rental'
  | 'rentalDemand'
  | 'reportRun'
  | 'reportRevision'
  | 'reportSchedule'
  | 'reportTemplate'
  | 'conversation'
  | 'feedback'
  | 'intelSignal'
  | 'intelCase'
  | 'intelRule'
  | 'autoRule'
  | 'autoRun'
  | 'autoApproval'
  | 'autoException'
  | 'sourceEvent'
  | 'reconCase'
  | 'integration'
  | 'user'
  | 'accessRequest'
  | 'config';

export type ModuleId =
  | 'M01' | 'M02' | 'M03' | 'M04' | 'M05' | 'M06' | 'M07' | 'M08' | 'M09'
  | 'M10' | 'M11' | 'M12' | 'M13' | 'M14' | 'M15' | 'M16' | 'M17' | 'M18';

export interface RecordRef {
  kind: RecordKind;
  id: ID;
}

export interface BriefingItem {
  text: string;
  refs: RecordRef[];
}

export interface BriefingPriority {
  exceptionKey: string;
  title: string;
  priority: 'Critical' | 'High' | 'Medium' | 'Low';
  whyItMatters: string;
  facts: BriefingItem[];
  scope: string;
  refs: RecordRef[];
  citations: ID[]; // knowledge chunk ids
  nextStep: string;
  approver?: string;
  limitations: string;
}

export interface Briefing {
  id: ID;
  key: string; // idempotency key: date + scope
  generatedAt: ISO;
  generatedBy: 'Automation (daily 06:00 AST)' | 'User request';
  requestedBy: ID;
  scopeLabel: string;
  scopeKey: string;
  provider: string; // e.g. 'Simulated (deterministic)'
  headline: string;
  dataVersion: number;
  asOf: ISO;
  snapshot: { operational: number; total: number; available: number; breakdown: number; openBreakdowns: number; pmDueToday: number; pmOverdue: number; partsBlocked: number; awaitingReview: number; commitmentsAtRisk: number; downtimeHours: number };
  overview: BriefingItem[];
  changes: BriefingItem[];
  constraints: BriefingItem[];
  priorities: BriefingPriority[];
  freshness: string[];
  limitations: string[];
  mcpCallIds: ID[];
}

export interface DB {
  schemaVersion: number;
  seededAt: ISO;
  realAnchorMs: number; // wall-clock time of the last reset
  clockMs: number; // fixed demo clock; advanced only by scenario events
  dataVersion: number; // incremented on every committed change
  demoFlags: { failNextAction: boolean };
  sites: Site[];
  customers: Customer[];
  users: User[];
  technicians: Technician[];
  equipmentTypes: EquipmentType[];
  assets: Asset[];
  telemetry: TelemetryEvent[];
  faults: Fault[];
  workOrders: WorkOrder[];
  downtime: DowntimeEvent[];
  reviews: QualityReview[];
  pmPolicies: PMPolicy[];
  pmSchedules: PMSchedule[];
  pmInstances: PMInstance[];
  serviceRecords: ServiceRecord[];
  followUps: FollowUp[];
  proposals: AssignmentProposal[];
  previews: ActionPreviewRecord[];
  parts: Part[];
  stock: StockLevel[];
  partRequests: PartRequest[];
  slaPolicies: SLAPolicy[];
  rentals: Rental[];
  serviceRequests: ServiceRequest[];
  knowledge: KnowledgeDoc[];
  notifications: Notification[];
  automationRules: AutomationRule[];
  automationRuns: AutomationRun[];
  mcpLog: McpInvocation[];
  audit: AuditEntry[];
  exceptionState: Record<string, ExceptionState>;
  integrations: IntegrationConnection[];
  briefings: Briefing[];
  assetModels: AssetModel[];
  mappings: AssetExternalMapping[];
  assignments: AssetAssignment[];
  transfers: TransferRequest[];
  meterObs: MeterObservation[];
  observations: AssetObservation[];
  imports: ImportBatch[];
  dataReviews: DataReviewItem[];
  reports: FaultReport[];
  incidentObs: IncidentObservation[];
  fleetEvents: FleetIncidentEvent[];
  correlations: IncidentCorrelation[];
  triage: TriageDecision[];
  escalationRules: EscalationRule[];
  escalations: IncidentEscalation[];
  customerUpdates: CustomerUpdateDraft[];
  partsInquiries: PartsInquiry[];
  pmDefs: PMPolicyDef[];
  pmEnrollments: PMEnrollment[];
  pmProposals: PMProposal[];
  pmCompletions: PMCompletion[];
  pmExceptions: PMException[];
  pmRuns: PMRun[];
  woTemplates: WOTemplate[];
  woTasks: WOTask[];
  woLabor: WOLabor[];
  woEvidence: WOEvidence[];
  woHolds: WOHold[];
  woSubmissions: WOSubmission[];
  // M06 planning and scheduling
  rosters: RosterEntry[];
  quals: Qualification[];
  planResources: PlanResource[];
  jobReqs: JobRequirement[];
  planSlots: PlanSlot[];
  plans: PlanVersion[];
  rosterExceptions: RosterException[];
  scheduleAcks: ScheduleAck[];
  qTemplates: InspectionTemplate[];
  inspections: Inspection[];
  qFindings: QualityFinding[];
  qDecisions: QualityDecision[];
  holds: EquipmentHold[];
  authorities: ReviewAuthority[];
  releases: ReleaseRecord[];
  // M09 inventory
  stores: StoreLocation[];
  buckets: StockBucket[];
  movements: StockMovement[];
  reservations: Reservation[];
  invTransfers: InvTransfer[];
  invReceipts: InvReceipt[];
  counts: StockCount[];
  purchaseRequests: PurchaseRequest[];
  partCompat: PartCompatibility[];
  invAuthorities: InvAuthority[];
  // M10
  calendars: ServiceCalendar[];
  agreements: AgreementVersion[];
  agreementAuthorities: AgreementAuthority[];
  customerSites: CustomerSiteRel[];
  assetServices: AssetServiceRel[];
  contacts: CustomerContact[];
  commitmentInstances: CommitmentInstance[];
  commitmentEvents: CommitmentEvent[];
  clockPauses: ClockPause[];
  serviceEscalations: ServiceEscalation[];
  commDrafts: CommDraft[];
  // M11
  portalMemberships: PortalMembership[];
  caseMessages: CaseMessage[];
  publications: ReportPublication[];
  feedback: CustomerFeedback[];
  // M12
  rentalDemands: RentalDemand[];
  rentalEligibility: RentalEligibility[];
  handovers: HandoverRecord[];
  reportRuns: ReportRun[];
  reportTemplates: ReportTemplate[];
  reportRevisions: ReportRevision[];
  reportSchedules: ReportSchedule[];
  conversations: Conversation[];
  savedQuestions: SavedQuestion[];
  assistantFeedback: AssistantFeedback[];
  indexJobs: IndexJob[];
  evalRuns: EvalRun[];
  aiConfig: AiConfig;
  intelRules: IntelRule[];
  intelSignals: IntelSignal[];
  intelCases: InvestigationCase[];
  modelVersions: ModelVersion[];
  // ---- M16 automation engine ----
  autoRules: AutoRuleVersion[];
  triggerEvents: TriggerEvent[];
  ruleRuns: RuleRun[];
  approvals: ApprovalRequest[];
  autoExceptions: AutoException[];
  deliveries: DeliveryAttempt[];
  channels: ChannelConfig[];
  notificationPrefs: { userId: ID; muted: ID[] }[];
  autoSeen: string[]; // derived domain-event keys already turned into events (outbox watermark)
  // ---- M17 integrations ----
  sourceEvents: SourceEvent[];
  syncRuns: SyncRun[];
  reconCases: ReconCase[];
  connectorCommands: ConnectorCommand[];
  disabledTools: string[];
  // ---- M18 administration ----
  environment: 'demo-synthetic' | 'production';
  scopeGrants: ScopeGrant[];
  accessRequests: AccessRequest[];
  roleChanges: RoleChange[];
  configVersions: ConfigVersion[];
  securityFlags: SecurityFlag[];
  backupRuns: BackupRun[];
  resetRuns: DemoResetRun[];
  counters: Record<string, number>;
  idempotency: Record<string, { at: ISO; resultRef: string }>;
}

// ---------- M06 planning and scheduling ----------
export interface Interval { start: ISO; end: ISO }
/** Effective-dated roster entry. Intervals are half-open [start, end). Breaks pause work; they are not bookable. */
export interface RosterEntry { id: ID; technicianId: ID; siteId: ID; start: ISO; end: ISO; breaks: Interval[]; state: 'Working' | 'Off' | 'Leave' | 'Training'; source: string; version: number }
/** Synthetic qualification record. Only Verified and unexpired records make a technician eligible. */
export interface Qualification { id: ID; technicianId: ID; capability: EquipmentTypeId; label: string; status: 'Verified' | 'Unverified'; effectiveFrom: ISO; expiresAt?: ISO; source: string }
export interface PlanResource { id: ID; siteId: ID; name: string; type: 'Workshop bay'; capacity: number; compatibleTypes: EquipmentTypeId[]; holds: (Interval & { reason: string })[]; source: string; version: number }
export interface JobRequirement { workOrderId: ID; headcount?: number; resourceType?: 'Workshop bay'; accessKnown?: boolean; note?: string; source: string }
export interface PlanSlot { id: ID; workOrderId: ID; technicianIds: ID[]; start: ISO; end: ISO; resourceId?: ID; status: 'Published' | 'Superseded' | 'Cancelled'; planId: ID; createdAt: ISO; createdBy: ID; version: number }
export interface PlanChange { workOrderId: ID; kind: 'assign' | 'move' | 'unassign'; technicianIds: ID[]; start?: ISO; end?: ISO; resourceId?: ID; beforeSlotId?: ID; reason?: string; dueWarning?: string }
export interface PlanVersion {
  id: ID; title: string; siteIds: ID[]; horizonStart: ISO; horizonEnd: ISO;
  status: 'Pending approval' | 'Published' | 'Rejected' | 'Superseded';
  mode: 'Manual' | 'Heuristic plan (demo)'; createdBy: ID; createdAt: ISO; changes: PlanChange[]; skipped: { workOrderId: ID; reason: string }[];
  decidedBy?: ID; decidedAt?: ISO; decisionNote?: string; slotIds?: ID[];
}
export interface RosterException { id: ID; technicianId: ID; start: ISO; end: ISO; kind: 'Absence' | 'Leave' | 'Training' | 'Restricted access'; reason: string; status: 'Requested' | 'Approved' | 'Rejected'; requestedBy: ID; requestedAt: ISO; decidedBy?: ID; decidedAt?: ISO; decisionNote?: string }
export interface ScheduleAck { id: ID; slotId: ID; workOrderId: ID; technicianId: ID; at: ISO; kind: 'Acknowledged' | 'Conflict reported'; note?: string }

// ---------- M10 customer, site and service commitments ----------
/** Fictional working calendar. Only a verified calendar can drive a business-time target. */
export interface ServiceCalendar { id: ID; name: string; days: number[]; start: string; end: string; exceptions: string[]; verified: boolean; revision: number; source: string }
export type CommitmentKind = 'Response' | 'Restoration' | 'Customer update';
export interface ServiceRule {
  id: ID; kind: CommitmentKind; trigger: 'Customer work order created'; completion: 'Qualified response recorded' | 'Authorized release (M08)' | 'Approved update delivered';
  basis: 'Elapsed' | 'Business'; hours: Record<Priority, number>; calendarId?: ID; riskMinutes: number; pauseReasons: string[];
  woTypes: WOType[]; sourceRef: string;
}
export interface AgreementVersion {
  id: ID; agreementId: ID; revision: number; customerId: ID; title: string; siteIds: ID[] | 'all';
  status: 'Draft' | 'In Review' | 'Effective' | 'Superseded' | 'Revoked';
  effectiveFrom?: ISO; effectiveTo?: ISO; draftedBy: ID; draftedAt: ISO; approvedBy?: ID; approvedAt?: ISO; sourceDocId?: ID; rules: ServiceRule[]; version: number; aiDrafted?: boolean;
}
export interface AgreementAuthority { id: ID; userId: ID; customerIds: ID[] | 'all'; expiresAt: ISO; source: string }
export interface CustomerSiteRel { id: ID; customerId: ID; siteId: ID; status: 'Active' | 'Unverified' | 'Ended'; from: ISO; to?: ISO; agreementId?: ID; ownerUserId: ID; service: string; source: string }
export interface AssetServiceRel {
  id: ID; assetId: ID; ownerOrg: string; ownerCustomerId?: ID; serviceCustomerId: ID; custodian: string; serviceSiteId: ID;
  from: ISO; to?: ISO; status: 'Active' | 'Ended'; approvedBy: ID; reason: string; source: string;
}
export interface CustomerContact {
  id: ID; customerId: ID; name: string; role: 'Service contact' | 'Operational coordinator' | 'Report recipient'; siteIds: ID[];
  channels: { channel: 'In-app (demo)' | 'Email (not configured)'; optIn: boolean }[];
  status: 'Unverified' | 'Verified' | 'Revoked'; verifiedBy?: ID; verifiedAt?: ISO; statusReason?: string; version: number;
}
export type CommitmentStatus = 'Not configured' | 'Review required' | 'On Track' | 'At Risk' | 'Overdue' | 'Met' | 'Missed' | 'Cancelled';
export interface CommitmentInstance {
  id: ID; key: string; kind: CommitmentKind; ruleId?: ID; versionId?: ID; customerId: ID; siteId: ID; assetId: ID; workOrderId: ID;
  triggerAt: ISO; originalDue?: ISO; adjustedDue?: ISO; basis?: ServiceRule['basis']; calendarRevision?: number; riskMinutes?: number;
  terminal?: 'Met' | 'Missed' | 'Cancelled' | 'Not configured' | 'Review required'; completedAt?: ISO; completionEventId?: ID; trace: string[];
}
export interface CommitmentEvent {
  id: ID; instanceId: ID; type: 'Trigger' | 'Qualified response' | 'Authorized release' | 'Pause applied' | 'Correction';
  occurredAt: ISO; recordedAt: ISO; by: ID; sourceRef: string; note?: string; supersedes?: ID; supersededBy?: ID; fixture?: boolean;
}
export interface ClockPause { id: ID; instanceId: ID; reason: string; start: ISO; end: ISO; approvedBy: ID; at: ISO; note: string }
export interface ServiceEscalation { id: ID; instanceId: ID; level: 'At Risk' | 'Overdue'; ownerId: ID; at: ISO; status: 'Open' | 'Acknowledged'; key: string; ackBy?: ID; ackAt?: ISO }
export interface CommDraft {
  id: ID; customerId: ID; workOrderId?: ID; audience: 'Customer' | 'Internal'; contactId?: ID; channel: CustomerContact['channels'][number]['channel'];
  text: string; facts: string[]; redactions: string[]; status: 'Draft' | 'Approved' | 'Blocked';
  delivery: 'Not sent' | 'Pending: no external channel configured' | 'Blocked: recipient not valid' | 'Delivered in-app (demo portal)';
  createdBy: ID; createdAt: ISO; approvedBy?: ID; approvedAt?: ISO; aiDrafted: boolean; version: number; revision: number;
}

// ---------- M11 customer self-service portal ----------
/** Verified link between a portal user and a customer scope. Never inferred from email, domain or a typed account ID. */
export interface PortalMembership {
  id: ID; userId: ID; customerId: ID; role: 'Requester' | 'Account representative'; siteIds: ID[];
  from: ISO; to?: ISO; status: 'Active' | 'Revoked' | 'Expired'; verifiedBy: ID; source: string; reason?: string;
}
/** Customer-visible case thread entry. Internal notes never live here. */
export interface CaseMessage {
  id: ID; reportId: ID; authorId: ID; side: 'Customer' | 'TCT';
  kind: 'Clarification request' | 'Customer reply' | 'Status inquiry' | 'Withdrawal request' | 'Shared update';
  text: string; at: ISO; readByCustomerAt?: ISO; readByTctAt?: ISO; idempotencyKey: string; attachments: FaultReport['attachments']; answered?: boolean;
}
/** A customer-facing report revision. Only Published revisions are ever visible to customers. */
export interface ReportPublication {
  id: ID; customerId: ID; siteId: ID; assetId: ID; workOrderId: ID; reportId?: ID; title: string; revision: number;
  status: 'Draft' | 'Published' | 'Revoked'; summary: string; outcome: string; preparedBy: ID; preparedAt: ISO;
  publishedBy?: ID; publishedAt?: ISO; revokedBy?: ID; revokedAt?: ISO; revokeReason?: string; version: number;
}
export interface CustomerFeedback { id: ID; reportId: ID; userId: ID; customerId: ID; rating: 1 | 2 | 3 | 4 | 5; reason: string; comment?: string; at: ISO }

// ---------- M13 reporting ----------
export type ReportGroupBy = 'none' | 'site' | 'type' | 'customer';
/** Typed report query: only catalog metric ids, allowed dimensions and authorized sites. Dates are Riyadh calendar days, inclusive in the UI, half-open in calculation. */
export interface ReportQuerySpec { templateId: ID; metricIds: string[]; groupBy: ReportGroupBy; siteIds: ID[]; typeId?: EquipmentTypeId; customerId?: ID; from: string; to: string }
export interface ReportRow { metricId: string; version: number; group: string; groupLabel: string; value: number | null; num?: number; den?: number; sample?: number; unit: string; refs: ID[]; note?: string }
export interface ReportRun {
  id: ID; title: string; templateId: ID; spec: ReportQuerySpec; calc: Record<string, number>; requestedBy: ID; via: 'UI' | 'MCP' | 'Automation';
  generatedAt: ISO; asOf: ISO; periodLabel: string; rows: ReportRow[]; warnings: string[]; status: 'Complete' | 'Needs review'; checksum: string;
  freshness: string; customerSafe: boolean; rerunOf?: ID; scheduleId?: ID; periodKey?: string;
}
export interface ReportTemplate {
  id: ID; name: string; description: string; audience: 'Internal' | 'Customer-safe'; metricIds: string[]; groupBy: ReportGroupBy; period: 'today' | '7d' | '30d';
  ownerId: ID; status: 'Draft' | 'Archived'; version: number; createdAt: ISO; idempotencyKey?: string;
}
export interface ReportRevision {
  id: ID; runId: ID; revision: number; narrative: string; aiDrafted: boolean; audience: 'Internal' | 'Customer'; customerId?: ID;
  state: 'Draft' | 'Approved' | 'Published' | 'Revoked'; draftedBy: ID; draftedAt: ISO; approvedBy?: ID; approvedAt?: ISO;
  publishedBy?: ID; publishedAt?: ISO; revokedBy?: ID; revokedAt?: ISO; revokeReason?: string; version: number; history: { at: ISO; by: ID; note: string }[];
}
export interface ReportSchedule {
  id: ID; name: string; templateId: ID; cadence: 'Daily' | 'Weekly' | 'Monthly'; siteIds: ID[]; reviewerRole: RoleId; state: 'Active' | 'Paused';
  createdBy: ID; createdAt: ISO; runs: { periodKey: string; runId: ID; at: ISO }[]; version: number; history: { at: ISO; by: ID; note: string }[];
}

// ---------- M14 copilot and knowledge ----------
export interface CitationSnap { chunkId: string; docId: ID; revision: string; status: KnowledgeDoc['status'] }
export interface ConversationTurn {
  id: ID; at: ISO; question: string; intent: string; agent: AgentId; status: 'answered' | 'limited' | 'denied' | 'unsupported' | 'clarify';
  summary: string; facts: { text: string; refs: RecordRef[] }[]; recommendation?: string; citations: CitationSnap[]; actions: { actionType: ActionType; target: ActionPreviewRecord['target']; params?: Record<string, unknown>; label: string }[];
  limitations: string[]; mcpCallIds: ID[]; siteIds: ID[]; scopeLabel: string; mode: string;
}
export interface Conversation { id: ID; userId: ID; role: RoleId; title: string; context?: RecordRef; createdAt: ISO; updatedAt: ISO; archived: boolean; turns: ConversationTurn[] }
export interface SavedQuestion { id: ID; userId: ID; text: string; createdAt: ISO }
export interface AssistantFeedback {
  id: ID; conversationId: ID; turnId: ID; userId: ID; kind: 'Helpful' | 'Not helpful' | 'Factual concern'; comment: string; citation?: string;
  ownerRole: RoleId; status: 'Open' | 'Reviewed'; disposition?: string; reviewedBy?: ID; reviewedAt?: ISO; at: ISO; version: number;
}
export interface IndexJob { id: ID; docKey: string; stage: 'Indexed' | 'Removed' | 'Failed'; mode: string; chunks: number; at: ISO; by: ID; note: string }
export interface EvalRun { id: ID; at: ISO; by: ID; mode: string; results: { caseId: string; pass: boolean; observed: string }[] }
export interface AiConfig { mode: 'Deterministic demo' | 'Disabled'; retrieval: 'Keyword (demo)'; version: number; changedBy?: ID; changedAt?: ISO }

// ---------- M15 equipment intelligence ----------
export type IntelRuleKind = 'repeat_fault' | 'meter_gap' | 'meter_plausibility' | 'downtime_change' | 'pm_risk' | 'repeat_corrective' | 'release_dependency';
export interface IntelRule {
  id: ID; // IR-REPEAT
  version: number;
  kind: IntelRuleKind;
  name: string;
  criterion: string; // plain-language criterion shown in explanations
  appliesTo: EquipmentTypeId[] | 'ALL';
  params: { lookbackDays: number; threshold: number };
  minCoverage: string;
  cooldownHours: number;
  priority: 'High' | 'Medium' | 'Low' | 'Info';
  owner: string;
  state: 'Active' | 'Draft' | 'Disabled' | 'Revoked' | 'Superseded';
  effectiveFrom?: ISO; approvedBy?: ID; draftedBy?: ID;
  environment: 'Demo (not approved for production)';
  history: { at: ISO; by: ID; note: string }[];
}
export interface IntelFactor { key: string; value: string | number | null; unit?: string }
export interface IntelSignal {
  id: ID; // SIG-001
  dedupeKey: string; // asset | rule@version | window key
  assetId: ID; siteId: ID; customerId?: ID;
  ruleId: ID; ruleVersion: number; kind: IntelRuleKind;
  priority: IntelRule['priority'];
  summary: string;
  factors: IntelFactor[];
  evidence: RecordRef[];
  unknowns: string[];
  windowFrom: ISO; windowTo: ISO;
  firstAt: ISO; lastEvaluatedAt: ISO; occurrences: number; lastNotifiedAt?: ISO;
  status: 'Open' | 'Acknowledged' | 'Investigating' | 'Dismissed' | 'No longer matched' | 'Historical (rule revoked)';
  ownerUserId?: ID;
  disposition?: 'Real finding' | 'Data issue' | 'Duplicate' | 'False / irrelevant' | 'Uncertain';
  caseId?: ID;
  version: number;
  history: { at: ISO; by: ID; action: string; note?: string }[];
}
export interface InvestigationCase {
  id: ID; // IC-001
  signalIds: ID[]; assetId: ID; siteId: ID;
  ownerUserId: ID; openedBy: ID; openedAt: ISO;
  notes: string; linkedJobIds: ID[];
  status: 'Open' | 'Closed';
  outcome?: 'Confirmed finding' | 'No fault found' | 'Data issue' | 'Unknown';
  outcomeEvidence?: string; outcomeBy?: ID; outcomeAt?: ISO;
  version: number;
}
export interface ModelVersion {
  id: ID; name: string; version: number; mode: 'Shadow (sandbox)' | 'Advisory pilot' | 'Disabled';
  target: string; horizonDays: number; features: string[]; labelDefinition: string; trainingCutoff: ISO; cohort: string;
  approval: string; synthetic: true; notes: string;
}

// ---------------- M16 AI agents, automation & notifications ----------------
export type AutoEventType = 'incident.validated' | 'pm.overdue' | 'signal.created' | 'parts.shortage' | 'job.submitted' | 'release.pending' | 'commitment.at_risk' | 'customer.report_received' | 'ingestion.failed' | 'schedule.tick' | 'notification.created';
export type AutoActionType = 'notify_internal' | 'draft_work_order' | 'propose_investigation' | 'notify_external' | 'summary_notice';
export interface AutoCondition { field: string; op: 'eq' | 'neq' | 'in' | 'gte' | 'lte' | 'is_true' | 'is_false'; value?: string | number | string[] }
export interface AutoStep { type: AutoActionType | string; toRole?: RoleId; channel?: ChannelConfig['channel']; template?: string }
export interface AutoRuleVersion {
  id: ID; version: number; name: string; module: ModuleId; trigger: AutoEventType;
  scope: ID[] | 'ALL'; match: 'all' | 'any'; conditions: AutoCondition[]; unknownBranch?: 'skip' | 'manual_review';
  steps: AutoStep[]; owner?: RoleId; cooldownMinutes: number; maxAttempts: number;
  schedule?: { time: string; tz: 'Asia/Riyadh' };
  state: 'Draft' | 'In Review' | 'Active' | 'Paused' | 'Disabled' | 'Superseded' | 'Archived';
  draftedBy: ID; approvedBy?: ID; effectiveFrom?: ISO; history: { at: ISO; by: ID; note: string }[];
}
export interface TriggerEvent {
  id: ID; source: string; externalId: string; revision: number; type: AutoEventType; entity?: RecordRef; siteId?: ID;
  payload: Record<string, string | number | boolean | null>; hash: string; occurredAt: ISO; receivedAt: ISO;
  status: 'Queued' | 'Processed' | 'Quarantined'; lineage: { originRuleId?: ID; depth: number }; synthetic?: boolean;
}
export interface StepExec {
  order: number; type: string; tier: 'A' | 'B' | 'C' | 'D' | 'E';
  status: 'Succeeded' | 'Skipped' | 'Failed' | 'Awaiting approval' | 'Not sent' | 'Unknown outcome' | 'Blocked' | 'Rejected' | 'Expired';
  attempts: number; receipt?: string; error?: string; errorClass?: AutoException['errorClass']; note?: string;
}
export interface RuleRun {
  id: ID; ruleId: ID; ruleVersion: number; eventId: ID; dedupeKey: string; siteId?: ID;
  state: 'Skipped' | 'Succeeded' | 'Partially succeeded' | 'Failed' | 'Awaiting approval' | 'Cancelled' | 'Suppressed (loop guard)' | 'Manual review';
  reason?: string; conditions: { text: string; result: 'true' | 'false' | 'unknown' }[]; steps: StepExec[];
  startedAt: ISO; endedAt?: ISO; correlationId: string; manual?: boolean;
}
export interface ApprovalRequest {
  id: ID; runId: ID; stepOrder: number; proposal: { actionType: ActionType; target: { kind: RecordKind | 'new'; id: ID }; params: Record<string, unknown> };
  targetVersion: string; summary: string; siteId?: ID; requiredPerm: string; createdAt: ISO; expiresAt: ISO;
  status: 'Pending' | 'Approved' | 'Rejected' | 'Expired' | 'Conflict'; decidedBy?: ID; decidedAt?: ISO; reason?: string; receipt?: string;
}
export interface AutoException {
  id: ID; runId: ID; stepOrder: number; errorClass: 'transient' | 'validation' | 'conflict' | 'permission' | 'unavailable' | 'unknown';
  detail: string; ownerRole: RoleId; siteId?: ID; state: 'Open' | 'Dead-letter' | 'Resolved'; attempts: number; resolution?: string; at: ISO;
}
export interface DeliveryAttempt { id: ID; runId: ID; channel: ChannelConfig['channel']; recipient: string; status: 'Delivered (in-app)' | 'Not sent (channel not configured)' | 'Unknown (awaiting provider status)' | 'Delivered (sandbox)' | 'Not sent (recipient revoked)'; at: ISO }
export interface ChannelConfig { channel: 'In-app' | 'Email' | 'SMS' | 'WhatsApp' | 'Push'; state: 'Configured' | 'Not configured' | 'Sandbox'; note: string }
