/**
 * M10 customer, site and service-commitment actions. Every change runs through the shared
 * preview → confirm checks (operations.ts dispatches here) and one store transaction.
 * Status changes, contact verification, service assignment, agreement approval, clock pauses,
 * milestones and customer-update approval are HUMAN_ONLY. AI tools may only confirm an
 * internal follow-up or save an update draft. Nothing is sent outside the demo.
 */
import { HOUR, ms, nowISO, nowMs } from '../domain/clock';
import { activeService, adjustedDue, agreementAuthorityOf, completionOf, customerSiteIds, duplicateCandidates, effectiveAt, OPEN_STATES, statusOf } from '../domain/customers';
import { can, inScope, type Permission } from '../domain/rbac';
import type { ActionPreviewRecord, ActionType, AuditEntry, CommDraft, Customer, DB, ID, User } from '../domain/types';
import { nextId, store } from '../data/store';
import type { Receipt } from './operations';

export const CM_ACTIONS = ['cm_customer_draft', 'cm_customer_status', 'cm_contact_status', 'cm_asset_service', 'cm_agreement_approve', 'cm_pause', 'cm_milestone', 'cm_followup', 'cm_update_save', 'cm_update_approve'] as const;
export const isCustomerAction = (a: string): boolean => (CM_ACTIONS as readonly string[]).includes(a);
export const CM_HUMAN_ONLY: ActionType[] = ['cm_customer_draft', 'cm_customer_status', 'cm_contact_status', 'cm_asset_service', 'cm_agreement_approve', 'cm_pause', 'cm_milestone', 'cm_update_approve'];
export const CM_ACTION_LABEL: Record<string, string> = {
  cm_customer_draft: 'Create customer account draft', cm_customer_status: 'Change customer status', cm_contact_status: 'Verify or revoke customer contact',
  cm_asset_service: 'Change asset service relationship', cm_agreement_approve: 'Approve agreement version', cm_pause: 'Apply approved clock pause',
  cm_milestone: 'Record qualified response milestone', cm_followup: 'Create internal follow-up', cm_update_save: 'Save customer update draft', cm_update_approve: 'Approve customer update',
};
const PERM: Record<string, Permission> = {
  cm_customer_draft: 'cust.manage', cm_customer_status: 'cust.manage', cm_contact_status: 'cust.manage', cm_asset_service: 'cust.manage', cm_agreement_approve: 'cust.agreement',
  cm_pause: 'cust.commit', cm_milestone: 'cust.commit', cm_followup: 'cust.view', cm_update_save: 'cust.comm', cm_update_approve: 'cust.comm',
};
export const STATUS_FLOW: Record<NonNullable<Customer['status']>, NonNullable<Customer['status']>[]> = {
  Draft: ['Active', 'Inactive'], Active: ['Suspended', 'Inactive'], Suspended: ['Active', 'Inactive'], Inactive: ['Active'],
};
type Check = ActionPreviewRecord['checks'][number];
type EvalInput = { actionType: ActionType; target: ActionPreviewRecord['target']; params?: Record<string, unknown> };
const str = (v: unknown) => String(v ?? '').trim();
const name = (db: DB, id?: ID) => db.users.find((u) => u.id === id)?.name ?? id ?? '—';
const custOf = (db: DB, id?: ID) => db.customers.find((c) => c.id === id);
const instOf = (db: DB, id?: ID) => db.commitmentInstances.find((c) => c.id === id);
const timeOf = (v: unknown) => { const t = Date.parse(str(v)); return Number.isFinite(t) ? t : NaN; };
/** Words and names that must never reach a customer-facing update (internal-only data). */
export function internalLeaks(db: DB, text: string) {
  const low = text.toLowerCase();
  const people = [...db.technicians.map((t) => t.name), ...db.users.filter((u) => u.role !== 'customer').map((u) => u.name)].filter((n) => low.includes(n.toLowerCase()));
  const terms = ['labor', 'labour', 'cost', 'penalty', 'bin ', 'stock level', 'internal note', 'other customer'].filter((t) => low.includes(t));
  return [...people, ...terms];
}

