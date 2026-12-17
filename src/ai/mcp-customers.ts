/**
 * M10 customer and service-commitment MCP tools. Reads are scoped by customer AND site;
 * an out-of-scope id returns the same neutral denial as a missing one. Only two actions are
 * confirmable here: an internal follow-up and saving a customer-update draft. There is
 * deliberately no tool to approve agreements, change status, pause clocks, record
 * milestones, verify contacts, approve or send updates (commitPreview refuses them too).
 */
import { nowISO } from '../domain/clock';
import { activeService, customerAssets, customerJobs, scopedCommitments, scopedSites, statusOf, visibleCustomers } from '../domain/customers';
import { inScope } from '../domain/rbac';
import type { DB, User } from '../domain/types';
import { ActionError } from '../services/errors';
import { commitPreview, createPreview } from '../services/operations';
import { accountBriefing, accountReport, commitmentGuard, commitmentRisks, commitmentView, customerGuard, draftAgreementRule, draftCustomerUpdate } from './customer-agent';
import type { ToolDef } from './mcp';
import { retrieve } from './rag';

const commitOnly = (tool: string, allowed: string) => (db: DB, user: User, a: { previewId: string }) => {
  const pv = db.previews.find((x) => x.id === a.previewId);
  if (!pv) throw new ActionError('not_found', `Preview ${a.previewId} not found.`);
  if (pv.actionType !== allowed) throw new ActionError('unauthorized', `${tool} cannot execute ${pv.actionType}.`);
  return commitPreview(user, a.previewId, 'MCP');
};
const src = { source: 'M10 demo customer master (synthetic)' };

