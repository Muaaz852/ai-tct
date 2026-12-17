/**
 * M11 portal actions through the shared preview → confirm checks (operations.ts dispatches).
 * Customer actions: submit a request (one M03 intake, idempotent by submit key), reply /
 * status inquiry / withdrawal request, feedback. Internal actions (HUMAN_ONLY): customer-
 * visible clarification, report publication or revocation, withdrawal decision.
 * Nothing here changes equipment availability, creates jobs or sends external messages.
 */
import { nowISO, nowMs } from '../domain/clock';
import { membershipOf, portalAssetVisible, portalReports, portalStatus, requestVisible } from '../domain/portal';
import { can, inScope, type Permission } from '../domain/rbac';
import type { ActionPreviewRecord, ActionType, AuditEntry, CaseMessage, DB, FaultReport, ID, Notification, PortalRequestType, User } from '../domain/types';
import { nextId, store } from '../data/store';
import { internalLeaks } from './customers';
import { ActionError } from './errors';
import { previewReportIntake, writeReport } from './incidents';
import type { Receipt } from './operations';

export const PORTAL_ACTIONS = ['portal_request_submit', 'portal_reply', 'portal_feedback', 'portal_clarify', 'portal_publish', 'portal_withdraw_decide'] as const;
export const isPortalAction = (a: string): boolean => (PORTAL_ACTIONS as readonly string[]).includes(a);
export const PORTAL_HUMAN_ONLY: ActionType[] = ['portal_clarify', 'portal_publish', 'portal_withdraw_decide'];
export const PORTAL_ACTION_LABEL: Record<string, string> = {
  portal_request_submit: 'Submit service request', portal_reply: 'Send message on request', portal_feedback: 'Submit service feedback',
  portal_clarify: 'Ask the customer a question', portal_publish: 'Publish or revoke customer report', portal_withdraw_decide: 'Decide withdrawal request',
};
const PERM: Record<string, Permission> = {
  portal_request_submit: 'customer.portal', portal_reply: 'customer.portal', portal_feedback: 'customer.portal',
  portal_clarify: 'cust.comm', portal_publish: 'portal.publish', portal_withdraw_decide: 'cust.manage',
};
export const REQUEST_TYPES: PortalRequestType[] = ['Equipment issue', 'Maintenance service', 'Inspection request', 'Information or support'];
const DENIED = 'Not available to your account.';
type Check = ActionPreviewRecord['checks'][number];
type EvalInput = { actionType: ActionType; target: ActionPreviewRecord['target']; params?: Record<string, unknown> };
const str = (v: unknown) => String(v ?? '').trim();
const reportOf = (db: DB, id: ID) => db.reports.find((r) => r.id === id);
const attachmentsOf = (v: unknown): FaultReport['attachments'] => (Array.isArray(v) ? v.filter((x) => x && typeof x === 'object').map((x) => ({ name: str(x.name), type: str(x.type), sizeKb: Number(x.sizeKb) || 0, kind: (['photo', 'document', 'voice'].includes(x.kind) ? x.kind : 'document') as 'photo' })) : []);
const intakeOf = (p: Record<string, unknown>) => ({ channel: 'Customer portal' as const, assetText: str(p.assetId) || undefined, location: str(p.location), observedAt: str(p.observedAt) || undefined, symptom: str(p.symptom),
  impact: (str(p.impact) || 'Uncertain') as FaultReport['impact'], attachments: attachmentsOf(p.attachments), requestedAction: str(p.requestType), contactPreference: 'In-app' as const, submitKey: str(p.submitKey),
  transcript: str(p.transcript) || undefined, transcriptSimulated: p.transcript ? true : undefined, aiAccepted: p.aiDrafted === true ? true : undefined });

export function portalTargetVersion(db: DB, t: ActionPreviewRecord['target']): string {
  if (t.kind === 'report') { const r = reportOf(db, t.id); return r ? `rp:${db.caseMessages.filter((m) => m.reportId === r.id).length}|${r.portal?.withdrawal?.status ?? 'none'}|${portalStatus(db, r).status}` : 'missing'; }
  if (t.kind === 'publication') { const p = db.publications.find((x) => x.id === t.id); return `pub:${p?.version}|${p?.status}`; }
  return 'new';
}

