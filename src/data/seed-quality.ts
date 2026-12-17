/**
 * M08 fixtures: fictional inspection templates, reviewer authority records, the
 * inspection checklists behind the two existing Awaiting Review jobs, one prior
 * finding and one independent hold. No new jobs or assets, so the baseline
 * (40 assets, 32/40 ready, 2 awaiting authorized release) is unchanged until a
 * scenario is executed. Labels and items are generic demo placeholders, not
 * inspection limits, OEM steps or real authority.
 */
import { DAY, HOUR } from '../domain/clock';
import type { AutomationRule, DB, InspectionItemDef, InspectionTemplate, KnowledgeDoc, ReviewAuthority } from '../domain/types';

const item = (id: string, label: string, kind: InspectionItemDef['kind'], required: boolean, evidenceRequired: boolean, naAllowed: boolean, ref: string): InspectionItemDef => ({ id, label, kind, required, evidenceRequired, naAllowed, ref });

export const Q_TEMPLATES = (at: number): InspectionTemplate[] => {
  const iso = (d: number) => new Date(at + d * DAY).toISOString();
  const ref = (rev: number) => `KB-QA-010@${rev}`;
  const q01 = (rev: number): InspectionItemDef[] => [
    item('Q-01', 'Required item A: record observation against approved reference', 'Observation', true, true, false, `${ref(rev)}#1`),
    item('Q-02', 'Required item B: record functional observation after work', 'Observation', true, false, false, `${ref(rev)}#2`),
    item('Q-03', 'Required item C: supporting record for work performed', 'Evidence', true, true, false, `${ref(rev)}#3`),
    item('Q-04', 'Item D: guarding / housekeeping observation', 'Observation', true, false, true, `${ref(rev)}#4`),
    ...(rev >= 2 ? [item('Q-05', 'Optional note for the reviewer', 'Observation', false, false, true, `${ref(rev)}#5`)] : []),
  ];
  const base = { kinds: ['Post-breakdown', 'Post-PM', 'Corrective rework'] as InspectionTemplate['kinds'], synthetic: true as const, independentRelease: true };
  return [
    { ...base, id: 'QT-01', revision: 1, title: 'Demo Template Q-01: general post-maintenance check', status: 'Superseded', appliesTo: ['BLT', 'BTT', 'PST', 'PBT', 'DLY'], sourceRef: ref(1), items: q01(1), approvedBy: 'Quality Manager (demo)', effectiveFrom: iso(-400) },
    { ...base, id: 'QT-01', revision: 2, title: 'Demo Template Q-01: general post-maintenance check', status: 'Approved', appliesTo: ['BLT', 'BTT', 'PST', 'PBT', 'DLY'], sourceRef: ref(2), items: q01(2), approvedBy: 'Quality Manager (demo)', effectiveFrom: iso(-90) },
    { ...base, id: 'QT-02', revision: 1, title: 'Demo Template Q-02: power unit post-maintenance check', status: 'Approved', appliesTo: ['GPU'], sourceRef: 'KB-QA-011@1', items: q01(2).map((x) => ({ ...x, ref: x.ref.replace('KB-QA-010@2', 'KB-QA-011@1') })), approvedBy: 'Quality Manager (demo)', effectiveFrom: iso(-120) },
    // In review: ACU has no approved template, so ACU work cannot be submitted for review (owner: Quality).
    { ...base, id: 'QT-03', revision: 1, title: 'Demo Template Q-03: air conditioning unit check (draft)', status: 'In Review', appliesTo: ['ACU'], sourceRef: '—', items: q01(2), effectiveFrom: iso(30) },
  ];
};

const AUD: KnowledgeDoc['audience'] = ['ops_manager', 'maint_manager', 'supervisor', 'planner', 'technician', 'quality', 'admin'];
const kdoc = (id: string, title: string, revision: string, status: KnowledgeDoc['status'], appliesTo: KnowledgeDoc['appliesTo'], chunks: [string, string][], at: number, supersededBy?: string): KnowledgeDoc => ({
  id, title, category: 'Quality procedure', docType: 'Company procedure', revision, status, effectiveFrom: new Date(at - 90 * DAY).toISOString(), supersededBy,
  appliesTo, audience: AUD, indexStatus: status === 'Approved (demo)' ? 'Indexed' : 'Removed from index', owner: 'Quality Manager (demo)', source: 'Synthetic approved-for-demo record (not a TCT or OEM procedure)', synthetic: true,
  chunks: chunks.map(([heading, text], i) => ({ id: `${id}@${revision}#${i + 1}`, heading, text })),
});