export const CUSTOMER_TOOLS: ToolDef[] = [
  { name: 'list_customers', mode: 'read', permission: 'cust.view', input: 'status?', output: 'Customers in your scope with status and scoped sites', description: 'Only accounts with an active site in your scope.',
    run: (db, user, a: { status?: string }) => ({ ...src, asOf: nowISO(), customers: visibleCustomers(db, user).filter((c) => !a.status || c.status === a.status).map((c) => ({ id: c.id, name: c.name, type: c.type, status: c.status, sites: scopedSites(db, user, c) })) }), summarize: (r) => `${r.customers.length} customer(s)` },
  { name: 'get_customer_overview', mode: 'read', permission: 'cust.view', input: 'customer_id', output: 'Account, scoped sites, contacts (roles only), agreements, open work', description: 'Single scoped account view.',
    run: (db, user, a: { customerId: string }) => { const c = customerGuard(db, user, a.customerId);
      return { ...src, asOf: nowISO(), id: c.id, name: c.name, status: c.status, sites: scopedSites(db, user, c), contacts: db.contacts.filter((x) => x.customerId === c.id).map((x) => ({ id: x.id, role: x.role, status: x.status })),
        agreements: db.agreements.filter((v) => v.customerId === c.id).map((v) => ({ id: v.id, status: v.status, effectiveFrom: v.effectiveFrom })), openJobs: customerJobs(db, user, c).filter((w) => !['Closed', 'Cancelled'].includes(w.status)).map((w) => w.id) }; }, summarize: (r) => r.id },
  { name: 'list_customer_sites', mode: 'read', permission: 'cust.view', input: 'customer_id', output: 'Site relationships with status and effective dates', description: 'Unverified relationships are labelled and grant no access.',
    run: (db, user, a: { customerId: string }) => { const c = customerGuard(db, user, a.customerId); return db.customerSites.filter((r) => r.customerId === c.id && scopedSites(db, user, c).concat(r.status === 'Unverified' ? [r.siteId] : []).includes(r.siteId)); }, summarize: (r) => `${r.length} relationship(s)` },
  { name: 'get_site_context', mode: 'read', permission: 'cust.view', input: 'site_id', output: 'Site master, access status, calendar, customers present (in scope)', description: 'Access status is planning information, not permission.',
    run: (db, user, a: { siteId: string }) => { const s = db.sites.find((x) => x.id === String(a.siteId ?? '').toUpperCase()); if (!s || !inScope(user, db, s.id)) throw new ActionError('unauthorized', 'That site is not in your authorized scope.');
      return { ...src, asOf: nowISO(), site: s, calendar: db.calendars.find((c) => c.id === s.calendarId), customers: visibleCustomers(db, user).filter((c) => scopedSites(db, user, c).includes(s.id)).map((c) => c.id) }; }, summarize: (r) => r.site.id },
  { name: 'get_customer_assets', mode: 'read', permission: 'cust.view', input: 'customer_id', output: 'Serviced assets with owner, service customer and custodian kept separate', description: 'Ownership is never inferred from location.',
    run: (db, user, a: { customerId: string }) => { const c = customerGuard(db, user, a.customerId); return customerAssets(db, user, c).map((x) => { const r = activeService(db, x.id)!; return { assetId: x.id, siteId: x.siteId, availability: x.availability, owner: r.ownerOrg, serviceCustomer: r.serviceCustomerId, custodian: r.custodian, relationship: r.id }; }); }, summarize: (r) => `${r.length} asset(s)` },
  { name: 'get_customer_work', mode: 'read', permission: 'cust.view', input: 'customer_id, open_only?', output: 'Jobs for the customer in your scope', description: 'Reads M05 job state; no internal labor or cost.',
    run: (db, user, a: { customerId: string; openOnly?: boolean }) => { const c = customerGuard(db, user, a.customerId); return customerJobs(db, user, c).filter((w) => !a.openOnly || !['Closed', 'Cancelled'].includes(w.status)).map((w) => ({ id: w.id, assetId: w.assetId, status: w.status, priority: w.priority, type: w.type, siteId: w.siteId })); }, summarize: (r) => `${r.length} job(s)` },
  { name: 'get_service_commitments', mode: 'read', permission: 'cust.view', input: 'customer_id?, status?', output: 'Commitment instances with engine status and due times', description: 'Status is deterministic; AI never decides Met or Missed.',
    run: (db, user, a: { customerId?: string; status?: string }) => { if (a.customerId) customerGuard(db, user, a.customerId); return scopedCommitments(db, user, a.customerId?.toUpperCase()).map((i) => commitmentView(db, i)).filter((v) => !a.status || v.status === a.status); }, summarize: (r) => `${r.length} commitment(s)` },
  { name: 'get_commitment_detail', mode: 'read', permission: 'cust.view', input: 'commitment_id', output: 'Rule, calendar revision, events, pauses and calculation trace', description: 'Explains the number from the bound rule.',
    run: (db, user, a: { commitmentId: string }) => { const i = commitmentGuard(db, user, a.commitmentId); return { ...commitmentView(db, i), events: db.commitmentEvents.filter((e) => e.instanceId === i.id), pauses: db.clockPauses.filter((p) => p.instanceId === i.id) }; }, summarize: (r) => `${r.id} ${r.status}` },
  { name: 'get_customer_commitment_risks', mode: 'read', permission: 'cust.view', input: 'customer_id?', output: 'At Risk / Overdue / near-due instances with advisory evidence', description: 'Evidence links to M05, M08 and M09 blockers; unknowns stay unknown.',
    run: (db, user, a: { customerId?: string }) => commitmentRisks(db, user, a.customerId?.toUpperCase()), summarize: (r) => `${r.length} risk(s)` },
  { name: 'get_customer_service_status', mode: 'read', permission: 'cust.view', input: 'customer_id', output: 'Account briefing: facts, evidence, unknowns', description: 'Customer Service Agent summary for one account (simulated).',
    run: (db, user, a: { customerId: string }) => accountBriefing(db, user, a.customerId), summarize: (r) => `${r.facts.length} fact(s)` },
  { name: 'search_approved_agreement', mode: 'read', permission: 'cust.view', input: 'customer_id, query', output: 'Cited passages from that customer\'s approved agreement extracts only', description: 'Customer-restricted retrieval; other customers\' terms are never returned.',
    run: (db, user, a: { customerId: string; query: string }) => { const c = customerGuard(db, user, a.customerId); return retrieve(db, String(a.query ?? ''), { role: user.role, customerIds: [c.id], k: 4 }).hits.filter((h) => h.doc.customerIds?.includes(c.id)).map((h) => ({ cite: h.chunk.id, heading: h.chunk.heading, text: h.chunk.text })); }, summarize: (r) => `${r.length} passage(s)` },
  { name: 'get_communication_history', mode: 'read', permission: 'cust.view', input: 'customer_id', output: 'Update drafts and approvals with delivery state', description: 'A draft is not a sent message and not a qualified response.',
    run: (db, user, a: { customerId: string }) => { const c = customerGuard(db, user, a.customerId); return db.commDrafts.filter((d) => d.customerId === c.id).map((d) => ({ id: d.id, status: d.status, delivery: d.delivery, workOrderId: d.workOrderId, createdAt: d.createdAt })); }, summarize: (r) => `${r.length} item(s)` },
  { name: 'get_allowed_update_context', mode: 'read', permission: 'cust.comm', input: 'job_id', output: 'Customer-safe facts and redaction list for one job', description: 'Only facts approved for customer use.',
    run: (db, user, a: { jobId: string }) => { const d = draftCustomerUpdate(db, user, a.jobId); return { facts: d.facts, redactions: d.redactions, unknowns: d.unknowns, contactId: d.contactId }; }, summarize: (r) => `${r.facts.length} fact(s)` },
  { name: 'draft_account_briefing', mode: 'read', permission: 'cust.view', input: 'customer_id', output: 'Briefing draft; nothing saved', description: 'Customer Service Agent (simulated).',
    run: (db, user, a: { customerId: string }) => accountBriefing(db, user, a.customerId), summarize: (r) => r.customerId },
  { name: 'draft_agreement_rule', mode: 'read', permission: 'cust.view', input: 'customer_id', output: 'Proposed rule fields with source citations and flags', description: 'Extraction from approved extracts; instruction-like text is flagged and ignored. Never approves.',
    run: (db, user, a: { customerId: string }) => draftAgreementRule(db, user, a.customerId), summarize: (r) => `${r.proposals.length} proposal(s)` },
  { name: 'preview_service_assignment', mode: 'preview', permission: 'cust.manage', input: 'asset_id, service_customer_id, reason', output: 'Version-bound preview (confirmation is human-only in the UI)', description: 'Ownership and service stay separate; prospective only.',
    run: (_db, user, a: { assetId: string; serviceCustomerId: string; reason: string }) => createPreview(user, { actionType: 'cm_asset_service', target: { kind: 'asset', id: String(a.assetId) }, params: { serviceCustomerId: a.serviceCustomerId, reason: a.reason } }, 'MCP'), summarize: (r) => r.id },
  { name: 'draft_escalation', mode: 'read', permission: 'cust.view', input: 'commitment_id', output: 'Internal escalation text with evidence and owner', description: 'Internal only; nothing is sent.',
    run: (db, user, a: { commitmentId: string }) => { const i = commitmentGuard(db, user, a.commitmentId); const v = commitmentView(db, i); const r = commitmentRisks(db, user).find((x) => x.id === i.id);
      return { text: `${v.kind} commitment ${v.id} for ${v.workOrderId} is ${v.status} (${v.remaining ?? 'n/a'}). Evidence: ${(r?.signals ?? []).map((s) => s.text).join('; ') || 'none recorded'}.`, owner: db.customers.find((c) => c.id === i.customerId)?.coordinatorId, internalOnly: true, status: statusOf(db, i) }; }, summarize: (r) => r.status },
  { name: 'draft_customer_update', mode: 'read', permission: 'cust.comm', input: 'job_id', output: 'Customer-safe draft text; not saved or sent', description: 'Approved facts only; internal details redacted.',
    run: (db, user, a: { jobId: string }) => draftCustomerUpdate(db, user, a.jobId), summarize: (r) => r.workOrderId },
  { name: 'draft_account_report', mode: 'read', permission: 'cust.view', input: 'customer_id, days?', output: 'Attainment draft with definition and exclusions', description: 'Internal; no penalty or credit calculation.',
    run: (db, user, a: { customerId: string; days?: number }) => accountReport(db, user, a.customerId, a.days ?? 30), summarize: (r) => r.attainment },
  { name: 'preview_internal_followup', mode: 'preview', permission: 'cust.view', input: 'commitment_id, owner_user_id, note', output: 'Version-bound follow-up preview', description: 'Internal task only; no customer contact.',
    run: (_db, user, a: { commitmentId: string; ownerUserId: string; note: string }) => createPreview(user, { actionType: 'cm_followup', target: { kind: 'commitment', id: String(a.commitmentId) }, params: { ownerUserId: a.ownerUserId, note: a.note } }, 'MCP'), summarize: (r) => r.id },
  { name: 'preview_customer_update_draft', mode: 'preview', permission: 'cust.comm', input: 'customer_id, job_id?, contact_id, text', output: 'Version-bound save-draft preview', description: 'Saving a draft never sends it.',
    run: (_db, user, a: { customerId: string; jobId?: string; contactId: string; text: string }) => createPreview(user, { actionType: 'cm_update_save', target: { kind: 'customer', id: String(a.customerId) }, params: { workOrderId: a.jobId ?? '', contactId: a.contactId, text: a.text, aiDrafted: true } }, 'MCP'), summarize: (r) => r.id },
  { name: 'confirm_internal_followup', mode: 'commit', permission: 'cust.view', input: 'preview_id (cm_followup)', output: 'Receipt', description: 'Create a human-approved internal follow-up once.', commitAction: ['cm_followup'],
    run: commitOnly('confirm_internal_followup', 'cm_followup'), summarize: (r) => r.resultRef },
  { name: 'save_customer_update_draft', mode: 'commit', permission: 'cust.comm', input: 'preview_id (cm_update_save)', output: 'Receipt; draft only, not sent', description: 'Save a human-reviewed update draft. Approval and delivery stay human steps.', commitAction: ['cm_update_save'],
    run: commitOnly('save_customer_update_draft', 'cm_update_save'), summarize: (r) => r.resultRef },
];
