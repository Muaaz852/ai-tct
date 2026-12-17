/**
 * M11 synthetic portal fixtures: memberships (one revoked), a second customer user at the
 * shared Site A, customer requests tied to existing M03 incidents and M05 jobs, case
 * threads, report publications (published, revoked, draft) and customer guidance docs.
 * No new equipment or active jobs; the M01–M10 baseline is unchanged. Idempotent.
 */
import { DAY, HOUR } from '../domain/clock';
import type { AutomationRule, DB, FaultReport, KnowledgeDoc } from '../domain/types';

export const M11_RULES: AutomationRule[] = [
  { id: 'AR-80', name: 'Customer request received', module: 'M11', trigger: 'Portal request submitted', conditions: 'Valid membership; unique submit key', action: 'Persist one M03 intake, in-app acknowledgement, route coordinator', approver: 'None (intake only)', enabled: true, idempotency: 'portal:{submitKey}', retry: 'Safe retry returns the same receipt' },
  { id: 'AR-81', name: 'Clarification published', module: 'M11', trigger: 'Coordinator asks a customer-visible question', conditions: 'Request in coordinator scope', action: 'Thread entry and in-app notice to the requester', approver: 'Coordinator (human)', enabled: true, idempotency: 'clarify:{previewId}', retry: 'n/a' },
  { id: 'AR-82', name: 'Customer reply routed', module: 'M11', trigger: 'Customer reply or status inquiry', conditions: 'Own request; unique key', action: 'Notify site coordinator; never change job state', approver: 'None', enabled: true, idempotency: 'reply:{key}', retry: 'n/a' },
  { id: 'AR-83', name: 'Report publication', module: 'M11', trigger: 'Report revision approved for customer', conditions: 'Job closed and asset released', action: 'Expose exact revision to the account; notify', approver: 'Report approver (human)', enabled: true, idempotency: 'pub:{publicationId}', retry: 'n/a' },
];
const AUD_ALL: KnowledgeDoc['audience'] = ['customer', 'ops_manager', 'maint_manager', 'supervisor', 'planner', 'admin'];
const guide = (id: string, title: string, chunks: [string, string][], at: number): KnowledgeDoc => ({
  id, title, category: 'Service commitment', docType: 'Policy', revision: '1', status: 'Approved (demo)', effectiveFrom: new Date(at - 60 * DAY).toISOString(), appliesTo: ['ALL'], audience: AUD_ALL,
  indexStatus: 'Indexed', owner: 'Customer service (demo)', source: 'Approved-for-demo customer guidance (fictional; not TCT policy)', synthetic: true,
  chunks: chunks.map(([heading, text], i) => ({ id: `${id}@1#${i + 1}`, heading, text })),
});