export const Q_KNOWLEDGE = (at: number): KnowledgeDoc[] => [
  kdoc('KB-QA-010', 'Demo Template Q-01 reference (post-maintenance check)', '2', 'Approved (demo)', ['BLT', 'BTT', 'PST', 'PBT', 'DLY'], [
    ['Item A', 'Record the observed condition against the approved reference and attach supporting evidence. This demo reference defines no numeric acceptance criteria; actual criteria must come from authorized documents.'],
    ['Item B', 'Record the functional observation after work exactly as observed. Not observed or not as required are valid results and must not be replaced with a pass.'],
    ['Item C', 'Attach the supporting record for the work performed (photo or document) linked to the same job and asset.'],
    ['Item D', 'Record guarding and housekeeping observations. Not applicable is permitted only with a stated reason.'],
    ['Review', 'An independent inspector accepts or requests correction. Acceptance does not release equipment; release is a separate decision by an authorized release reviewer who did not do or accept the work.'],
  ], at),
  kdoc('KB-QA-010', 'Demo Template Q-01 reference (post-maintenance check)', '1', 'Obsolete', ['BLT', 'BTT', 'PST', 'PBT', 'DLY'], [
    ['Item A', 'Superseded revision. Supervisor sign-off was sufficient for release. (Superseded: an independent release reviewer is now required.)'],
  ], at, 'KB-QA-010@2'),
  kdoc('KB-QA-011', 'Demo Template Q-02 reference (power units)', '1', 'Approved (demo)', ['GPU'], [
    ['Scope', 'Applies to ground power units only. Same structure as Q-01; no numeric criteria are supplied in this demo.'],
  ], at),
  kdoc('KB-QA-012', 'Return-to-service gate policy (demo)', '1', 'Approved (demo)', ['ALL'], [
    ['Gates', 'Release requires every linked job accepted on its current version, no open findings, no active equipment hold, no unrelated open incident, no other active work on the asset, and a valid release authority for the site and equipment type.'],
    ['Independence', 'The release reviewer must not be the submitter, the assigned technician or the inspector who accepted the work.'],
    ['No shortcuts', 'No offline release, no bulk release and no release through AI tools. A new restriction before confirmation invalidates the preview.'],
  ], at),
];

export const Q_AUTHORITIES = (at: number): ReviewAuthority[] => {
  const iso = (d: number) => new Date(at + d * DAY).toISOString();
  const a = (id: string, userId: string, kind: ReviewAuthority['kind'], siteIds: string[], typeIds: ReviewAuthority['typeIds'], from: number, to: number, revokedAt?: string): ReviewAuthority => ({ id, userId, kind, siteIds, typeIds, issuedBy: 'Quality Manager (demo)', validFrom: iso(from), expiresAt: iso(to), revokedAt, synthetic: true });
  return [
    a('AUTH-01', 'U-QA', 'Inspector', ['S-A', 'S-B', 'S-C'], ['ALL'], -200, 165),
    a('AUTH-02', 'U-SUP-A', 'Release', ['S-A'], ['ALL'], -150, 215),
    a('AUTH-03', 'U-SUP-B', 'Release', ['S-B'], ['ALL'], -400, -3), // expired fixture
    a('AUTH-04', 'U-MM', 'Release', ['S-A', 'S-B', 'S-C'], ['BLT', 'BTT', 'GPU'], -100, 265),
    a('AUTH-05', 'U-SUP-C', 'Inspector', ['S-C'], ['ALL'], -300, 65, iso(-10)), // revoked fixture
  ];
};

export const Q_RULES: AutomationRule[] = [
  { id: 'AR-50', name: 'Review accepted', module: 'M08', trigger: 'ReviewAccepted', conditions: 'Current submission accepted by an eligible inspector', action: 'Recalculate release assessment; notify release reviewers. No automatic release.', approver: 'Quality inspector', enabled: true, idempotency: 'q-accept:{wo}:v{n}', retry: '—' },
  { id: 'AR-51', name: 'Authorized release recorded', module: 'M08', trigger: 'AuthorizedDispositionRecorded', conditions: 'All release gates satisfied at commit', action: 'Set availability through the shared asset service; end downtime; update M01/M02/M06 projections once', approver: 'Authorized release reviewer', enabled: true, idempotency: 'release:{id}', retry: '3× with same key' },
  { id: 'AR-52', name: 'Reviewer assigned', module: 'M08', trigger: 'ReviewAssigned', conditions: 'Eligible reviewer (scope, authority, independence)', action: 'In-app notification to the reviewer', approver: 'Supervisor / quality lead', enabled: true, idempotency: 'q-assign:{review}:{user}', retry: '—' },
  { id: 'AR-53', name: 'New restriction raised', module: 'M08', trigger: 'NewRestrictionRaised', conditions: 'Hold raised on an asset', action: 'Invalidate pending release previews; notify owner', approver: '—', enabled: true, idempotency: 'hold:{id}', retry: '—' },
  { id: 'AR-54', name: 'Review target exceeded', module: 'M08', trigger: 'ReviewTargetExceeded', conditions: 'Pending review older than 12 h (example target)', action: 'Flag to quality lead; never auto-accept', approver: '—', enabled: true, idempotency: 'q-late:{review}:{day}', retry: '—' },
];