export function evaluatePortal(db: DB, user: User, input: EvalInput) {
  const p = input.params ?? {};
  const checks: Check[] = [];
  const warnings: string[] = [];
  const changes: string[] = [];
  const perm = PERM[input.actionType];
  let siteId: ID | undefined;
  let notFound: string | undefined;
  const m = membershipOf(db, user);
  const own = (id: ID) => { const r = reportOf(db, id); if (!requestVisible(db, user, r)) { notFound = DENIED; return undefined; } return r; };
  switch (input.actionType) {
    case 'portal_request_submit': {
      checks.push({ label: 'Your portal access is active', ok: !!m, detail: m ? `${m.id} · ${m.role}` : 'No active membership' });
      if (!m) break;
      const site = str(p.siteId);
      const a = str(p.assetId) ? db.assets.find((x) => x.id === str(p.assetId).toUpperCase()) : undefined;
      checks.push({ label: 'Site is one you are authorized for', ok: m.siteIds.includes(site), detail: site || 'Choose a site' });
      if (str(p.assetId)) checks.push({ label: 'Equipment is on your account', ok: portalAssetVisible(db, m, a) && a!.siteId === site, detail: portalAssetVisible(db, m, a) ? a!.id : 'Not found or unavailable to your account' });
      checks.push({ label: 'Request type chosen', ok: REQUEST_TYPES.includes(str(p.requestType) as PortalRequestType), detail: str(p.requestType) || 'Choose a type' });
      const pre = previewReportIntake(db, user, intakeOf(p));
      checks.push({ label: 'Description of what you observed', ok: !pre.errors.symptom, detail: pre.errors.symptom ?? 'OK' });
      checks.push({ label: 'Attachments are allowed types and sizes', ok: !pre.errors.attachments, detail: pre.errors.attachments ?? `${attachmentsOf(p.attachments).length} file(s)` });
      if (pre.errors.observedAt) checks.push({ label: 'Observed time is valid', ok: false, detail: pre.errors.observedAt });
      checks.push({ label: 'Submit key present (prevents duplicates)', ok: str(p.submitKey).length >= 6, detail: str(p.submitKey) || 'Missing' });
      if (db.reports.some((r) => r.idempotencyKey === str(p.submitKey))) warnings.push('This request was already received. Confirming returns the same reference; nothing new is created.');
      if (/(fire|smok|injur|fuel leak|spark|unsafe|burn)/i.test(str(p.symptom))) warnings.push('If anyone is in danger, follow your site safety procedure and contact authorized site personnel now. This request is flagged for urgent triage.');
      if (!a) warnings.push('Equipment not identified: a coordinator will confirm which unit this is. No equipment record is created.');
      changes.push(`Record your request (${(str(p.requestType) || 'service').toLowerCase()})${a ? ` for ${a.id}` : ' (equipment to be confirmed)'} at ${db.sites.find((s) => s.id === site)?.name ?? site}`, 'Route it to the TCT maintenance team for review', 'Equipment status is not changed and no job is started by this request');
      break;
    }
    case 'portal_reply': {
      const r = own(input.target.id); if (!r) break;
      const kind = str(p.kind) || 'Customer reply';
      const st = portalStatus(db, r).status;
      checks.push({ label: 'Message type allowed', ok: ['Customer reply', 'Status inquiry', 'Withdrawal request'].includes(kind), detail: kind });
      checks.push({ label: 'Message text (3–2000 characters)', ok: str(p.text).length >= 3 && str(p.text).length <= 2000, detail: `${str(p.text).length} characters` });
      checks.push({ label: 'Message key present', ok: str(p.key).length >= 6, detail: str(p.key) || 'Missing' });
      if (kind === 'Withdrawal request') {
        checks.push({ label: 'Request is still open', ok: !['Service Completed', 'Cancelled / Withdrawn'].includes(st), detail: st });
        checks.push({ label: 'No withdrawal already pending', ok: r.portal?.withdrawal?.status !== 'Requested', detail: r.portal?.withdrawal?.status ?? 'None' });
        warnings.push('A coordinator reviews withdrawal. Work already done and its history are kept.');
      }
      changes.push(`Add your ${kind.toLowerCase()} to ${r.id}; TCT is notified in the portal. Nothing is sent by email or SMS.`);
      break;
    }
    case 'portal_feedback': {
      const r = own(input.target.id); if (!r) break;
      const st = portalStatus(db, r).status;
      checks.push({ label: 'Service is completed', ok: st === 'Service Completed', detail: st });
      checks.push({ label: 'Rating from 1 to 5', ok: [1, 2, 3, 4, 5].includes(Number(p.rating)), detail: str(p.rating) || 'Choose a rating' });
      checks.push({ label: 'Not already submitted for this request', ok: !db.feedback.some((x) => x.reportId === r.id && x.userId === user.id), detail: r.id });
      changes.push(`Record feedback for ${r.id}. Feedback does not change the service record or any agreed target.`);
      break;
    }
    case 'portal_clarify': case 'portal_withdraw_decide': {
      const r = reportOf(db, input.target.id);
      if (!r || r.channel !== 'Customer portal') { notFound = `Customer request ${input.target.id} not found.`; break; }
      siteId = r.siteId ?? r.portal?.siteId;
      if (input.actionType === 'portal_clarify') {
        const leaks = internalLeaks(db, str(p.text));
        checks.push({ label: 'Customer-safe question (no internal details)', ok: str(p.text).length >= 10 && leaks.length === 0, detail: leaks.length ? `Remove: ${leaks.join(', ')}` : 'OK' });
        changes.push(`Post a question to the customer on ${r.id}; they see it in the request thread and inbox.`);
      } else {
        checks.push({ label: 'A withdrawal is pending', ok: r.portal?.withdrawal?.status === 'Requested', detail: r.portal?.withdrawal?.status ?? 'None' });
        checks.push({ label: 'Decision and note recorded', ok: ['approve', 'decline'].includes(str(p.decision)) && str(p.note).length >= 5, detail: str(p.decision) || 'Choose' });
        const open = db.workOrders.filter((w) => (r.portal?.linkedWorkOrderIds ?? []).includes(w.id) && !['Closed', 'Cancelled'].includes(w.status));
        if (open.length) warnings.push(`${open.map((w) => w.id).join(', ')} stay open; cancelling work is a separate M05 decision.`);
        changes.push(`${str(p.decision) === 'approve' ? 'Mark the request Withdrawn' : 'Decline the withdrawal'}; the customer is told in the portal. No incident, job or history is deleted.`);
      }
      break;
    }
    case 'portal_publish': {
      const pub = db.publications.find((x) => x.id === input.target.id);
      if (!pub) { notFound = `Publication ${input.target.id} not found.`; break; }
      siteId = pub.siteId;
      const dec = str(p.decision);
      const w = db.workOrders.find((x) => x.id === pub.workOrderId);
      const a = db.assets.find((x) => x.id === pub.assetId);
      if (dec === 'publish') {
        checks.push({ label: 'Revision is a draft', ok: pub.status === 'Draft', detail: pub.status });
        checks.push({ label: 'Job is closed and the equipment released', ok: w?.status === 'Closed' && !!a && ['Available', 'In Use'].includes(a.availability), detail: `${w?.id} ${w?.status} · ${a?.availability}` });
        checks.push({ label: 'Customer-safe text', ok: internalLeaks(db, `${pub.summary} ${pub.outcome}`).length === 0, detail: 'No staff names, costs or internal notes' });
        const prev = db.publications.filter((x) => x.workOrderId === pub.workOrderId && x.status === 'Published');
        changes.push(`Publish ${pub.title} revision ${pub.revision} to ${pub.customerId}`, ...prev.map((x) => `Revision ${x.revision} (${x.id}) is withdrawn as superseded`));
      } else {
        checks.push({ label: 'Revision is published', ok: pub.status === 'Published', detail: pub.status });
        checks.push({ label: 'Revocation reason recorded', ok: str(p.reason).length >= 5, detail: str(p.reason) || 'Reason required' });
        changes.push(`Revoke ${pub.id}; customer downloads stop immediately. The record and its history are kept.`);
      }
      checks.push({ label: 'Decision chosen', ok: ['publish', 'revoke'].includes(dec), detail: dec || 'Choose' });
      break;
    }
  }
  if (notFound) checks.push({ label: 'Request is available to you', ok: false, detail: notFound });
  if (siteId) checks.unshift({ label: 'Inside your site scope', ok: inScope(user, db, siteId), detail: siteId });
  checks.unshift({ label: 'Your role permits this action', ok: can(user.role, perm), detail: user.role });
  return { checks, warnings, changes, perm, siteId, notFound, ok: !notFound && checks.every((c) => c.ok) };
}