export function extendWithM11(db: DB) {
  if (db.portalMemberships?.length) return;
  const at = db.clockMs;
  const iso = (h: number) => new Date(at + h * HOUR).toISOString();
  if (!db.users.some((u) => u.id === 'U-CUS-B')) db.users.push({ id: 'U-CUS-B', name: 'Oasis Ground Handling desk', role: 'customer', siteScope: ['S-A'], customerScope: 'C-03', title: 'Customer user (Oasis Ground Handling, Site A)' });
  db.portalMemberships = [
    { id: 'PM-01', userId: 'U-CUS', customerId: 'C-01', role: 'Account representative', siteIds: ['S-A', 'S-B'], from: iso(-200 * 24), status: 'Active', verifiedBy: 'U-SUP-B', source: 'Synthetic demo invite (verified for demo)' },
    { id: 'PM-02', userId: 'U-CUS-B', customerId: 'C-03', role: 'Requester', siteIds: ['S-A'], from: iso(-90 * 24), status: 'Active', verifiedBy: 'U-SUP-A', source: 'Synthetic demo invite (verified for demo)' },
    { id: 'PM-03', userId: 'U-CUS', customerId: 'C-04', role: 'Requester', siteIds: ['S-B'], from: iso(-300 * 24), to: iso(-20 * 24), status: 'Revoked', verifiedBy: 'U-SUP-B', source: 'Synthetic demo invite', reason: 'Contact moved to another account (demo)' },
  ];
  const rep = (key: string, x: Partial<FaultReport> & Pick<FaultReport, 'symptom' | 'impact' | 'receivedAt'>, reporter = 'U-CUS', customerId = 'C-01'): FaultReport => {
    db.counters.RPT = (db.counters.RPT ?? 0) + 1;
    const u = db.users.find((y) => y.id === reporter)!;
    const r: FaultReport = { id: `RPT-${String(db.counters.RPT).padStart(4, '0')}`, channel: 'Customer portal', reporterUserId: reporter, reporterName: u.name, customerId, observedAt: x.receivedAt, attachments: [], validation: x.assetId ? 'Valid' : 'Needs information', missing: x.assetId ? [] : ['Equipment ID'], idempotencyKey: `seed-portal-${key}`, contactPreference: 'In-app', ...x };
    db.reports.push(r);
    return r;
  };
  const a = rep('a', { assetId: 'GPU-024', assetText: 'GPU-024', siteId: 'S-A', incidentId: 'F-101', receivedAt: iso(-2.8), location: 'Stand 14 (demo)', symptom: 'Unit tripped twice during start-up and will not supply power now.', impact: 'Unavailable',
    portal: { requestType: 'Equipment issue', siteId: 'S-A' } });
  const b = rep('b', { assetId: 'PBT-402', assetText: 'PBT-402', siteId: 'S-B', receivedAt: iso(-21), location: 'Pushback line B (demo)', symptom: 'Shear pin keeps failing on pushback; tractor withdrawn by our operator.', impact: 'Unavailable',
    portal: { requestType: 'Equipment issue', siteId: 'S-B', linkedWorkOrderIds: ['WO-022'] } });
  const c = rep('c', { assetId: 'GPU-024', assetText: 'GPU-024', siteId: 'S-A', incidentId: 'F-096', receivedAt: iso(-11 * 24), location: 'Stand 9 (demo)', symptom: 'Output voltage alarm during aircraft supply; unit stopped.', impact: 'Unavailable',
    portal: { requestType: 'Equipment issue', siteId: 'S-A' } });
  const d = rep('d', { receivedAt: iso(-5), location: 'Remote apron (demo)', assetText: 'blue belt loader near gate', symptom: 'One of our belt loaders makes a grinding noise when the belt runs. Not sure of the unit number.', impact: 'Reduced availability',
    portal: { requestType: 'Equipment issue', siteId: 'S-B' } });
  const f = rep('f', { assetId: 'BLT-205', assetText: 'BLT-205', siteId: 'S-A', receivedAt: iso(-30), location: 'Baggage hall A (demo)', symptom: 'Belt slipping under load on the conveyor.', impact: 'Reduced availability',
    portal: { requestType: 'Equipment issue', siteId: 'S-A', linkedWorkOrderIds: ['WO-024'] } }, 'U-CUS-B', 'C-03');
  let n = 0;
  const msg = (reportId: string, side: 'Customer' | 'TCT', kind: import('../domain/types').CaseMessage['kind'], authorId: string, text: string, h: number, extra: Partial<import('../domain/types').CaseMessage> = {}) =>
    db.caseMessages.push({ id: `MSG-${String(++n).padStart(4, '0')}`, reportId, side, kind, authorId, text, at: iso(h), idempotencyKey: `seed-msg-${n}`, attachments: [], ...extra });
  db.caseMessages = [];
  msg(b.id, 'TCT', 'Shared update', 'U-SUP-B', 'We have started work on PBT-402. A replacement part is needed; we will update you when its availability is confirmed.', -12);
  msg(b.id, 'Customer', 'Status inquiry', 'U-CUS', 'Any news on the part for PBT-402?', -3, { readByTctAt: iso(-2.5) });
  msg(d.id, 'TCT', 'Clarification request', 'U-SUP-B', 'Could you share the unit number painted on the side of the loader, or a photo of its label?', -4);
  msg(c.id, 'TCT', 'Shared update', 'U-SUP-A', 'Service on GPU-024 is complete and the unit was released after quality review.', -10 * 24, { readByCustomerAt: iso(-9 * 24) });
  db.counters.MSG = n;
  db.publications = [
    { id: 'PUB-001', customerId: 'C-01', siteId: 'S-A', assetId: 'GPU-024', workOrderId: 'WO-026', reportId: c.id, title: 'Service report: GPU-024 output voltage fault', revision: 1, status: 'Revoked', summary: 'Output contactor replaced; output tests passed.', outcome: 'Released for use after quality review.', preparedBy: 'U-SUP-A', preparedAt: iso(-10 * 24), publishedBy: 'U-QA', publishedAt: iso(-10 * 24 + 2), revokedBy: 'U-QA', revokedAt: iso(-9 * 24), revokeReason: 'Superseded: wrong completion date (corrected in revision 2)', version: 2 },
    { id: 'PUB-002', customerId: 'C-01', siteId: 'S-A', assetId: 'GPU-024', workOrderId: 'WO-026', reportId: c.id, title: 'Service report: GPU-024 output voltage fault', revision: 2, status: 'Published', summary: 'Output contactor replaced; output tests passed; unit inspected by quality.', outcome: 'Released for use after quality review.', preparedBy: 'U-SUP-A', preparedAt: iso(-9 * 24), publishedBy: 'U-QA', publishedAt: iso(-9 * 24 + 1), version: 1 },
    { id: 'PUB-003', customerId: 'C-01', siteId: 'S-B', assetId: 'PST-302', workOrderId: 'WO-019', title: 'Service report: PST-302 (draft)', revision: 1, status: 'Draft', summary: 'Work in progress; not approved.', outcome: 'Not released.', preparedBy: 'U-SUP-B', preparedAt: iso(-2), version: 1 },
    { id: 'PUB-004', customerId: 'C-03', siteId: 'S-B', assetId: 'BTT-103', workOrderId: 'WO-027', title: 'Service report: BTT-103', revision: 1, status: 'Published', summary: 'Drive belt adjusted; road test passed.', outcome: 'Released for use after quality review.', preparedBy: 'U-SUP-B', preparedAt: iso(-20), publishedBy: 'U-QA', publishedAt: iso(-19), version: 1 },
  ];
  db.feedback = [];
  const note = (cid: string, uid: string | undefined, title: string, body: string, link: { kind: 'report' | 'publication'; id: string }, h: number, read = false) => {
    db.counters.N = (db.counters.N ?? 0) + 1;
    db.notifications.push({ id: `N-${String(db.counters.N).padStart(3, '0')}`, at: iso(h), toRole: 'customer', title, body, severity: 'info', link, ruleId: 'AR-80', read, dedupeKey: `portal-seed:${title}`, toCustomerId: cid, toUserId: uid });
  };
  note('C-01', undefined, `Request ${a.id} received`, 'Your request is recorded and routed to the maintenance team.', { kind: 'report', id: a.id }, -2.8);
  note('C-01', undefined, `Question about ${d.id}`, 'TCT asked for the unit number. Reply in the request thread.', { kind: 'report', id: d.id }, -4);
  note('C-01', undefined, 'Report published: GPU-024', 'Service report revision 2 is available in Reports.', { kind: 'publication', id: 'PUB-002' }, -9 * 24 + 1, true);
  note('C-03', 'U-CUS-B', `Update on ${f.id}`, 'Work is done and under quality review. The equipment is not yet released.', { kind: 'report', id: f.id }, -6);
  db.knowledge = [...db.knowledge,
    guide('KB-CUS-001', 'Customer portal guide: requests and statuses (demo)', [
      ['How to request service', 'Choose an equipment unit from your account, or report unknown equipment at a site you are authorized for. Describe what you observed, add photos if you have them, review the summary and submit. You receive a reference after the request is saved.'],
      ['Status meanings', 'Received means recorded. Under Review means a coordinator is assessing it. Information Needed means TCT asked you a question. Quality Review means work is done but the equipment is not yet released. Service Completed means an authorized reviewer released it.'],
      ['Times and targets', 'The portal shows a completion time only when TCT has confirmed one. Agreed service targets are shown only where your approved service schedule defines them; a target is not a forecast.'],
    ], at),
    guide('KB-CUS-002', 'Customer portal guide: safety and urgent concerns (demo)', [
      ['Urgent safety concerns', 'If equipment appears unsafe, stop using it and follow your site safety procedure and contact authorized site personnel. The portal cannot give safety clearance or repair instructions.'],
      ['Reports and documents', 'Approved service reports appear in Reports and can be downloaded there. The portal cannot email reports to addresses typed in chat.'],
    ], at),
  ];
  db.automationRules = [...db.automationRules, ...structuredClone(M11_RULES)];
}