export function extendWithM08(db: DB) {
  if (db.qTemplates?.length) return;
  const at = db.clockMs;
  db.qTemplates = Q_TEMPLATES(at); db.authorities = Q_AUTHORITIES(at);
  db.inspections = []; db.qFindings = []; db.qDecisions = []; db.holds = []; db.releases = [];
  db.knowledge = [...db.knowledge, ...Q_KNOWLEDGE(at)];
  db.automationRules = [...db.automationRules, ...structuredClone(Q_RULES)];
  // counters are set by hand: store.ts imports this module during init (nextId not usable yet)
  const results = (by: string, t: string, ev1?: string, ev3?: string) => [
    { itemId: 'Q-01', outcome: 'Observed as required' as const, evidenceId: ev1, by, at: t },
    { itemId: 'Q-02', outcome: 'Observed as required' as const, note: 'Observed during functional run (demo text)', by, at: t },
    { itemId: 'Q-03', outcome: 'Observed as required' as const, evidenceId: ev3, by, at: t },
    { itemId: 'Q-04', outcome: 'Observed as required' as const, by, at: t },
  ];
  let ins = 0;
  for (const [woId, ev1, ev3] of [['WO-024', 'EVD-0011', 'EVD-0012'], ['WO-025', 'EVD-0013', 'EVD-0014']] as const) {
    const w = db.workOrders.find((x) => x.id === woId);
    const sub = [...db.woSubmissions].reverse().find((s) => s.workOrderId === woId);
    if (!w || !sub || w.status !== 'Awaiting Review') continue;
    const id = `INS-${String(++ins).padStart(3, '0')}`;
    const r = results(sub.submittedBy, sub.submittedAt, db.woEvidence.some((e) => e.id === ev1) ? ev1 : undefined, db.woEvidence.some((e) => e.id === ev3) ? ev3 : undefined);
    db.inspections.push({ id, assetId: w.assetId, siteId: w.siteId, workOrderId: w.id, kind: 'Corrective rework', templateId: 'QT-01', templateRevision: 2, assignedTo: sub.submittedBy, state: 'Submitted', forSubmission: sub.version, results: r, submittedAt: sub.submittedAt, submittedBy: sub.submittedBy, version: 2 });
    sub.inspectionRef = `${id} · QT-01 rev 2`; sub.inspectionSnapshot = r.map((x) => ({ ...x }));
    const rv = [...db.reviews].reverse().find((x) => x.workOrderId === woId);
    if (rv) { rv.revision = sub.version; rv.assignedTo = 'U-QA'; }
  }
  db.counters.INS = ins;
  const w25 = db.workOrders.find((x) => x.id === 'WO-025');
  const v1 = db.woSubmissions.find((s) => s.workOrderId === 'WO-025' && s.version === 1 && s.outcome === 'Correction requested');
  if (w25 && v1) {
    db.qFindings.push({ id: 'QF-001', reviewId: 'QR-802', workOrderId: 'WO-025', submissionVersion: 1, itemRef: 'Q-03 / WO-025-T3', type: 'Evidence gap', severity: 'Minor', description: v1.reason ?? 'Supporting record missing (demo fixture)', correction: 'Attach the supporting record for the work performed and resubmit', owner: 'U-TEC', status: 'Open', createdBy: 'U-QA', at: v1.decidedAt ?? v1.submittedAt });
    db.qDecisions.push({ id: 'QD-001', reviewId: 'QR-802', workOrderId: 'WO-025', submissionVersion: 1, outcome: 'Correction requested', by: 'U-QA', authorityId: 'AUTH-01', note: 'QF-001: ' + (v1.reason ?? ''), at: v1.decidedAt ?? v1.submittedAt });
    db.counters.QF = 1; db.counters.QD = 1;
  }
  const b206 = db.assets.find((a) => a.id === 'BLT-206');
  if (b206) {
    db.holds.push({ id: 'EH-001', assetId: 'BLT-206', siteId: b206.siteId, source: 'Customer report', sourceRef: 'Customer call log (demo)', reason: 'Customer reported intermittent belt drive noise after the last turnaround; supervisor investigation pending (demo)', state: 'Active', ownerRole: 'supervisor', openedBy: 'U-SUP-B', openedAt: new Date(at - 6 * HOUR).toISOString() });
    db.counters.EH = 1;
  }
}
