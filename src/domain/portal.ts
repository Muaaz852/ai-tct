/**
 * M11 customer portal scope and customer-facing projection. Everything a customer sees is
 * derived here from the shared M02/M03/M05/M06/M08/M10 records through an allowlist:
 * no second copy of requests, jobs or statuses. Scope comes only from an Active, in-date
 * PortalMembership; a shared site never grants another customer's equipment or cases.
 */
import { fmtDateTime, ms, nowISO, nowMs } from './clock';
import { activeService, statusOf } from './customers';
import { linkedJobs } from './incidents';
import type { Asset, CommitmentInstance, DB, FaultReport, ID, PortalMembership, User, WorkOrder } from './types';

export type PortalStatus = 'Received' | 'Under Review' | 'Information Needed' | 'Service Planned' | 'Work In Progress' | 'Waiting for Update' | 'Quality Review' | 'Service Completed' | 'Cancelled / Withdrawn';
export const PORTAL_STEPS: PortalStatus[] = ['Received', 'Under Review', 'Service Planned', 'Work In Progress', 'Quality Review', 'Service Completed'];
export const STATUS_HELP: Record<PortalStatus, string> = {
  Received: 'Your request is recorded and has a reference. No technician is assigned by this step.',
  'Under Review': 'A TCT coordinator is reviewing the request.',
  'Information Needed': 'TCT asked you a question. Reply in the request thread.',
  'Service Planned': 'Maintenance has a confirmed plan. Times are shown only when TCT has confirmed them.',
  'Work In Progress': 'Maintenance work has started.',
  'Waiting for Update': 'Work is paused while a dependency is resolved. TCT will update you.',
  'Quality Review': 'Work is done and is being reviewed. The equipment is not yet released for use.',
  'Service Completed': 'The service outcome is confirmed and the equipment was released by an authorized reviewer.',
  'Cancelled / Withdrawn': 'The request was closed without further work.',
};

export function membershipOf(db: DB, user: User, at = nowMs()): PortalMembership | undefined {
  if (user.role !== 'customer') return undefined;
  return db.portalMemberships.find((m) => m.userId === user.id && m.status === 'Active' && ms(m.from) <= at && (!m.to || at < ms(m.to)));
}
export const portalAssetVisible = (db: DB, m: PortalMembership | undefined, a?: Asset) =>
  !!m && !!a && a.lifecycle !== 'Retired' && activeService(db, a.id)?.serviceCustomerId === m.customerId && m.siteIds.includes(a.siteId);
export const portalAssets = (db: DB, user: User) => { const m = membershipOf(db, user); return db.assets.filter((a) => portalAssetVisible(db, m, a)); };

/** Customer portal requests: own requests for requesters, account-wide (within granted sites) for representatives. */
export function requestVisible(db: DB, user: User, r?: FaultReport) {
  const m = membershipOf(db, user);
  if (!m || !r || r.channel !== 'Customer portal' || r.customerId !== m.customerId) return false;
  const site = r.siteId ?? r.portal?.siteId;
  if (!site || !m.siteIds.includes(site)) return false;
  if (r.assetId && !portalAssetVisible(db, m, db.assets.find((a) => a.id === r.assetId))) return false;
  return m.role === 'Account representative' || r.reporterUserId === user.id;
}
export const portalRequests = (db: DB, user: User) => db.reports.filter((r) => requestVisible(db, user, r)).sort((a, b) => b.receivedAt.localeCompare(a.receivedAt));

export function jobsFor(db: DB, r: FaultReport): WorkOrder[] {
  const f = r.incidentId ? db.faults.find((x) => x.id === r.incidentId) : undefined;
  const ids = new Set([...(f ? linkedJobs(db, f).map((w) => w.id) : []), ...(r.portal?.linkedWorkOrderIds ?? [])]);
  return db.workOrders.filter((w) => ids.has(w.id));
}
const openQuestion = (db: DB, r: FaultReport) => db.caseMessages.some((m) => m.reportId === r.id && m.kind === 'Clarification request' && !m.answered);
const histAt = (w: WorkOrder, to: string) => w.history.filter((h) => h.to === to).map((h) => h.at).sort().pop();

