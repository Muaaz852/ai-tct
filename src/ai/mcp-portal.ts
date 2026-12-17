/**
 * M11 customer portal MCP tools. Customer scope is derived server-side from the caller's
 * active PortalMembership; no tool accepts a customer id. An out-of-scope id returns the same
 * neutral denial as a missing one. Confirmable actions: submit own request, reply on own
 * request, feedback. One internal read (coordinator queue). Nothing here releases equipment,
 * changes job state, publishes reports or sends external messages.
 */
import { nowISO } from '../domain/clock';
import { activeService } from '../domain/customers';
import { portalAssets, portalAssetVisible, portalInbox, portalReports, portalRequests, portalStatus, threadFor } from '../domain/portal';
import { inScope } from '../domain/rbac';
import type { DB, User } from '../domain/types';
import { ActionError } from '../services/errors';
import { commitPreview, createPreview } from '../services/operations';
import type { ToolDef } from './mcp';
import { draftRequest, unitName, guidance, requestGuard, requestView, requireMembership, similarRequests } from './portal-agent';

const src = { source: 'M11 customer portal projection (synthetic demo data)' };
const commitOnly = (tool: string, allowed: string) => (db: DB, user: User, a: { previewId: string }) => {
  const pv = db.previews.find((x) => x.id === a.previewId);
  if (!pv) throw new ActionError('not_found', `Preview ${a.previewId} not found.`);
  if (pv.actionType !== allowed) throw new ActionError('unauthorized', `${tool} cannot execute ${pv.actionType}.`);
  return commitPreview(user, a.previewId, 'MCP');
};
const serviceState = (db: DB, id: string) => {
  const a = db.assets.find((x) => x.id === id)!;
  return ['Available', 'In Use'].includes(a.availability) ? 'In service' : a.availability === 'Awaiting Authorized Release' ? 'Awaiting release after review' : 'Under maintenance';
};
const assetGuard = (db: DB, user: User, id: string) => {
  const a = db.assets.find((x) => x.id === String(id ?? '').toUpperCase());
  if (!portalAssetVisible(db, requireMembership(db, user), a)) throw new ActionError('not_found', 'Not available to your account.');
  return a!;
};
const row = (db: DB, r: DB['reports'][number]) => ({ id: r.id, submittedAt: r.receivedAt, type: r.portal?.requestType ?? 'Equipment issue', equipment: r.assetId ?? null, status: portalStatus(db, r).status, lastUpdate: portalStatus(db, r).lastVerified.at });

/** Customer-safe equipment profile, shared by the tool and the portal screen (pure read, no MCP log). */
export function equipmentDetail(db: DB, user: User, id: string) {
  const x = assetGuard(db, user, id);
  return { ...src, id: x.id, name: unitName(db, x), site: db.sites.find((s) => s.id === x.siteId)?.name, serviceState: serviceState(db, x.id), serviceSince: activeService(db, x.id)?.from,
    openRequests: portalRequests(db, user).filter((r) => r.assetId === x.id && !['Service Completed', 'Cancelled / Withdrawn'].includes(portalStatus(db, r).status)).map((r) => row(db, r)),
    reports: portalReports(db, user).filter((p) => p.assetId === x.id).map((p) => ({ id: p.id, title: p.title, revision: p.revision })), asOf: nowISO() };
}
/** Internal coordinator queue of portal requests needing a human step, site-scoped (pure read). */
export function portalCaseQueue(db: DB, user: User) {
  return ({ items: db.reports.filter((r) => r.channel === 'Customer portal' && !!(r.siteId ?? r.portal?.siteId) && inScope(user, db, (r.siteId ?? r.portal?.siteId)!)).map((r) => {
      const msgs = db.caseMessages.filter((m) => m.reportId === r.id); const last = [...msgs].sort((x, y) => x.at.localeCompare(y.at)).pop();
      const reasons = [...(!r.assetId ? ['Equipment to identify'] : []), ...(last?.side === 'Customer' ? [`Customer ${last.kind.toLowerCase()}`] : []), ...(r.portal?.withdrawal?.status === 'Requested' ? ['Withdrawal requested'] : []), ...(msgs.some((m) => m.kind === 'Clarification request' && !m.answered) ? ['Waiting on customer'] : [])];
      return { id: r.id, customerId: r.customerId, siteId: r.siteId ?? r.portal?.siteId, status: portalStatus(db, r).status, reasons };
    }).filter((x) => x.reasons.length) });
}

