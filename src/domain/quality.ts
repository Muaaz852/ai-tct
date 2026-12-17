/**
 * M08 quality domain (pure). Review acceptance and equipment release are separate
 * decisions. Release eligibility is a deterministic gate over the shared records:
 * every linked job, review, finding, hold, incident and the actor's authority.
 * Nothing here (or in AI) can mark equipment safe or released.
 */
import { ms, nowMs } from './clock';
import { incidentState } from './incidents';
import { siteScope } from './rbac';
import type { Asset, DB, ID, Inspection, InspectionTemplate, QualityReview, ReviewAuthority, User, WorkOrder } from './types';
import { latestSubmission, reviewOf, submissionGaps } from './workorders';

export const ACTIVE_JOB = ['Assigned', 'In Progress', 'On Hold', 'Correction Required'];

/** The approved template revision that applies to an asset type, if any. */
export const templateFor = (db: DB, a: Asset | undefined): InspectionTemplate | undefined =>
  a ? db.qTemplates.filter((t) => t.status === 'Approved' && t.appliesTo.includes(a.typeId)).sort((x, y) => y.revision - x.revision)[0] : undefined;
export const templateOf = (db: DB, ins: Inspection) => db.qTemplates.find((t) => t.id === ins.templateId && t.revision === ins.templateRevision);
export const inspectionFor = (db: DB, woId: ID) => [...db.inspections].reverse().find((i) => i.workOrderId === woId && i.state !== 'Cancelled');

export function authorityOf(db: DB, userId: ID, kind: ReviewAuthority['kind'], a: Asset | undefined, at = nowMs()) {
  const all = db.authorities.filter((x) => x.userId === userId && x.kind === kind);
  const valid = all.find((x) => !x.revokedAt && ms(x.validFrom) <= at && ms(x.expiresAt) > at && !!a && x.siteIds.includes(a.siteId) && (x.typeIds.includes('ALL') || x.typeIds.includes(a.typeId)));
  const why = valid ? undefined : !all.length ? `No ${kind.toLowerCase()} authority on record` : all.some((x) => x.revokedAt) ? `${kind} authority revoked` : all.some((x) => ms(x.expiresAt) <= at) ? `${kind} authority expired` : `${kind} authority does not cover ${a?.siteId}/${a?.typeId}`;
  return { valid, why };
}

/** The user who did the work (submitter or assigned technician) cannot review or release it. */
export function independent(db: DB, userId: ID, w: WorkOrder) {
  const u = db.users.find((x) => x.id === userId);
  const subs = db.woSubmissions.filter((s) => s.workOrderId === w.id).map((s) => s.submittedBy);
  // Anyone who recorded inspection results on this job performed part of the work.
  const recorders = db.inspections.filter((i) => i.workOrderId === w.id).flatMap((i) => i.results.map((r) => r.by));
  return !subs.includes(userId) && !recorders.includes(userId) && !(u?.technicianId && u.technicianId === w.assignedTechnicianId);
}

export function eligibleReviewers(db: DB, review: QualityReview) {
  const w = db.workOrders.find((x) => x.id === review.workOrderId)!;
  const a = db.assets.find((x) => x.id === review.assetId);
  return db.users.filter((u) => u.role !== 'customer').map((u) => {
    const auth = authorityOf(db, u.id, 'Inspector', a);
    const ind = independent(db, u.id, w);
    return { user: u, eligible: !!auth.valid && ind, reason: !auth.valid ? auth.why! : !ind ? 'Not independent: worked on this job' : 'Eligible', authorityId: auth.valid?.id };
  }).filter((x) => x.eligible || db.authorities.some((y) => y.userId === x.user.id));
}

/** Current review revision for a job; stale if its revision is not the latest submission. */
export function reviewState(db: DB, w: WorkOrder) {
  const rv = reviewOf(db, w.id);
  const sub = latestSubmission(db, w.id);
  const ins = inspectionFor(db, w.id);
  const tpl = ins ? templateOf(db, ins) : templateFor(db, db.assets.find((a) => a.id === w.assetId));
  const findings = db.qFindings.filter((f) => f.workOrderId === w.id);
  return { rv, sub, ins, tpl, open: findings.filter((f) => f.status === 'Open'), findings, stale: !!rv && !!sub && (rv.revision ?? sub.version) !== sub.version };
}

/** Required inspection items/evidence recorded (completeness, not pass/fail). */
export function inspectionGaps(db: DB, ins: Inspection | undefined): string[] {
  if (!ins) return ['No inspection record for this submission'];
  const tpl = templateOf(db, ins);
  if (!tpl) return [`Template ${ins.templateId} rev ${ins.templateRevision} not found`];
  const out: string[] = [];
  for (const it of tpl.items) {
    const r = ins.results.find((x) => x.itemId === it.id);
    if (it.required && !r) out.push(`${it.id} not recorded`);
    if (r?.outcome === 'Not applicable' && !it.naAllowed) out.push(`${it.id}: not applicable is not permitted by the template`);
    if (r?.outcome === 'Not applicable' && (r.note ?? '').trim().length < 5) out.push(`${it.id}: not-applicable reason missing`);
    if (it.evidenceRequired && r && r.outcome !== 'Not applicable' && !(r.evidenceId && db.woEvidence.some((e) => e.id === r.evidenceId && e.workOrderId === ins.workOrderId))) out.push(`${it.id}: required evidence missing or not linked to ${ins.workOrderId}`);
  }
  return out;
}
export const inspectionDeviations = (ins: Inspection | undefined) => (ins?.results ?? []).filter((r) => r.outcome === 'Not as required' || r.outcome === 'Not observed');