export function customerTargetVersion(db: DB, t: ActionPreviewRecord['target']): string {
  switch (t.kind) {
    case 'customer': { const c = custOf(db, t.id); return `cus:${c?.version}|${c?.status}|${db.commDrafts.length}`; }
    case 'contact': { const c = db.contacts.find((x) => x.id === t.id); return `ctc:${c?.version}|${c?.status}`; }
    case 'asset': return `asr:${activeService(db, t.id)?.id}|${db.assets.find((a) => a.id === t.id)?.version}`;
    case 'agreement': { const v = db.agreements.find((x) => x.id === t.id); return `ag:${v?.version}|${v?.status}|${db.agreements.filter((x) => x.status === 'Effective').map((x) => x.id).join(',')}`; }
    case 'commitment': { const i = instOf(db, t.id); return `cmt:${i?.adjustedDue}|${db.commitmentEvents.filter((e) => e.instanceId === t.id).length}|${db.clockPauses.filter((p) => p.instanceId === t.id).length}`; }
    case 'commDraft': { const x = db.commDrafts.find((y) => y.id === t.id); return `cmd:${x?.version}|${x?.status}|${db.contacts.find((c) => c.id === x?.contactId)?.status}`; }
    default: return 'n/a';
  }
}

export function evaluateCustomer(db: DB, user: User, input: EvalInput) {
  const p = input.params ?? {};
  const checks: Check[] = [];
  const warnings: string[] = [];
  const changes: string[] = [];
  const perm = PERM[input.actionType];
  let siteId: ID | undefined;
  let notFound: string | undefined;
  const tg = input.target;
  const reasonCheck = (min = 5) => checks.push({ label: 'Reason recorded', ok: str(p.reason).length >= min, detail: str(p.reason) || `Reason required (${min}+ characters)` });
  const proposed = (c: Customer) => db.customerSites.filter((r) => r.customerId === c.id && r.status !== 'Ended').map((r) => r.siteId);
  const custScope = (c: Customer) => { const sites = c.status === 'Draft' ? proposed(c) : customerSiteIds(db, c); checks.push({ label: 'Account has a site inside your scope', ok: sites.some((s) => inScope(user, db, s)), detail: sites.join(', ') || 'No sites' }); };
  switch (input.actionType) {
    case 'cm_customer_draft': {
      const nm = str(p.name);
      const sites = str(p.siteIds).split(',').map((s) => s.trim()).filter(Boolean);
      checks.push({ label: 'Account name recorded', ok: nm.length >= 3, detail: nm || 'Name required' });
      checks.push({ label: 'Proposed sites exist and are in your scope', ok: sites.length > 0 && sites.every((s) => db.sites.some((x) => x.id === s) && inScope(user, db, s)), detail: sites.join(', ') || 'At least one site' });
      const dup = duplicateCandidates(db, nm);
      if (dup.length) {
        warnings.push(`Possible duplicate of ${dup.map((c) => `${c.id} ${c.name}`).join('; ')}. Similarity is not a merge; a reviewer decides.`);
        checks.push({ label: 'Possible duplicate reviewed', ok: p.duplicateReviewed === true || p.duplicateReviewed === 'true', detail: 'Confirm the new account is a different organization' });
      }
      changes.push(`Create Draft account "${nm}" (${str(p.type) || 'Airline'}) with unverified site relationships ${sites.join(', ')}`, 'No commitments, assets or portal access until an agreement is approved and the account is activated');
      break;
    }
    case 'cm_customer_status': {
      const c = custOf(db, tg.id);
      if (!c) { notFound = `Customer ${tg.id} does not exist.`; break; }
      const from = c.status ?? 'Active';
      const to = str(p.status) as NonNullable<Customer['status']>;
      custScope(c);
      checks.push({ label: `${from} → ${to || '?'} is an allowed transition`, ok: STATUS_FLOW[from].includes(to), detail: `Allowed: ${STATUS_FLOW[from].join(', ')}` });
      reasonCheck();
      const openJobs = db.workOrders.filter((w) => w.customerId === c.id && !['Closed', 'Cancelled'].includes(w.status));
      const openCmt = db.commitmentInstances.filter((i) => i.customerId === c.id && OPEN_STATES.includes(statusOf(db, i)));
      if (to === 'Suspended' || to === 'Inactive') warnings.push(`${openJobs.length} open jobs and ${openCmt.length} open commitments stay visible with full history; nothing is deleted or recalculated.`);
      if (from === 'Draft' && to === 'Active') {
        const prop = db.customerSites.filter((r) => r.customerId === c.id && r.status === 'Unverified');
        checks.push({ label: 'At least one proposed site relationship to verify', ok: prop.length > 0, detail: prop.map((r) => r.siteId).join(', ') || 'None' });
        checks.push({ label: 'Every proposed site is inside your scope', ok: prop.every((r) => inScope(user, db, r.siteId)), detail: prop.map((r) => r.siteId).join(', ') });
        changes.push(`Verify site relationships ${prop.map((r) => r.siteId).join(', ')}`);
      }
      changes.push(`${c.id} status ${from} → ${to}: ${str(p.reason)}`);
      break;
    }
    case 'cm_contact_status': {
      const ct = db.contacts.find((x) => x.id === tg.id);
      if (!ct) { notFound = `Contact ${tg.id} does not exist.`; break; }
      const c = custOf(db, ct.customerId)!;
      custScope(c);
      const to = str(p.status);
      checks.push({ label: 'Valid contact status change', ok: (to === 'Verified' && ct.status !== 'Verified') || (to === 'Revoked' && ct.status !== 'Revoked'), detail: `${ct.status} → ${to || '?'}` });
      reasonCheck();
      if (to === 'Revoked') {
        const pend = db.commDrafts.filter((d) => d.contactId === ct.id && d.status === 'Draft');
        if (pend.length) warnings.push(`${pend.length} pending update draft(s) addressed to this contact will be blocked at approval.`);
      }
      changes.push(`${ct.id} ${ct.status} → ${to}`);
      break;
    }
    case 'cm_asset_service': {
      const a = db.assets.find((x) => x.id === tg.id);
      if (!a) { notFound = `Asset ${tg.id} does not exist.`; break; }
      siteId = a.siteId;
      const cur = activeService(db, a.id);
      const c = custOf(db, str(p.serviceCustomerId));
      checks.push({ label: 'Service customer is an Active account', ok: c?.status === 'Active', detail: c ? `${c.id} ${c.status}` : 'Unknown customer' });
      checks.push({ label: 'Customer has an active relationship at the asset site', ok: !!c && db.customerSites.some((r) => r.customerId === c.id && r.siteId === a.siteId && r.status === 'Active'), detail: a.siteId });
      checks.push({ label: 'Different from the current service relationship', ok: cur?.serviceCustomerId !== c?.id, detail: cur ? `${cur.id} ${cur.serviceCustomerId}` : 'None' });
      reasonCheck();
      const open = db.workOrders.filter((w) => w.assetId === a.id && !['Closed', 'Cancelled'].includes(w.status));
      if (open.length) warnings.push(`${open.map((w) => w.id).join(', ')} keep their existing customer and bound commitments (prospective change only).`);
      changes.push(`${cur ? `End ${cur.id} (${cur.serviceCustomerId})` : 'No current relationship'}; serviced for ${c?.id ?? '?'} from now. Legal owner stays ${a.ownerOrg}.`);
      break;
    }
    case 'cm_agreement_approve': {
      const v = db.agreements.find((x) => x.id === tg.id);
      if (!v) { notFound = `Agreement version ${tg.id} does not exist.`; break; }
      const c = custOf(db, v.customerId)!;
      custScope(c);
      const auth = agreementAuthorityOf(db, user.id, v.customerId);
      checks.push({ label: 'Your delegated agreement authority covers this customer', ok: !!auth.valid, detail: auth.valid ? `${auth.valid.id} to ${auth.valid.expiresAt.slice(0, 10)}` : auth.why });
      checks.push({ label: 'Approver is not the drafter', ok: v.draftedBy !== user.id, detail: `Drafted by ${name(db, v.draftedBy)}` });
      checks.push({ label: 'Version awaits approval', ok: v.status === 'Draft' || v.status === 'In Review', detail: v.status });
      const incomplete = v.rules.filter((r) => (['P1', 'P2', 'P3', 'P4'] as const).some((k) => r.hours[k] == null) || (r.basis === 'Business' && !db.calendars.find((x) => x.id === r.calendarId)?.verified));
      checks.push({ label: 'Every rule has complete targets and a verified calendar where needed', ok: incomplete.length === 0, detail: incomplete.map((r) => r.id).join(', ') || `${v.rules.length} rule(s)` });
      const from = Number.isFinite(timeOf(p.effectiveFrom)) ? timeOf(p.effectiveFrom) : nowMs();
      checks.push({ label: 'Effective date is not in the past (prospective only)', ok: from >= nowMs() - 60_000, detail: new Date(from).toISOString() });
      const sites = v.siteIds === 'all' ? customerSiteIds(db, c) : v.siteIds;
      const clash = db.agreements.filter((o) => o.customerId === v.customerId && o.agreementId !== v.agreementId && effectiveAt(o, from) && (o.siteIds === 'all' || o.siteIds.some((s) => sites.includes(s))) && o.rules.some((r) => v.rules.some((x) => x.kind === r.kind)));
      checks.push({ label: 'No overlapping effective agreement for the same commitment type', ok: clash.length === 0, detail: clash.map((o) => o.id).join(', ') || 'None' });
      const prev = db.agreements.filter((o) => o.agreementId === v.agreementId && o.status === 'Effective');
      changes.push(`${v.id} becomes Effective from ${new Date(from).toISOString()}`, ...prev.map((o) => `${o.id} superseded from that time; its existing commitment instances keep their bound targets`));
      warnings.push('Approval applies to work created on or after the effective time only. Nothing already bound is recalculated.');
      break;
    }
    case 'cm_pause': case 'cm_milestone': case 'cm_followup': {
      const i = instOf(db, tg.id);
      if (!i) { notFound = `Commitment ${tg.id} does not exist.`; break; }
      siteId = i.siteId;
      const st = statusOf(db, i);
      const c = custOf(db, i.customerId)!;
      if (input.actionType === 'cm_followup') {
        const owner = db.users.find((u) => u.id === str(p.ownerUserId));
        checks.push({ label: 'Owner is an internal user who can see this account', ok: !!owner && owner.role !== 'customer' && can(owner.role, 'cust.view') && inScope(owner, db, i.siteId), detail: owner?.name ?? 'Owner required' });
        checks.push({ label: 'Note recorded', ok: str(p.note).length >= 5, detail: str(p.note) || 'Note required' });
        changes.push(`Internal follow-up for ${i.id} (${i.workOrderId}) to ${owner?.name ?? '?'}; no customer contact, no status change`);
        break;
      }
      if (input.actionType === 'cm_pause' || !completionOf(db, i)) checks.push({ label: 'Commitment is open', ok: OPEN_STATES.includes(st), detail: st });
      if (input.actionType === 'cm_pause') {
        const rule = db.agreements.find((v) => v.id === i.versionId)?.rules.find((r) => r.id === i.ruleId);
        const s = timeOf(p.start), e = timeOf(p.end);
        checks.push({ label: 'Reason is allowed by the agreement rule', ok: !!rule?.pauseReasons.includes(str(p.reason)), detail: rule?.pauseReasons.length ? `Allowed: ${rule.pauseReasons.join('; ')}` : 'This rule allows no pauses' });
        checks.push({ label: 'Interval is valid and after the trigger', ok: Number.isFinite(s) && Number.isFinite(e) && e > s && s >= ms(i.triggerAt) && e <= nowMs() + 24 * HOUR, detail: `${str(p.start)} → ${str(p.end)}` });
        const overlap = db.clockPauses.filter((x) => x.instanceId === i.id && ms(x.start) < e && s < ms(x.end));
        checks.push({ label: 'Does not overlap an existing pause', ok: overlap.length === 0, detail: overlap.map((x) => x.id).join(', ') || 'None' });
        checks.push({ label: 'Evidence note recorded', ok: str(p.note).length >= 5, detail: str(p.note) || 'Note required' });
        if (Number.isFinite(s) && Number.isFinite(e) && e > s) {
          const next = adjustedDue(db, i, [...db.clockPauses.filter((x) => x.instanceId === i.id), { id: 'tmp', instanceId: i.id, reason: '', start: new Date(s).toISOString(), end: new Date(e).toISOString(), approvedBy: user.id, at: nowISO(), note: '' }]);
          changes.push(`Adjusted due ${i.adjustedDue} → ${next ? new Date(next).toISOString() : '—'} (original ${i.originalDue} kept)`);
        }
      } else {
        const t = timeOf(p.occurredAt);
        checks.push({ label: 'Milestone type is completed by a human-recorded event', ok: i.kind === 'Response', detail: i.kind === 'Restoration' ? 'Restoration completes only on an M08 authorized release' : i.kind });
        checks.push({ label: 'Occurrence time is after the trigger and not in the future', ok: Number.isFinite(t) && t >= ms(i.triggerAt) && t <= nowMs(), detail: str(p.occurredAt) || 'Time required' });
        checks.push({ label: 'Source reference recorded', ok: str(p.sourceRef).length >= 3, detail: str(p.sourceRef) || 'For example a call log or job note' });
        const done = completionOf(db, i);
        if (done) checks.push({ label: 'Earlier milestone exists: this must be a correction with a reason', ok: str(p.correction) === 'true' && str(p.reason).length >= 5, detail: `${done.id} at ${done.occurredAt}` });
        if (Number.isFinite(t) && i.adjustedDue) changes.push(`Response at ${new Date(t).toISOString()} → ${t <= ms(i.adjustedDue) ? 'Met' : 'Missed'} against ${i.adjustedDue}`);
        warnings.push('A draft or automatic acknowledgement is not a qualified response.');
      }
      void c;
      break;
    }
    case 'cm_update_save': {
      const c = custOf(db, tg.id);
      if (!c) { notFound = `Customer ${tg.id} does not exist.`; break; }
      custScope(c);
      const ct = db.contacts.find((x) => x.id === str(p.contactId) && x.customerId === c.id);
      checks.push({ label: 'Recipient is a contact of this customer', ok: !!ct, detail: ct ? `${ct.id} (${ct.status})` : 'Contact required' });
      const w = str(p.workOrderId) ? db.workOrders.find((x) => x.id === str(p.workOrderId)) : undefined;
      if (str(p.workOrderId)) checks.push({ label: 'Job belongs to this customer and your scope', ok: !!w && w.customerId === c.id && inScope(user, db, w.siteId), detail: str(p.workOrderId) });
      const leaks = internalLeaks(db, str(p.text));
      checks.push({ label: 'Text has no internal-only details', ok: str(p.text).length >= 10 && leaks.length === 0, detail: leaks.length ? `Remove: ${leaks.join(', ')}` : 'Customer-safe' });
      if (ct?.status !== 'Verified') warnings.push('Recipient is not verified; the draft can be saved but not approved.');
      changes.push(`Save update draft for ${c.id}${w ? ` about ${w.id}` : ''} to ${ct?.id ?? '?'}. Not sent; approval is a separate human step.`);
      break;
    }
    case 'cm_update_approve': {
      const x = db.commDrafts.find((y) => y.id === tg.id);
      if (!x) { notFound = `Update draft ${tg.id} does not exist.`; break; }
      const c = custOf(db, x.customerId)!;
      custScope(c);
      const ct = db.contacts.find((y) => y.id === x.contactId);
      checks.push({ label: 'Draft awaits approval', ok: x.status === 'Draft', detail: x.status });
      checks.push({ label: 'Recipient is verified and not revoked', ok: ct?.status === 'Verified', detail: ct ? `${ct.id} ${ct.status}` : 'No recipient' });
      checks.push({ label: 'Recipient opted in to this channel', ok: !!ct?.channels.some((ch) => ch.channel === x.channel && ch.optIn), detail: x.channel });
      const leaks = internalLeaks(db, x.text);
      checks.push({ label: 'Text has no internal-only details', ok: leaks.length === 0, detail: leaks.join(', ') || 'Customer-safe' });
      changes.push(`${x.id} approved for ${x.channel}. No external channel is configured, so it is recorded as pending delivery (demo).`);
      warnings.push('Approving an update does not record a qualified response or change any commitment.');
      break;
    }
  }
  if (siteId) checks.unshift({ label: 'Inside your site scope', ok: inScope(user, db, siteId), detail: siteId });
  checks.unshift({ label: 'Your role permits this action', ok: can(user.role, perm), detail: user.role });
  return { checks, warnings, changes, perm, siteId, notFound, ok: !notFound && checks.every((c) => c.ok) };
}