const custNote = (d: DB, customerId: ID, userId: ID | undefined, title: string, body: string, link: Notification['link'], key: string, ruleId: string) => {
  if (d.notifications.some((n) => n.dedupeKey === key)) return;
  d.notifications.push({ id: nextId(d, 'N'), at: nowISO(), toRole: 'customer', title, body, severity: 'info', link, ruleId, read: false, dedupeKey: key, toCustomerId: customerId, toUserId: userId });
};
const staffNote = (d: DB, siteId: ID | undefined, title: string, body: string, reportId: ID, key: string, ruleId: string) => {
  if (d.notifications.some((n) => n.dedupeKey === key)) return;
  d.notifications.push({ id: nextId(d, 'N'), at: nowISO(), toRole: 'supervisor', toSiteId: siteId, title, body, severity: 'info', link: { kind: 'report', id: reportId }, ruleId, read: false, dedupeKey: key });
};

export function executePortal(user: User, pv: ActionPreviewRecord, via: AuditEntry['via']): Receipt {
  const p = pv.params;
  const ids: ID[] = [];
  const before = store.get();
  const pre = pv.actionType === 'portal_request_submit' ? previewReportIntake(before, user, intakeOf(p)) : undefined;
  return store.transact(user, via, (d, audit0): Receipt => {
    const audit = (a: Omit<AuditEntry, 'id' | 'at' | 'actorUserId' | 'actorRole' | 'via' | 'outcome'>) => { audit0({ outcome: 'success', ...a }); ids.push(`AUD-${String(d.counters.AUD ?? 0).padStart(6, '0')}`); };
    let resultRef = ''; let message = ''; let replayed = false;
    switch (pv.actionType) {
      case 'portal_request_submit': {
        const dup = d.reports.find((r) => r.idempotencyKey === str(p.submitKey));
        if (dup) {
          if (dup.reporterUserId !== user.id) throw new ActionError('conflict', 'This submit key is already in use. Start a new request.');
          resultRef = dup.id; message = `Already received as ${dup.id}. No duplicate was created.`; replayed = true; break;
        }
        const res = writeReport(d, user, intakeOf(p), pre!, audit0);
        const rp = d.reports.find((r) => r.id === res.report.id)!;
        rp.siteId ??= str(p.siteId);
        rp.customerId = membershipOf(d, user)!.customerId;
        rp.portal = { requestType: str(p.requestType) as PortalRequestType, siteId: str(p.siteId), original: str(p.original) || undefined, aiDrafted: p.aiDrafted === true, aiEdited: p.aiEdited === true };
        custNote(d, rp.customerId, user.id, `Request ${rp.id} received`, 'Your request is recorded and routed to the maintenance team. No response time is promised by this acknowledgement.', { kind: 'report', id: rp.id }, `portal-ack:${rp.id}`, 'AR-80');
        if (!rp.assetId) staffNote(d, rp.siteId, `Customer request ${rp.id}: equipment to identify`, 'Customer could not identify the unit. Confirm the equipment and reply in the portal thread.', rp.id, `portal-unid:${rp.id}`, 'AR-80');
        ids.push(`AUD-${String(d.counters.AUD ?? 0).padStart(6, '0')}`);
        resultRef = rp.id; message = `Request ${rp.id} received. ${res.incidentId ? 'It is with the maintenance team for review.' : 'A coordinator will confirm the details with you.'} No completion time is confirmed yet.`;
        break;
      }
      case 'portal_reply': {
        const r = d.reports.find((x) => x.id === pv.target.id)!;
        const key = `portal-msg:${user.id}:${r.id}:${str(p.key)}`; // scoped so one account's key can never replay into another case
        const prior = d.caseMessages.find((x) => x.idempotencyKey === key);
        if (prior) { resultRef = prior.id; message = 'Message already received.'; replayed = true; break; }
        const kind = (str(p.kind) || 'Customer reply') as CaseMessage['kind'];
        const id = nextId(d, 'MSG');
        d.caseMessages.push({ id, reportId: r.id, authorId: user.id, side: 'Customer', kind, text: str(p.text), at: nowISO(), idempotencyKey: key, attachments: attachmentsOf(p.attachments) });
        if (kind === 'Customer reply') for (const q of d.caseMessages.filter((x) => x.reportId === r.id && x.kind === 'Clarification request' && !x.answered)) q.answered = true;
        if (kind === 'Withdrawal request') r.portal = { ...(r.portal ?? { requestType: 'Equipment issue', siteId: r.siteId! }), withdrawal: { requestedAt: nowISO(), reason: str(p.text), status: 'Requested' } };
        staffNote(d, r.siteId ?? r.portal?.siteId, `Customer ${kind.toLowerCase()} on ${r.id}`, str(p.text).slice(0, 140), r.id, key, 'AR-82');
        audit({ action: `Customer ${kind.toLowerCase()} received`, entity: 'caseMessage', entityId: id, detail: `${r.id}: ${str(p.text).slice(0, 120)}` });
        resultRef = id; message = kind === 'Withdrawal request' ? 'Withdrawal request sent. A coordinator will review it.' : 'Message sent to TCT in the portal.';
        break;
      }
      case 'portal_feedback': {
        const r = d.reports.find((x) => x.id === pv.target.id)!;
        const id = nextId(d, 'FB');
        d.feedback.push({ id, reportId: r.id, userId: user.id, customerId: r.customerId!, rating: Number(p.rating) as 1, reason: str(p.reason), comment: str(p.comment) || undefined, at: nowISO() });
        staffNote(d, r.siteId, `Customer feedback on ${r.id}`, `Rating ${Number(p.rating)}/5${str(p.reason) ? `: ${str(p.reason)}` : ''}`, r.id, `fb:${id}`, 'AR-82');
        audit({ action: 'Customer feedback received', entity: 'report', entityId: r.id, detail: `${Number(p.rating)}/5; does not change service records` });
        resultRef = id; message = 'Thank you. Your feedback was recorded.';
        break;
      }
      case 'portal_clarify': {
        const r = d.reports.find((x) => x.id === pv.target.id)!;
        const id = nextId(d, 'MSG');
        d.caseMessages.push({ id, reportId: r.id, authorId: user.id, side: 'TCT', kind: 'Clarification request', text: str(p.text), at: nowISO(), idempotencyKey: `clarify:${pv.id}`, attachments: [] });
        custNote(d, r.customerId!, r.reporterUserId, `Question about ${r.id}`, 'TCT asked a question about your request. Reply in the request thread.', { kind: 'report', id: r.id }, `clarify:${pv.id}`, 'AR-81');
        audit({ action: 'Customer clarification requested', entity: 'caseMessage', entityId: id, detail: `${r.id}: ${str(p.text).slice(0, 120)}` });
        resultRef = id; message = `Question posted on ${r.id}. The customer sees it in the portal.`;
        break;
      }
      case 'portal_withdraw_decide': {
        const r = d.reports.find((x) => x.id === pv.target.id)!;
        const ok = str(p.decision) === 'approve';
        r.portal!.withdrawal = { ...r.portal!.withdrawal!, status: ok ? 'Approved' : 'Declined', decidedBy: user.id, decidedAt: nowISO(), note: str(p.note) };
        d.caseMessages.push({ id: nextId(d, 'MSG'), reportId: r.id, authorId: user.id, side: 'TCT', kind: 'Shared update', text: ok ? `Your request was withdrawn. ${str(p.note)}` : `We could not withdraw this request: ${str(p.note)}`, at: nowISO(), idempotencyKey: `wd:${pv.id}`, attachments: [] });
        custNote(d, r.customerId!, r.reporterUserId, `Withdrawal ${ok ? 'approved' : 'declined'}: ${r.id}`, str(p.note), { kind: 'report', id: r.id }, `wd:${pv.id}`, 'AR-82');
        audit({ action: `Customer withdrawal ${ok ? 'approved' : 'declined'}`, entity: 'report', entityId: r.id, detail: str(p.note), before: 'Requested', after: ok ? 'Approved' : 'Declined' });
        resultRef = r.id; message = `Withdrawal ${ok ? 'approved' : 'declined'} for ${r.id}.`;
        break;
      }
      case 'portal_publish': {
        const pub = d.publications.find((x) => x.id === pv.target.id)!;
        if (str(p.decision) === 'publish') {
          for (const x of d.publications.filter((y) => y.workOrderId === pub.workOrderId && y.status === 'Published')) { x.status = 'Revoked'; x.revokedAt = nowISO(); x.revokedBy = user.id; x.revokeReason = `Superseded by revision ${pub.revision}`; x.version++; }
          pub.status = 'Published'; pub.publishedBy = user.id; pub.publishedAt = nowISO(); pub.version++;
          custNote(d, pub.customerId, undefined, `Report published: ${pub.assetId}`, `${pub.title} (revision ${pub.revision}) is available in Reports.`, { kind: 'publication', id: pub.id }, `pub:${pub.id}`, 'AR-83');
          audit({ action: 'Customer report published', entity: 'publication', entityId: pub.id, detail: `${pub.title} rev ${pub.revision} to ${pub.customerId}`, before: 'Draft', after: 'Published' });
          message = `${pub.id} published to ${pub.customerId}.`;
        } else {
          pub.status = 'Revoked'; pub.revokedAt = nowISO(); pub.revokedBy = user.id; pub.revokeReason = str(p.reason); pub.version++;
          audit({ action: 'Customer report revoked', entity: 'publication', entityId: pub.id, detail: str(p.reason), before: 'Published', after: 'Revoked' });
          message = `${pub.id} revoked; customer access stopped.`;
        }
        resultRef = pub.id;
        break;
      }
    }
    const x = d.previews.find((y) => y.id === pv.id)!;
    x.status = 'Executed'; x.resultRef = resultRef;
    d.idempotency[`preview:${pv.id}`] = { at: nowISO(), resultRef };
    return { previewId: pv.id, actionType: pv.actionType, resultRef, message, auditIds: ids, replayed };
  });
}

