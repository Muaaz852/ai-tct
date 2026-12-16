/**
 * M03 seed extension: incident metadata, reports, observations, triage history,
 * escalation rules, knowledge and fleet event fixtures. Reuses the M01/M02
 * faults, work orders, assets and downtime; it never creates a parallel dataset.
 * All text is synthetic. Priority and escalation thresholds are demo values,
 * not TCT contractual terms.
 */
import { HOUR, MIN, ms, nowMs, rel } from '../domain/clock';
import type {
  DB, EscalationRule, Fault, FaultReport, IncidentCategory, IncidentObservation, IncidentPriority, KnowledgeDoc, ReportChannel, TriageDecision,
} from '../domain/types';

export const CHANNEL_OF: Record<Fault['source'], ReportChannel> = {
  'Fleet alert': 'Fleet event', 'Operator report': 'Service desk', Technician: 'Technician mobile', 'Customer request': 'Customer portal', Inspection: 'Supervisor',
};
export const PRIORITY_OF: Record<Fault['severity'], IncidentPriority> = { Critical: 'Critical', Major: 'High', Minor: 'Medium' };

const CATEGORY_RULES: [RegExp, IncidentCategory][] = [
  [/beacon|lamp|horn|seat belt|brake|steering/i, 'Safety equipment'],
  [/voltage|output|contactor|400 ?hz|electrical|cable/i, 'Electrical output'],
  [/drive|traction|motor|stops under load|battery/i, 'Drive / traction'],
  [/hydraulic|leak|lift|cylinder/i, 'Hydraulic'],
  [/conveyor|belt/i, 'Conveyor'],
  [/cooling|temperature|overheat/i, 'Cooling'],
  [/engine|oil|fuel/i, 'Engine'],
  [/guard|handrail|canopy|steps|structure|body/i, 'Structural / body'],
];
/** Deterministic keyword classification of reported wording. It is a routing category, never a diagnosis. */
export function categorize(text: string): IncidentCategory {
  return CATEGORY_RULES.find(([re]) => re.test(text))?.[1] ?? 'Other / unclassified';
}

export const ESCALATION_RULES: EscalationRule[] = [
  { id: 'ESC-R1', name: 'Not acknowledged', metric: 'acknowledge', thresholdHours: 0.5, priorities: ['Critical', 'High'], toRole: 'supervisor', policy: 'KB-INC-004@1#1', enabled: true },
  { id: 'ESC-R2', name: 'Not triaged', metric: 'triage', thresholdHours: 2, priorities: ['Critical', 'High', 'Medium'], toRole: 'supervisor', policy: 'KB-INC-004@1#1', enabled: true },
  { id: 'ESC-R3', name: 'No incident owner', metric: 'owner', thresholdHours: 1, priorities: ['Critical', 'High'], toRole: 'maint_manager', policy: 'KB-INC-004@1#2', enabled: true },
  { id: 'ESC-R4', name: 'Linked job past its due time', metric: 'job_overdue', thresholdHours: 0, priorities: ['Critical', 'High', 'Medium', 'Low'], toRole: 'ops_manager', policy: 'KB-INC-004@1#2', enabled: true },
  { id: 'ESC-R5', name: 'Verification waiting', metric: 'review_overdue', thresholdHours: 12, priorities: ['Critical', 'High', 'Medium', 'Low'], toRole: 'quality', policy: 'KB-INC-004@1#3', enabled: true },
  { id: 'ESC-R6', name: 'Fleet data stale on an open incident', metric: 'stale_data', thresholdHours: 24, priorities: ['Critical', 'High', 'Medium'], toRole: 'supervisor', policy: 'KB-INC-004@1#3', enabled: true },
  { id: 'ESC-R7', name: 'Repeat fault (3 in 60 days)', metric: 'repeat', thresholdHours: 0, priorities: ['Critical', 'High', 'Medium', 'Low'], toRole: 'maint_manager', policy: 'KB-MNT-010@1#1', enabled: true },
  { id: 'ESC-R8', name: 'No eligible technician', metric: 'no_staff', thresholdHours: 0.5, priorities: ['Critical', 'High'], toRole: 'maint_manager', policy: 'KB-INC-004@1#2', enabled: true },
  { id: 'ESC-R9', name: 'Awaiting information', metric: 'awaiting_info', thresholdHours: 4, priorities: ['Critical', 'High', 'Medium', 'Low'], toRole: 'supervisor', policy: 'KB-INC-004@1#1', enabled: true },
];