export interface Milestone { step: PortalStatus; at?: ISO; source?: string }
type ISO = string;
/** Customer-facing state from verified source events only. Never from AI text or a draft plan. */
export function portalStatus(db: DB, r: FaultReport) {
  const f = r.incidentId ? db.faults.find((x) => x.id === r.incidentId) : undefined;
  const jobs = jobsFor(db, r);
  const a = r.assetId ? db.assets.find((x) => x.id === r.assetId) : undefined;
  const ms_: Milestone[] = [{ step: 'Received', at: r.receivedAt, source: `Request ${r.id} recorded` }];
  const reviewAt = [f?.acknowledgedAt, f?.triagedAt, db.caseMessages.find((m) => m.reportId === r.id && m.side === 'TCT')?.at, ...jobs.map((w) => w.createdAt)].filter((x): x is string => !!x).map((x) => (x < r.receivedAt ? r.receivedAt : x)).sort()[0]; // a job that predates the request means review was already under way
  if (reviewAt) ms_.push({ step: 'Under Review', at: reviewAt, source: 'Coordinator review recorded' });
  const slot = db.planSlots.find((s) => s.status === 'Published' && jobs.some((w) => w.id === s.workOrderId));
  if (slot) ms_.push({ step: 'Service Planned', at: slot.createdAt, source: 'Published maintenance plan' });
  const started = jobs.map((w) => w.repairStartedAt ?? histAt(w, 'In Progress')).filter(Boolean).sort()[0];
  if (started) ms_.push({ step: 'Work In Progress', at: started, source: 'Work start recorded' });
  const review = jobs.map((w) => histAt(w, 'Awaiting Review') ?? w.technicianCompletedAt).filter(Boolean).sort()[0];
  if (review) ms_.push({ step: 'Quality Review', at: review, source: 'Work submitted for quality review' });
  const rel = db.releases.find((x) => jobs.some((w) => x.workOrderIds.includes(w.id)));
  const allClosed = jobs.length > 0 && jobs.every((w) => w.status === 'Closed' || w.status === 'Cancelled') && jobs.some((w) => w.status === 'Closed');
  const done = allClosed; // a Closed job has passed M05/M08 review; release records exist only for M08-era closures
  if (done) ms_.push({ step: 'Service Completed', at: rel?.at ?? jobs.map((w) => w.closedAt).filter(Boolean).sort().pop(), source: rel ? 'Authorized release recorded (M08)' : 'Job closed after quality review' });

  let status: PortalStatus;
  const wd = r.portal?.withdrawal?.status === 'Approved';
  const cancelled = wd || (jobs.length > 0 && jobs.every((w) => w.status === 'Cancelled')) || (f && !jobs.length && f.resolvedAt && !done);
  if (cancelled) status = 'Cancelled / Withdrawn';
  else if (done) status = 'Service Completed';
  else if (openQuestion(db, r)) status = 'Information Needed';
  else if (jobs.some((w) => w.status === 'Awaiting Review' || w.status === 'Correction Required') || (a?.availability === 'Awaiting Authorized Release' && jobs.some((w) => w.status !== 'Cancelled'))) status = 'Quality Review';
  else if (jobs.some((w) => w.status === 'On Hold')) status = 'Waiting for Update';
  else if (jobs.some((w) => w.status === 'In Progress')) status = 'Work In Progress';
  else if (slot) status = 'Service Planned';
  else if (reviewAt) status = 'Under Review';
  else status = 'Received';
  const last = ms_.filter((m) => m.at).sort((x, y) => x.at!.localeCompare(y.at!)).pop()!;
  const shared = db.caseMessages.filter((m) => m.reportId === r.id && m.side === 'TCT').sort((x, y) => x.at.localeCompare(y.at)).pop();
  const lastVerified = shared && shared.at > last.at! ? { at: shared.at, source: `TCT ${shared.kind.toLowerCase()}` } : { at: last.at!, source: last.source! };
  const ageH = (nowMs() - ms(lastVerified.at)) / 3_600_000;
  const next = status === 'Information Needed' ? 'Reply to the question from TCT in this request.' : status === 'Service Completed' ? 'You can view the approved report if one is published and leave optional feedback.'
    : status === 'Cancelled / Withdrawn' ? 'No further action.' : 'No action needed from you. TCT will update this request.';
  return { status, milestones: ms_, lastVerified, stale: ageH > 24 && !['Service Completed', 'Cancelled / Withdrawn'].includes(status), next, eta: 'No confirmed completion time' as const, asOf: nowISO() };
}

/** Customer-visible commitment: only an engine instance from an approved rule; never a forecast. */
export function portalCommitment(db: DB, r: FaultReport): { text: string; instance?: CommitmentInstance } {
  const inst = jobsFor(db, r).map((w) => db.commitmentInstances.find((i) => i.key === `Restoration:${w.id}`)).find(Boolean);
  if (!inst) return { text: 'No service target is configured for this request. Ask your TCT coordinator if you expect one.' };
  const st = statusOf(db, inst);
  if (st === 'Not configured' || st === 'Review required') return { text: 'Service target not configured; your TCT coordinator will confirm.', instance: inst };
  const word = st === 'Met' ? 'met' : st === 'Missed' ? 'missed' : st === 'Overdue' ? 'past the target time' : 'open';
  return { text: `Agreed restoration target: ${fmtDateTime(inst.adjustedDue)} (${inst.basis === 'Business' ? 'working hours' : 'elapsed hours'} under your approved service schedule). This is a target, not a forecast. Target ${word}.`, instance: inst };
}

export const portalReports = (db: DB, user: User) => {
  const m = membershipOf(db, user);
  return db.publications.filter((p) => !!m && p.status === 'Published' && p.customerId === m.customerId && m.siteIds.includes(p.siteId) && portalAssetVisible(db, m, db.assets.find((a) => a.id === p.assetId)));
};
export const portalInbox = (db: DB, user: User) => {
  const m = membershipOf(db, user);
  return db.notifications.filter((n) => !!m && n.toCustomerId === m.customerId && (!n.toUserId || n.toUserId === user.id)).sort((a, b) => b.at.localeCompare(a.at));
};
export const threadFor = (db: DB, user: User, reportId: ID) => (requestVisible(db, user, db.reports.find((r) => r.id === reportId)) ? db.caseMessages.filter((m) => m.reportId === reportId).sort((a, b) => a.at.localeCompare(b.at)) : []);