/** Authorized download: re-checks scope on every call; revoked or unpublished revisions are refused. */
export function downloadPublication(user: User, pubId: ID) {
  const db = store.get();
  const pub = portalReports(db, user).find((x) => x.id === pubId);
  if (!pub) {
    store.meta(user, 'UI', (_d, audit) => audit({ action: 'Report download refused', entity: 'publication', entityId: '—', detail: 'Not available to this account', outcome: 'rejected' }));
    throw new ActionError('unauthorized', 'This report is not available to your account.');
  }
  const asset = db.assets.find((a) => a.id === pub.assetId);
  const site = db.sites.find((s) => s.id === pub.siteId);
  const cust = db.customers.find((c) => c.id === pub.customerId);
  const content = [
    `${pub.title}`, `Revision ${pub.revision} · published ${pub.publishedAt}`, '', `Customer: ${cust?.name}`, `Equipment: ${asset?.id}`, `Site: ${site?.name}`, '',
    `Work summary: ${pub.summary}`, `Outcome: ${pub.outcome}`, '',
    'DEMO DOCUMENT: synthetic data generated by the TCT GSE prototype. Not a TCT record, certificate or airworthiness document.',
  ].join('\n');
  store.meta(user, 'UI', (_d, audit) => audit({ action: 'Customer report downloaded', entity: 'publication', entityId: pub.id, detail: `rev ${pub.revision}`, outcome: 'success' }));
  return { filename: `${pub.id}-rev${pub.revision}.txt`, content, at: nowMs() };
}

/** Read state for the caller's own portal notices only (non-operational write). */
export function markPortalNoticesRead(user: User, ids: ID[]) {
  const m = membershipOf(store.get(), user);
  if (!m) return;
  store.meta(user, 'UI', (d) => { for (const n of d.notifications) if (ids.includes(n.id) && n.toCustomerId === m.customerId && (!n.toUserId || n.toUserId === user.id)) n.read = true; });
}
/** Customer-side read receipt on TCT thread messages (non-operational write). */
export function markThreadRead(user: User, reportId: ID) {
  const db = store.get();
  if (!requestVisible(db, user, db.reports.find((r) => r.id === reportId))) return;
  if (!db.caseMessages.some((x) => x.reportId === reportId && x.side === 'TCT' && !x.readByCustomerAt)) return;
  store.meta(user, 'UI', (d) => { for (const x of d.caseMessages) if (x.reportId === reportId && x.side === 'TCT' && !x.readByCustomerAt) x.readByCustomerAt = nowISO(); });
}