const INTERNAL: KnowledgeDoc['audience'] = ['ops_manager', 'maint_manager', 'supervisor', 'planner', 'technician', 'storekeeper', 'quality', 'admin'];
const pol = (id: string, revision: string, status: KnowledgeDoc['status'], title: string, days: number, chunks: [string, string][], supersededBy?: string): KnowledgeDoc => ({
  id, title, category: 'Operational policy', docType: 'Policy', revision, status, effectiveFrom: rel(days * 24), supersededBy, appliesTo: ['ALL'], audience: INTERNAL,
  source: 'Synthetic approved-for-demo record (not TCT policy)', synthetic: true, language: 'en', owner: 'Maintenance control (demo)',
  indexStatus: status === 'Approved (demo)' ? 'Indexed' : 'Removed from index', fileRef: `demo://policies/${id}/${revision}.pdf`,
  chunks: chunks.map(([heading, text], i) => ({ id: `${id}@${revision}#${i + 1}`, heading, text })),
});
export const M03_KNOWLEDGE: KnowledgeDoc[] = [
  pol('KB-INC-003', '2', 'Approved (demo)', 'Incident classification and operational priority (demo)', -60, [
    ['Purpose', 'Incident priority is an operational category used for routing and attention. It is not a technical diagnosis, a safety assessment or a cause statement.'],
    ['Critical', 'Critical: validated unavailable equipment assigned to a customer with a demo service commitment due within 8 hours, or a critical fleet alert confirmed by a supervisor.'],
    ['High', 'High: validated unavailable equipment, or a repeat-fault pattern (three similar incidents in 60 days), or reduced availability on customer-assigned equipment.'],
    ['Medium and Low', 'Medium: reduced availability or uncertain impact on pool equipment. Low: no operational impact reported. A supervisor confirms or corrects every proposal and records the reason.'],
    ['Availability', 'A report alone never changes equipment availability. A supervisor who validates the equipment as unavailable sets Breakdown and opens one downtime interval. Equipment already in Breakdown, Maintenance or Awaiting Authorized Release keeps its state; the incident is linked.'],
  ]),
  pol('KB-INC-003', '1', 'Obsolete', 'Incident classification and operational priority (demo)', -300, [
    ['Critical', 'Earlier revision: every fleet alert was treated as Critical. Superseded by revision 2.'],
  ], 'KB-INC-003@2'),
  pol('KB-INC-004', '1', 'Approved (demo)', 'Incident escalation thresholds (demo)', -60, [
    ['Acknowledge and triage', 'Critical and High incidents are acknowledged within 30 minutes and triaged within 2 hours of receipt. Reports waiting for information more than 4 hours go to the site supervisor.'],
    ['Ownership and staffing', 'Critical and High incidents without an owner after 1 hour, or without an eligible technician after 30 minutes, escalate to the maintenance manager. Linked jobs past their due time escalate to the operations manager.'],
    ['Verification and data', 'Work awaiting verification for more than 12 hours notifies the quality reviewer. Stale fleet data on an open incident is flagged to the supervisor. Each rule notifies once per incident; acknowledgement never hides an unresolved incident.'],
  ]),
  pol('KB-COM-005', '1', 'Approved (demo)', 'Customer incident communication (demo)', -60, [
    ['Content', 'Customer updates contain only verified facts: case reference, received time, current status, whether work is in progress or waiting, and the next planned update. No internal notes, technician names, costs, other customers, causes or repair details.'],
    ['Approval', 'A supervisor or operations manager approves each update. Estimated restoration times are shared only when a planner has confirmed them. In this prototype external channels are previewed only and never sent.'],
  ]),
];