export const PORTAL_TOOLS: ToolDef[] = [
  { name: 'get_my_portal_scope', mode: 'read', permission: 'customer.portal', input: '—', output: 'Account, role and authorized sites', description: 'Derived from the verified membership; never from a typed id.',
    run: (db, user) => { const m = requireMembership(db, user); return { ...src, account: db.customers.find((c) => c.id === m.customerId)?.name, role: m.role, sites: m.siteIds.map((s) => db.sites.find((x) => x.id === s)?.name), asOf: nowISO() }; }, summarize: (r) => `${r.account} · ${r.role}` },
  { name: 'get_my_equipment', mode: 'read', permission: 'customer.portal', input: 'site?', output: 'Equipment under an active service relationship', description: 'No internal location, telemetry or technician data.',
    run: (db, user, a: { site?: string }) => { requireMembership(db, user); return { ...src, items: portalAssets(db, user).filter((x) => !a.site || x.siteId === a.site).map((x) => ({ id: x.id, name: unitName(db, x), site: db.sites.find((s) => s.id === x.siteId)?.name, serviceState: serviceState(db, x.id) })), asOf: nowISO() }; }, summarize: (r) => `${r.items.length} unit(s)` },
  { name: 'get_my_equipment_detail', mode: 'read', permission: 'customer.portal', input: 'asset_id', output: 'Customer-safe equipment profile', description: 'Open requests and approved reports for this unit only.',
    run: (db, user, a: { assetId: string }) => equipmentDetail(db, user, a.assetId), summarize: (r) => r.id },
  { name: 'get_my_requests', mode: 'read', permission: 'customer.portal', input: 'status?', output: 'Own (or account, for representatives) portal requests', description: 'Customer-facing statuses from verified events only.',
    run: (db, user, a: { status?: string }) => { requireMembership(db, user); return { ...src, items: portalRequests(db, user).map((r) => row(db, r)).filter((r) => !a.status || r.status === a.status), asOf: nowISO() }; }, summarize: (r) => `${r.items.length} request(s)` },
  { name: 'get_my_request_status', mode: 'read', permission: 'customer.portal', input: 'request_id', output: 'Status, meaning, milestones, last verified update, service target', description: 'Never a predicted completion time.',
    run: (db, user, a: { requestId: string }) => requestView(db, user, a.requestId), summarize: (r) => `${r.id} ${r.status}` },
  { name: 'get_my_request_thread', mode: 'read', permission: 'customer.portal', input: 'request_id', output: 'Customer-visible messages', description: 'Internal notes are never in the thread.',
    run: (db, user, a: { requestId: string }) => { const r = requestGuard(db, user, a.requestId); return { requestId: r.id, messages: threadFor(db, user, r.id).map((m) => ({ id: m.id, from: m.side === 'TCT' ? 'TCT coordinator' : 'You', kind: m.kind, text: m.text, at: m.at })) }; }, summarize: (r) => `${r.messages.length} message(s)` },
  { name: 'get_my_reports', mode: 'read', permission: 'customer.portal', input: 'asset_id?', output: 'Approved, published report revisions', description: 'Drafts and revoked revisions are never listed.',
    run: (db, user, a: { assetId?: string }) => { requireMembership(db, user); return { ...src, items: portalReports(db, user).filter((p) => !a.assetId || p.assetId === a.assetId).map((p) => ({ id: p.id, title: p.title, revision: p.revision, assetId: p.assetId, publishedAt: p.publishedAt })) }; }, summarize: (r) => `${r.items.length} report(s)` },
  { name: 'get_my_notifications', mode: 'read', permission: 'customer.portal', input: 'unread_only?', output: 'In-app notices for this account', description: 'Portal notices only; no email or SMS is sent.',
    run: (db, user, a: { unreadOnly?: boolean }) => { requireMembership(db, user); return { items: portalInbox(db, user).filter((n) => !a.unreadOnly || !n.read).map(({ id, at, title, body, link, read }) => ({ id, at, title, body, link, read })) }; }, summarize: (r) => `${r.items.length} notice(s)` },
  { name: 'search_customer_guidance', mode: 'read', permission: 'customer.portal', input: 'query', output: 'Approved customer guidance passages with citations', description: 'Customer FAQ only; no internal procedures or other customers\' agreements.',
    run: (db, user, a: { query: string }) => guidance(db, user, a.query), summarize: (r) => `${r.hits.length} passage(s)` },
  { name: 'draft_customer_request', mode: 'read', permission: 'customer.portal', input: 'text, asset_id?', output: 'Editable request draft; original text kept', description: 'Suggestion only. Nothing is submitted.',
    run: (db, user, a: { text: string; assetId?: string }) => draftRequest(db, user, a.text, a.assetId), summarize: (r) => r.summary },
  { name: 'find_my_similar_requests', mode: 'read', permission: 'customer.portal', input: 'asset_id', output: 'Own open requests on the same unit', description: 'Searches only requests this user may already see; never merges.',
    run: (db, user, a: { assetId: string }) => { const x = assetGuard(db, user, a.assetId); return { assetId: x.id, items: similarRequests(db, user, x.id) }; }, summarize: (r) => `${r.items.length} similar` },
  { name: 'preview_request_submission', mode: 'preview', permission: 'customer.portal', input: 'site_id, asset_id?, request_type, symptom, location?, impact?, submit_key, original?', output: 'Review preview with checks', description: 'Shows exactly what will be recorded.',
    run: (_db, user, a: Record<string, unknown>) => createPreview(user, { actionType: 'portal_request_submit', target: { kind: 'new', id: 'portal-request' }, params: { ...a, aiDrafted: true } }, 'MCP'), summarize: (r) => `${r.id} ${r.checks.every((c: any) => c.ok) ? 'ready' : 'blocked'}` },
  { name: 'confirm_customer_request_submission', mode: 'commit', permission: 'customer.portal', input: 'preview_id (portal_request_submit)', output: 'Receipt with request reference', description: 'Submits once; a retry returns the same reference.', commitAction: ['portal_request_submit'],
    run: commitOnly('confirm_customer_request_submission', 'portal_request_submit'), summarize: (r) => r.resultRef },
  { name: 'preview_request_reply', mode: 'preview', permission: 'customer.portal', input: 'request_id, text, kind (Customer reply|Status inquiry|Withdrawal request), key', output: 'Reply preview', description: 'Own requests only.',
    run: (_db, user, a: { requestId: string; text: string; kind?: string; key: string }) => createPreview(user, { actionType: 'portal_reply', target: { kind: 'report', id: String(a.requestId).toUpperCase() }, params: { text: a.text, kind: a.kind ?? 'Customer reply', key: a.key } }, 'MCP'), summarize: (r) => r.id },
  { name: 'confirm_request_reply', mode: 'commit', permission: 'customer.portal', input: 'preview_id (portal_reply)', output: 'Receipt', description: 'Adds the message once; does not change job state.', commitAction: ['portal_reply'],
    run: commitOnly('confirm_request_reply', 'portal_reply'), summarize: (r) => r.resultRef },
  { name: 'preview_service_feedback', mode: 'preview', permission: 'customer.portal', input: 'request_id, rating 1-5, reason?, comment?', output: 'Feedback preview', description: 'Completed requests only.',
    run: (_db, user, a: { requestId: string; rating: number; reason?: string; comment?: string }) => createPreview(user, { actionType: 'portal_feedback', target: { kind: 'report', id: String(a.requestId).toUpperCase() }, params: { rating: a.rating, reason: a.reason ?? '', comment: a.comment ?? '' } }, 'MCP'), summarize: (r) => r.id },
  { name: 'confirm_service_feedback', mode: 'commit', permission: 'customer.portal', input: 'preview_id (portal_feedback)', output: 'Receipt', description: 'Feedback never changes service records or targets.', commitAction: ['portal_feedback'],
    run: commitOnly('confirm_service_feedback', 'portal_feedback'), summarize: (r) => r.resultRef },
  { name: 'get_portal_case_queue', mode: 'read', permission: 'cust.view', input: '—', output: 'Customer portal requests needing coordinator attention (internal)', description: 'Unidentified equipment, unanswered customer messages, pending withdrawals, open questions. Site-scoped.',
    run: (db, user) => portalCaseQueue(db, user), summarize: (r) => `${r.items.length} case(s)` },
];