export type GateState = 'Satisfied' | 'Blocked' | 'Unknown' | 'Not applicable';
export interface Gate { label: string; state: GateState; detail: string; owner?: string }
/** S08 release gate: deterministic, read-only. `actor` adds authority and independence gates. */
export function releaseAssessment(db: DB, assetId: ID, actor?: User) {
  const a = db.assets.find((x) => x.id === assetId);
  const gates: Gate[] = [];
  if (!a) return { asset: a, gates: [{ label: 'Asset exists', state: 'Blocked', detail: `${assetId} not found` }] as Gate[], eligible: false, jobs: [] as WorkOrder[] };
  const g = (label: string, ok: boolean | null, detail: string, owner?: string) => gates.push({ label, state: ok === null ? 'Not applicable' : ok ? 'Satisfied' : 'Blocked', detail, owner });
  g('Asset is awaiting authorized release', a.availability === 'Awaiting Authorized Release', a.availability);
  const jobs = db.workOrders.filter((w) => w.assetId === a.id && w.status === 'Awaiting Review');
  const active = db.workOrders.filter((w) => w.assetId === a.id && ACTIVE_JOB.includes(w.status));
  g('No other active work on the asset', !active.length, active.length ? active.map((w) => `${w.id} ${w.status}`).join(', ') : 'None', 'Supervisor');
  g('Submitted work exists for review', jobs.length > 0, jobs.map((w) => w.id).join(', ') || 'No job awaiting review');
  for (const w of jobs) {
    const s = reviewState(db, w);
    g(`${w.id}: review accepted on current version`, s.rv?.status === 'Approved' && s.sub?.outcome === 'Accepted' && !s.stale, s.sub ? `v${s.sub.version} ${s.sub.outcome}` : 'No submission', 'Quality inspector');
    g(`${w.id}: no open findings`, !s.open.length, s.open.length ? s.open.map((f) => `${f.id} ${f.description}`).join('; ') : 'None open', 'Assigned technician');
    const gaps = submissionGaps(db, w);
    g(`${w.id}: record complete (tasks, evidence, labor, parts)`, !gaps.length, gaps.join('; ') || 'Complete', 'Assigned technician');
  }
  const holds = db.holds.filter((h) => h.assetId === a.id && h.state === 'Active');
  g('No active equipment holds', !holds.length, holds.length ? holds.map((h) => `${h.id} ${h.reason} (owner: ${h.ownerRole})`).join('; ') : 'None', holds[0] ? holds[0].ownerRole : undefined);
  const incidents = db.faults.filter((f) => f.assetId === a.id && !['Resolved', 'Cancelled / Duplicate', 'Awaiting Verification'].includes(incidentState(db, f)) && !jobs.some((w) => w.id === f.workOrderId));
  g('No unrelated open incidents', !incidents.length, incidents.map((f) => `${f.id} ${incidentState(db, f)}`).join(', ') || 'None', 'Supervisor');
  if (actor) {
    const auth = authorityOf(db, actor.id, 'Release', a);
    g('Your release authority covers this asset', !!auth.valid, auth.valid ? `${auth.valid.id}, valid to ${auth.valid.expiresAt.slice(0, 10)}` : auth.why!);
    const inspectors = jobs.map((w) => reviewOf(db, w.id)?.decidedBy).filter(Boolean) as ID[];
    const need = jobs.some((w) => reviewState(db, w).tpl?.independentRelease ?? true);
    g('Independent of the work and the accepting inspector', need ? jobs.every((w) => independent(db, actor.id, w)) && !inspectors.includes(actor.id) : null, need ? 'Template requires an independent release reviewer' : 'Not required by template');
  }
  return { asset: a, gates, jobs, holds, eligible: gates.every((x) => x.state !== 'Blocked' && x.state !== 'Unknown') };
}

/** S01 KPIs from real records (unique assets separated from review counts). */
export function qualityMetrics(db: DB, user: User) {
  const sites = siteScope(user, db);
  const jobs = db.workOrders.filter((w) => sites.includes(w.siteId));
  const pending = jobs.filter((w) => w.status === 'Awaiting Review' && latestSubmission(db, w.id)?.outcome === 'Pending');
  const accepted = jobs.filter((w) => w.status === 'Awaiting Review' && latestSubmission(db, w.id)?.outcome === 'Accepted');
  const assetsAwaiting = db.assets.filter((a) => sites.includes(a.siteId) && a.lifecycle === 'Active' && a.availability === 'Awaiting Authorized Release');
  const blocked = assetsAwaiting.filter((a) => !releaseAssessment(db, a.id).eligible);
  const ageH = (w: WorkOrder) => (nowMs() - ms(latestSubmission(db, w.id)?.submittedAt ?? w.createdAt)) / 3600_000;
  return {
    pending, accepted, overdue: pending.filter((w) => ageH(w) > 12), corrections: jobs.filter((w) => w.status === 'Correction Required'),
    openFindings: db.qFindings.filter((f) => f.status === 'Open' && jobs.some((w) => w.id === f.workOrderId)),
    assetsAwaiting, blocked, holds: db.holds.filter((h) => h.state === 'Active' && sites.includes(h.siteId)),
    released: db.releases.filter((r) => sites.includes(r.siteId) && ms(r.at) > nowMs() - 7 * 86400_000), ageH,
  };
}