export interface EventFixture { key: string; label: string; expect: string; payload: { source: string; externalId: string; externalAssetRef: string; code: string; severity: 'info' | 'warning' | 'critical'; message: string; observedAt: string } }
/** Synthetic fleet events for M03 §5 S03. Times are relative to the current demo clock. */
export function eventFixtures(db: DB): EventFixture[] {
  const ref = (id: string) => db.assets.find((a) => a.id === id)?.telemetrySourceId ?? `FGW-${id}`;
  const t = (minAgo: number) => new Date(nowMs() - minAgo * MIN).toISOString();
  return [
    { key: 'new', label: 'New alert on BTT-106 (Site A)', expect: 'Unique event on a mapped, available asset: opens one incident awaiting supervisor triage. Availability is not changed by the event.',
      payload: { source: 'fleet-gateway-mock', externalId: 'flt-90101', externalAssetRef: ref('BTT-106'), code: 'DRV-220', severity: 'warning', message: 'Traction controller fault: drive inhibited', observedAt: t(6) } },
    { key: 'replay', label: 'Replay the same BTT-106 event', expect: 'Same source and event ID: no new incident, job, downtime or notification.',
      payload: { source: 'fleet-gateway-mock', externalId: 'flt-90101', externalAssetRef: ref('BTT-106'), code: 'DRV-220', severity: 'warning', message: 'Traction controller fault: drive inhibited', observedAt: t(6) } },
    { key: 'similar', label: 'Similar alert on GPU-024 (new event ID)', expect: 'Same asset and category within 24 h of open incident F-101: queued for correlation review, never merged automatically.',
      payload: { source: 'fleet-gateway-mock', externalId: 'flt-90102', externalAssetRef: ref('GPU-024'), code: 'OV-201', severity: 'critical', message: 'Output voltage out of tolerance under load', observedAt: t(4) } },
    { key: 'different', label: 'Different issue on GPU-024', expect: 'Same asset but a different category: recorded as its own incident with uncertain impact, not merged into F-101.',
      payload: { source: 'fleet-gateway-mock', externalId: 'flt-90103', externalAssetRef: ref('GPU-024'), code: 'LMP-010', severity: 'info', message: 'Beacon lamp circuit open', observedAt: t(3) } },
    { key: 'unmapped', label: 'Unmapped external ID', expect: 'No asset mapping: held as an exception. No incident or state change.',
      payload: { source: 'fleet-gateway-mock', externalId: 'flt-90104', externalAssetRef: 'FGW-X-9999', code: 'EN-112', severity: 'warning', message: 'Engine temperature high', observedAt: t(5) } },
    { key: 'stale', label: 'Stale event (observed 30 h ago)', expect: 'Older than the 24 h freshness limit: kept for audit and held. No incident or availability change.',
      payload: { source: 'fleet-gateway-mock', externalId: 'flt-90105', externalAssetRef: ref('PBT-401'), code: 'HYD-140', severity: 'warning', message: 'Hydraulic pressure low', observedAt: t(30 * 60) } },
    { key: 'outoforder', label: 'Out-of-order event on GPU-021', expect: 'Observed before the event already on incident F-102: added as an observation and flagged; newer records are not overwritten.',
      payload: { source: 'fleet-gateway-mock', externalId: 'flt-90106', externalAssetRef: ref('GPU-021'), code: 'OV-201', severity: 'critical', message: 'Output voltage out of tolerance', observedAt: new Date(ms(rel(-12))).toISOString() } },
    { key: 'invalid', label: 'Invalid payload (no timestamp)', expect: 'Schema validation fails: rejected with a reason. Nothing else changes.',
      payload: { source: 'fleet-gateway-mock', externalId: 'flt-90107', externalAssetRef: ref('GPU-018'), code: 'OV-201', severity: 'critical', message: 'Output voltage alarm', observedAt: 'not-a-time' } },
  ];
}

/** Demo intake samples for the New Report screen (synthetic wording). */
export const INTAKE_SAMPLES = [
  { id: 'voice-gpu024', label: 'Technician voice note on GPU-024 (demo transcript)', channel: 'Technician mobile' as ReportChannel, assetText: 'GPU-024',
    text: 'GPU zero two four at workshop A1, output voltage dropped again when we connected the load bank around seven forty. Unit is tagged and parked. No smoke. Same as last week.' },
  { id: 'desk-unknown', label: 'Service desk call, equipment not identified', channel: 'Service desk' as ReportChannel, assetText: '',
    text: 'Ramp agent says a tug near stand 14 will not move forward. Did not get the fleet number.' },
  { id: 'customer-blt', label: 'Customer report on BLT-208', channel: 'Customer portal' as ReportChannel, assetText: 'BLT-208',
    text: 'Belt loader BLT-208 conveyor slows down under heavy bags at Apron A-South. Still usable but slow.' },
];