export function executeCustomer(user: User, pv: ActionPreviewRecord, via: AuditEntry['via']): Receipt {
  const p = pv.params;
  const ids: ID[] = [];
  return store.transact(user, via, (d, audit0): Receipt => {
    const audit = (a: Omit<AuditEntry, 'id' | 'at' | 'actorUserId' | 'actorRole' | 'via' | 'outcome'>) => { audit0({ outcome: 'success', ...a }); ids.push(`AUD-${String(d.counters.AUD ?? 0).padStart(6, '0')}`); };
    let resultRef = ''; let message = '';
    switch (pv.actionType) {
      case 'cm_customer_draft': {
        let n = d.customers.length + 1; let id = '';
        do id = `C-${String(n++).padStart(2, '0')}`; while (d.customers.some((c) => c.id === id));
        const sites = str(p.siteIds).split(',').map((s) => s.trim()).filter(Boolean);
        d.customers.push({ id, name: str(p.name), type: (str(p.type) || 'Airline') as Customer['type'], siteIds: [], slaPolicyId: 'SLA-STD', contactRole: 'To be verified', status: 'Draft', coordinatorId: user.id, source: 'Created in M10 (demo)', version: 1 });
        for (const s of sites) d.customerSites.push({ id: `CSR-${id.slice(2)}${s.slice(2)}`, customerId: id, siteId: s, status: 'Unverified', from: nowISO(), ownerUserId: user.id, service: 'Proposed', source: 'Draft account proposal' });
        audit({ action: 'Customer account draft created', entity: 'customer', entityId: id, detail: `${str(p.name)}; proposed sites ${sites.join(', ')}${p.duplicateReviewed ? '; possible duplicate reviewed' : ''}`, after: 'Draft' });
        resultRef = id; message = `${id} created as a Draft account. It has no commitments or access until activated.`;
        break;
      }
      case 'cm_customer_status': {
        const c = d.customers.find((x) => x.id === pv.target.id)!;
        const from = c.status ?? 'Active'; const to = str(p.status) as NonNullable<Customer['status']>;
        if (from === 'Draft' && to === 'Active') for (const r of d.customerSites.filter((x) => x.customerId === c.id && x.status === 'Unverified')) { r.status = 'Active'; if (!c.siteIds.includes(r.siteId)) c.siteIds.push(r.siteId); }
        c.status = to; c.statusReason = str(p.reason); c.version = (c.version ?? 1) + 1;
        audit({ action: 'Customer status changed', entity: 'customer', entityId: c.id, detail: str(p.reason), before: from, after: to });
        resultRef = c.id; message = `${c.id} is now ${to}. History and open work are preserved.`;
        break;
      }
      case 'cm_contact_status': {
        const ct = d.contacts.find((x) => x.id === pv.target.id)!;
        const from = ct.status; ct.status = str(p.status) as typeof ct.status; ct.statusReason = str(p.reason); ct.version++;
        if (ct.status === 'Verified') { ct.verifiedBy = user.id; ct.verifiedAt = nowISO(); }
        audit({ action: `Customer contact ${ct.status.toLowerCase()}`, entity: 'contact', entityId: ct.id, detail: str(p.reason), before: from, after: ct.status });
        resultRef = ct.id; message = `${ct.id} is ${ct.status}.`;
        break;
      }
      case 'cm_asset_service': {
        const a = d.assets.find((x) => x.id === pv.target.id)!;
        const cur = d.assetServices.find((r) => r.assetId === a.id && r.status === 'Active');
        if (cur) { cur.status = 'Ended'; cur.to = nowISO(); }
        const id = `ASR-${String(d.assetServices.length + 1).padStart(3, '0')}`;
        const cid = str(p.serviceCustomerId);
        d.assetServices.push({ id, assetId: a.id, ownerOrg: a.ownerOrg, ownerCustomerId: d.customers.find((c) => c.name === a.ownerOrg)?.id, serviceCustomerId: cid, custodian: a.custodian, serviceSiteId: a.siteId, from: nowISO(), status: 'Active', approvedBy: user.id, reason: str(p.reason), source: 'M10 decision' });
        a.customerId = cid; a.version++;
        audit({ action: 'Asset service relationship changed', entity: 'asset', entityId: a.id, detail: `${str(p.reason)}; legal owner unchanged (${a.ownerOrg})`, before: cur?.serviceCustomerId ?? 'None', after: cid });
        resultRef = id; message = `${a.id} is now serviced for ${cid} (${id}). Existing jobs keep their bound commitments.`;
        break;
      }
      case 'cm_agreement_approve': {
        const v = d.agreements.find((x) => x.id === pv.target.id)!;
        const from = Number.isFinite(timeOf(p.effectiveFrom)) ? new Date(timeOf(p.effectiveFrom)).toISOString() : nowISO();
        for (const o of d.agreements.filter((x) => x.agreementId === v.agreementId && x.status === 'Effective')) { o.status = 'Superseded'; o.effectiveTo = from; o.version++; }
        v.status = 'Effective'; v.effectiveFrom = from; v.approvedBy = user.id; v.approvedAt = nowISO(); v.version++;
        audit({ action: 'Agreement version approved', entity: 'agreement', entityId: v.id, detail: `${v.title}; effective ${from}; ${str(p.note)}`, before: 'Draft', after: 'Effective' });
        resultRef = v.id; message = `${v.id} is Effective from ${from}. Earlier commitments keep their original targets.`;
        break;
      }
      case 'cm_pause': {
        const i = d.commitmentInstances.find((x) => x.id === pv.target.id)!;
        const id = nextId(d, 'PAU');
        d.clockPauses.push({ id, instanceId: i.id, reason: str(p.reason), start: new Date(timeOf(p.start)).toISOString(), end: new Date(timeOf(p.end)).toISOString(), approvedBy: user.id, at: nowISO(), note: str(p.note) });
        const before = i.adjustedDue;
        const next = adjustedDue(d, i);
        i.adjustedDue = next ? new Date(next).toISOString() : i.adjustedDue;
        i.trace.push(`Pause ${id} (${str(p.reason)}) approved by ${name(d, user.id)}: adjusted due ${before} → ${i.adjustedDue}`);
        d.commitmentEvents.push({ id: nextId(d, 'CEV'), instanceId: i.id, type: 'Pause applied', occurredAt: nowISO(), recordedAt: nowISO(), by: user.id, sourceRef: id, note: str(p.note) });
        audit({ action: 'Commitment clock pause applied', entity: 'commitment', entityId: i.id, detail: `${id}: ${str(p.reason)}; ${str(p.note)}`, before: before ?? '—', after: i.adjustedDue ?? '—' });
        resultRef = id; message = `Pause ${id} applied. ${i.id} is now due ${i.adjustedDue}; the original target is kept.`;
        break;
      }
      case 'cm_milestone': {
        const i = d.commitmentInstances.find((x) => x.id === pv.target.id)!;
        const prior = completionOf(d, i);
        const id = nextId(d, 'CEV');
        if (prior) { const e = d.commitmentEvents.find((x) => x.id === prior.id)!; e.supersededBy = id; }
        d.commitmentEvents.push({ id, instanceId: i.id, type: 'Qualified response', occurredAt: new Date(timeOf(p.occurredAt)).toISOString(), recordedAt: nowISO(), by: user.id, sourceRef: str(p.sourceRef), note: str(p.reason) || undefined, supersedes: prior?.id });
        const st = statusOf(d, i);
        audit({ action: prior ? 'Commitment milestone corrected' : 'Qualified response recorded', entity: 'commitment', entityId: i.id, detail: `${str(p.sourceRef)} at ${str(p.occurredAt)}${prior ? `; supersedes ${prior.id}: ${str(p.reason)}` : ''}`, after: st });
        resultRef = id; message = `${i.id} response recorded (${id}): ${st}.`;
        break;
      }
      case 'cm_followup': {
        const i = d.commitmentInstances.find((x) => x.id === pv.target.id)!;
        const id = nextId(d, 'FU');
        d.followUps.push({ id, exceptionKey: `CMT:${i.id}`, target: { kind: 'workOrder', id: i.workOrderId }, ownerUserId: str(p.ownerUserId), note: str(p.note), dueAt: i.adjustedDue ?? new Date(nowMs() + 8 * HOUR).toISOString(), status: 'Open', createdBy: user.id, createdAt: nowISO() });
        audit({ action: 'Internal commitment follow-up created', entity: 'followUp', entityId: id, detail: `${i.id} (${i.workOrderId}) → ${name(d, str(p.ownerUserId))}: ${str(p.note)}` });
        resultRef = id; message = `Follow-up ${id} assigned to ${name(d, str(p.ownerUserId))}. No customer was contacted.`;
        break;
      }
      case 'cm_update_save': {
        const id = nextId(d, 'CMD');
        const draft: CommDraft = { id, customerId: pv.target.id, workOrderId: str(p.workOrderId) || undefined, audience: 'Customer', contactId: str(p.contactId), channel: 'In-app (demo)', text: str(p.text),
          facts: String(p.facts ?? '').split('|').filter(Boolean), redactions: ['Technician names', 'Labor and cost', 'Internal notes', 'Other customers'], status: 'Draft', delivery: 'Not sent',
          createdBy: user.id, createdAt: nowISO(), aiDrafted: p.aiDrafted === true || p.aiDrafted === 'true', version: 1, revision: 1 };
        d.commDrafts.push(draft);
        audit({ action: draft.aiDrafted ? 'Customer update draft saved (AI-drafted, simulated)' : 'Customer update draft saved', entity: 'commDraft', entityId: id, detail: `${draft.customerId}${draft.workOrderId ? ` ${draft.workOrderId}` : ''} to ${draft.contactId}; not sent`, after: 'Draft' });
        resultRef = id; message = `${id} saved as a draft. It is not sent and is not a qualified response.`;
        break;
      }
      case 'cm_update_approve': {
        const x = d.commDrafts.find((y) => y.id === pv.target.id)!;
        x.status = 'Approved'; x.approvedBy = user.id; x.approvedAt = nowISO(); x.delivery = 'Pending: no external channel configured'; x.version++;
        audit({ action: 'Customer update approved', entity: 'commDraft', entityId: x.id, detail: `${x.customerId} to ${x.contactId} via ${x.channel}; delivery pending (no external channel configured)`, before: 'Draft', after: 'Approved' });
        resultRef = x.id; message = `${x.id} approved. Delivery is pending because no external channel is configured in the demo.`;
        break;
      }
    }
    const x = d.previews.find((y) => y.id === pv.id)!;
    x.status = 'Executed'; x.resultRef = resultRef;
    d.idempotency[`preview:${pv.id}`] = { at: nowISO(), resultRef };
    return { previewId: pv.id, actionType: pv.actionType, resultRef, message, auditIds: ids, replayed: false };
  });
}