export function extendWithM03(db: DB): void {
  db.knowledge = [...db.knowledge, ...structuredClone(M03_KNOWLEDGE)];
  db.escalationRules = structuredClone(ESCALATION_RULES);
  db.parts = [...db.parts, { id: 'P-120', partNumber: 'DEMO-CNV-MTR', name: 'Conveyor drive motor (demo)', compatibleTypes: ['BLT'], unit: 'ea', reorderPoint: 1 }];
  db.stock = [...db.stock, { partId: 'P-120', siteId: 'S-A', onHand: 1, reserved: 0 }, { partId: 'P-120', siteId: 'S-B', onHand: 0, reserved: 0 }, { partId: 'P-120', siteId: 'S-C', onHand: 0, reserved: 0 }];
  db.automationRules = [...db.automationRules,
    { id: 'AR-16', name: 'Fault report received', module: 'M03', trigger: 'Manual, mobile or customer report submitted', conditions: 'Valid scope; unique submit key', action: 'Persist report; open incident, queue correlation or request information; in-app receipt', approver: 'None (no state change)', enabled: true, idempotency: 'report:{submitKey}', retry: 'Safe retry with key' },
    { id: 'AR-17', name: 'Fleet fault event (M03)', module: 'M03', trigger: 'Simulated fleet event', conditions: 'Mapped asset, fresh, unique source + event ID', action: 'Record event; open incident awaiting triage or queue correlation review', approver: 'Supervisor validates impact', enabled: true, idempotency: '{source}:{externalId}', retry: 'Dead-letter after 3 attempts' },
    { id: 'AR-18', name: 'Validated unavailability', module: 'M03', trigger: 'Supervisor confirms triage with impact Unavailable', conditions: 'Asset Available or In Use; no open unplanned downtime', action: 'Set Breakdown; open one downtime interval; surface M01 exception', approver: 'Supervisor (preview)', enabled: true, idempotency: 'unavail:{incidentId}', retry: 'n/a' },
    { id: 'AR-19', name: 'Corrective job required', module: 'M03', trigger: 'Triaged incident without equivalent open job', conditions: 'No open corrective job on the asset', action: 'Create one draft or link existing; notify planner', approver: 'Supervisor (preview)', enabled: true, idempotency: 'incjob:{incidentId}', retry: 'Safe retry with key' },
    { id: 'AR-20', name: 'Linked job on hold', module: 'M03', trigger: 'Linked job moves to On Hold', conditions: 'Hold reason recorded', action: 'Show incident as Blocked; notify stores for parts holds', approver: 'None', enabled: true, idempotency: 'inchold:{workOrderId}', retry: 'n/a' },
    { id: 'AR-21', name: 'Linked work submitted', module: 'M03', trigger: 'Linked job Awaiting Review', conditions: 'Shared work order state', action: 'Show Awaiting Verification; notify quality reviewer; never release', approver: 'Quality reviewer (M08)', enabled: true, idempotency: 'increview:{workOrderId}', retry: 'n/a' },
    { id: 'AR-22', name: 'Incident escalation', module: 'M03', trigger: 'Escalation check (scenario clock)', conditions: 'Open incident crosses a configured threshold', action: 'One in-app notification per incident and rule', approver: 'None (internal notification)', enabled: true, idempotency: 'esc:{incidentId}:{ruleId}', retry: 'n/a' },
    { id: 'AR-23', name: 'Customer update', module: 'M03', trigger: 'Communication Agent draft', conditions: 'Verified facts only; redaction applied', action: 'Draft; approval enables a simulated channel preview only', approver: 'Supervisor or operations manager', enabled: true, idempotency: 'cu:{incidentId}:{n}', retry: 'n/a' },
  ];

  const at = (iso: string, h: number) => new Date(ms(iso) + h * HOUR).toISOString();
  const reports: FaultReport[] = [];
  const obs: IncidentObservation[] = [];
  const triage: TriageDecision[] = [];
  let rp = 0; let io = 0; let tr = 0;
  const sup = (siteId: string) => ({ 'S-A': 'U-SUP-A', 'S-B': 'U-SUP-B', 'S-C': 'U-SUP-C' } as Record<string, string>)[siteId];
  for (const f of db.faults) {
    const a = db.assets.find((x) => x.id === f.assetId)!;
    f.channel = CHANNEL_OF[f.source];
    f.category = categorize(f.symptom);
    f.priority = PRIORITY_OF[f.severity];
    f.customerId = a.customerId;
    f.zone = a.zone;
    f.code = f.symptom.match(/\b([A-Z]{2,3}-\d{3})\b/)?.[1];
    const rid = `RPT-${String(++rp).padStart(4, '0')}`;
    const reporter = f.source === 'Fleet alert' ? 'Fleet gateway (simulated)' : f.source === 'Customer request' ? 'Customer desk (synthetic)' : f.source === 'Technician' ? 'Yousef Nasser' : 'Ramp operator (synthetic)';
    reports.push({ id: rid, channel: f.channel, reporterName: reporter, assetId: a.id, assetText: a.id, siteId: a.siteId, customerId: a.customerId, externalEventId: f.sourceEventId,
      observedAt: f.reportedAt, receivedAt: at(f.reportedAt, 0.02), location: a.zone, symptom: f.symptom, category: f.category, impact: 'Unavailable', attachments: [],
      validation: 'Valid', missing: [], incidentId: f.id, idempotencyKey: `seed:${f.id}` });
    f.reportIds = [rid];
    obs.push({ id: `IO-${String(++io).padStart(4, '0')}`, incidentId: f.id, observedAt: f.reportedAt, receivedAt: at(f.reportedAt, 0.02), source: reporter, kind: f.source === 'Fleet alert' ? 'Fleet event' : 'Report',
      text: f.symptom, verified: false, visibility: 'internal', ref: f.sourceEventId ? { kind: 'telemetry', id: f.sourceEventId } : { kind: 'report', id: rid } });
    if (f.status === 'Resolved' || f.id === 'F-102' || f.id === 'F-103') {
      f.impact = 'Unavailable';
      f.acknowledgedAt = at(f.reportedAt, 0.2); f.acknowledgedBy = sup(a.siteId);
      f.triagedAt = at(f.reportedAt, 0.6); f.triagedBy = sup(a.siteId); f.ownerUserId = sup(a.siteId);
      f.validatedUnavailableAt = f.reportedAt;
      triage.push({ id: `TRG-${String(++tr).padStart(3, '0')}`, incidentId: f.id, at: f.triagedAt, by: f.triagedBy!, priority: f.priority, category: f.category, impact: 'Unavailable',
        reason: f.status === 'Resolved' ? 'Historical triage (synthetic history).' : 'Unit unavailable on the apron; supervisor confirmed impact by phone.', policy: 'KB-INC-003@2#3',
        aiProposal: { priority: f.priority, category: f.category, impact: 'Unavailable', reasons: ['Validated unavailable equipment'], policy: ['KB-INC-003@2#3'] } });
      if (f.status === 'Resolved') f.closure = { by: sup(a.siteId), at: f.resolvedAt ?? at(f.reportedAt, 9), note: 'Linked work closed and equipment released through the review workflow (synthetic history).' };
    }
  }
  // F-101 (GPU-024): acknowledged and owned, still awaiting supervisor triage (validated Breakdown came from rule AR-02 in M01).
  const f101 = db.faults.find((f) => f.id === 'F-101')!;
  f101.acknowledgedAt = rel(-2.6); f101.acknowledgedBy = 'U-SUP-A'; f101.ownerUserId = 'U-SUP-A'; f101.impact = 'Unavailable'; f101.validatedUnavailableAt = f101.reportedAt;
  obs.push({ id: `IO-${String(++io).padStart(4, '0')}`, incidentId: 'F-101', observedAt: rel(-2.5), receivedAt: rel(-2.5), authorUserId: 'U-SUP-A', source: 'Hani Barakat (supervisor)', kind: 'Note',
    text: 'Unit tagged out of service in Workshop A1 by the shift lead. Third output voltage report in 60 days; waiting for triage and a job decision.', verified: true, visibility: 'internal' });
  obs.push({ id: `IO-${String(++io).padStart(4, '0')}`, incidentId: 'F-101', observedAt: rel(-2.9), receivedAt: rel(-2.9), source: 'Fleet gateway (simulated)', kind: 'Fleet event',
    text: 'Gateway resent event flt-80118; recognised as a duplicate (no new incident).', verified: true, visibility: 'internal', ref: { kind: 'telemetry', id: 'TE-9101' } });

  db.reports = reports;
  db.incidentObs = obs;
  db.triage = triage;
  db.fleetEvents = [];
  db.correlations = [];
  db.customerUpdates = [];
  db.partsInquiries = [];
  // Baseline escalation history: F-101 crossed the 2-hour triage threshold at 7:00 AM.
  db.escalations = [{ id: 'ESC-001', incidentId: 'F-101', ruleId: 'ESC-R2', key: 'esc:F-101:ESC-R2', triggeredAt: rel(-1), toRole: 'supervisor', reason: 'Critical incident not triaged within 2 h of receipt.', notificationId: 'N-008' }];
  db.notifications.push({ id: 'N-008', at: rel(-1), toRole: 'supervisor', toSiteId: 'S-A', title: 'Escalation: F-101 not triaged', body: 'GPU-024 incident F-101 has waited more than 2 h for triage (KB-INC-004 rev 1).', severity: 'critical', link: { kind: 'fault', id: 'F-101' }, ruleId: 'AR-22', read: false, dedupeKey: 'esc:F-101:ESC-R2' });
  Object.assign(db.counters, { RPT: rp, IO: io, TRG: tr, ESC: 1, EV: 0, COR: 0, CU: 0, PI: 0, N: Math.max(db.counters.N ?? 0, 8) });
}
