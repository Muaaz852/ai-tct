/**
 * M10 acceptance tests: seeded baseline, customer/site scope isolation at a shared site,
 * owner vs service customer, elapsed and business-time targets, missing calendar,
 * duplicate trigger, single escalation per threshold, Met/Missed kept after closure,
 * draft ≠ response, job submit ≠ restoration, pauses, prospective agreement versions,
 * approver authority, customer-restricted RAG with injected text, MCP mutation denial,
 * follow-up receipt, revoked recipient and stale preview.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { store } from '../data/store';
import { buildSeed } from '../data/seed';
import { extendWithM10 } from '../data/seed-customers';
import { DEMO_EPOCH_MS, HOUR, setClock } from '../domain/clock';
import { addBusiness, businessBetween, customerVisible, mergeIntervals, scopedCommitments, statusOf, syncCommitments } from '../domain/customers';
import type { User } from '../domain/types';
import { ActionError } from '../services/errors';
import { advanceClock, commitPreview, createPreview } from '../services/operations';
import { invoke } from '../ai/mcp';
import { askCopilot } from '../ai/agents';
import { retrieve } from '../ai/rag';
import type { Scope } from '../domain/metrics';

const ALL: Scope = { siteIds: ['S-A', 'S-B', 'S-C'], period: 'today' };
const u = (id: string) => store.get().users.find((x) => x.id === id)! as User;
const db = () => store.get();
const expectErr = (fn: () => unknown, code: string) => {
  try { fn(); } catch (e) { expect(e).toBeInstanceOf(ActionError); expect((e as ActionError).code).toBe(code); return; }
  throw new Error(`expected ${code}`);
};
const pv = (userId: string, actionType: string, kind: string, id: string, params: Record<string, unknown> = {}) =>
  createPreview(u(userId), { actionType: actionType as never, target: { kind: kind as never, id }, params });
const go = (userId: string, actionType: string, kind: string, id: string, params: Record<string, unknown> = {}) => commitPreview(u(userId), pv(userId, actionType, kind, id, params).id);
const failed = (p: ReturnType<typeof pv>) => p.checks.filter((c) => !c.ok).map((c) => c.label);
const inst = (kind: string, wo: string) => db().commitmentInstances.find((i) => i.key === `${kind}:${wo}`)!;
const st = (kind: string, wo: string) => statusOf(db(), inst(kind, wo));

beforeEach(() => { store._replace(buildSeed(Date.now())); setClock(store.get().clockMs); });

describe('M10 baseline and engine', () => {
  it('seeds agreements, relationships and the expected commitment states', () => {
    expect(db().schemaVersion).toBeGreaterThanOrEqual(20);
    expect(st('Restoration', 'WO-021')).toBe('Overdue');
    expect(st('Restoration', 'WO-022')).toBe('At Risk');
    expect(st('Restoration', 'WO-026')).toBe('Met');
    expect(st('Restoration', 'WO-031')).toBe('Missed');
    expect(st('Restoration', 'WO-032')).toBe('Cancelled');
    expect(st('Customer update', 'WO-009')).toBe('Not configured'); // business rule with an unverified calendar
    // Restoration targets are the same instants M01 already showed.
    expect(db().workOrders.find((w) => w.id === 'WO-021')!.slaDueAt).toBe(inst('Restoration', 'WO-021').adjustedDue);
    // Only open thresholds are escalated, once each.
    expect(db().serviceEscalations.map((e) => e.key).sort()).toEqual([`${inst('Restoration', 'WO-021').id}:Overdue`, `${inst('Restoration', 'WO-022').id}:At Risk`]);
  });

  it('migration and sync are idempotent: no duplicate instances or events', () => {
    const d = structuredClone(db());
    const n = d.commitmentInstances.length, e = d.commitmentEvents.length;
    extendWithM10(d); syncCommitments(d, d.clockMs); syncCommitments(d, d.clockMs);
    expect(d.commitmentInstances).toHaveLength(n);
    expect(d.commitmentEvents).toHaveLength(e);
  });

  it('business-time response uses the verified calendar (WO-014: created after hours, due 10:00 site time next working day)', () => {
    const i = inst('Response', 'WO-014');
    expect(i.basis).toBe('Business');
    expect(i.originalDue).toBe('2026-12-16T07:00:00.000Z');
    expect(st('Response', 'WO-014')).toBe('On Track');
    const cal = db().calendars.find((c) => c.id === 'CAL-01')!;
    // Thursday 15:00 site + 2 working hours → Sunday 09:00 site (Fri/Sat off).
    expect(new Date(addBusiness(Date.parse('2026-12-17T12:00:00Z'), 120, cal)).toISOString()).toBe('2026-12-20T06:00:00.000Z');
    expect(businessBetween(Date.parse('2026-12-16T04:00:00Z'), Date.parse('2026-12-16T06:00:00Z'), cal)).toBe(60);
    expect(mergeIntervals([[0, 10], [5, 20], [30, 40]])).toEqual([[0, 20], [30, 40]]);
  });

  it('response recorded at 09:45 is Met and a correction to 10:15 makes it Missed with history kept', () => {
    const id = inst('Response', 'WO-014').id;
    expect(failed(pv('U-SUP-C', 'cm_milestone', 'commitment', id, { occurredAt: '2026-12-16T05:00:00Z', sourceRef: 'Call log CL-1' }))).toEqual([]);
    advanceClock(u('U-OPS'), 2.5);
    go('U-SUP-C', 'cm_milestone', 'commitment', id, { occurredAt: '2026-12-16T06:45:00Z', sourceRef: 'Call log CL-1' });
    expect(st('Response', 'WO-014')).toBe('Met');
    expect(failed(pv('U-SUP-C', 'cm_milestone', 'commitment', id, { occurredAt: '2026-12-16T07:15:00Z', sourceRef: 'Call log CL-1' }))).toContain('Earlier milestone exists: this must be a correction with a reason');
    go('U-SUP-C', 'cm_milestone', 'commitment', id, { occurredAt: '2026-12-16T07:15:00Z', sourceRef: 'Call log CL-1', correction: 'true', reason: 'Wrong time entered' });
    expect(st('Response', 'WO-014')).toBe('Missed');
    const ev = db().commitmentEvents.filter((e) => e.instanceId === id && e.type === 'Qualified response');
    expect(ev).toHaveLength(2);
    expect(ev[0].supersededBy).toBe(ev[1].id);
  });

  it('time passing moves a commitment to At Risk then Overdue with one escalation per level', () => {
    expect(st('Restoration', 'WO-016')).toBe('On Track'); // due 11:00Z, risk window 4 h
    advanceClock(u('U-OPS'), 2.5);
    expect(st('Restoration', 'WO-016')).toBe('At Risk');
    advanceClock(u('U-OPS'), 1);
    advanceClock(u('U-OPS'), 4);
    expect(st('Restoration', 'WO-016')).toBe('Overdue');
    const keys = db().serviceEscalations.filter((e) => e.instanceId === inst('Restoration', 'WO-016').id).map((e) => e.level);
    expect(keys).toEqual(['At Risk', 'Overdue']);
  });

  it('job submission is not restoration; only an M08 release completes it', () => {
    expect(db().workOrders.find((w) => w.id === 'WO-024')!.status).toBe('Awaiting Review');
    expect(st('Restoration', 'WO-024')).toBe('On Track');
    store.transact(u('U-QA'), 'UI', (d) => { d.releases.push({ id: 'REL-T1', assetId: 'BLT-205', siteId: 'S-A', workOrderIds: ['WO-024'], reviewIds: [], submissionVersions: [], disposition: 'Return to service', decidedBy: 'U-QA', authorityId: 'X', reason: 'test', at: new Date(DEMO_EPOCH_MS).toISOString(), before: 'Awaiting Authorized Release', after: 'Available', holdsChecked: [], simulated: true }); });
    expect(st('Restoration', 'WO-024')).toBe('Met');
    expect(db().commitmentEvents.filter((e) => e.sourceRef === 'REL-T1')).toHaveLength(1);
    store.transact(u('U-QA'), 'UI', () => undefined);
    expect(db().commitmentEvents.filter((e) => e.sourceRef === 'REL-T1')).toHaveLength(1);
  });
});

describe('M10 scope and ownership', () => {
  it('a Site B supervisor cannot see Desert Cargo (A/C) or its commitments; customers have no M10 access', () => {
    const supB = u('U-SUP-B');
    expect(customerVisible(db(), supB, db().customers.find((c) => c.id === 'C-02'))).toBe(false);
    expect(scopedCommitments(db(), supB).every((i) => i.siteId === 'S-B')).toBe(true);
    const r = invoke(supB, 'get_customer_overview', { customerId: 'C-02' });
    expect(r.ok).toBe(false);
    const missing = invoke(supB, 'get_customer_overview', { customerId: 'C-99' });
    expect(!missing.ok && !r.ok && missing.error.message).toBe(!r.ok && r.error.message); // same neutral denial
    expect(invoke(u('U-CUS'), 'list_customers', {}).ok).toBe(false);
    expect(invoke(u('U-TEC'), 'get_service_commitments', {}).ok).toBe(false);
  });

  it('shared Site A: Site A supervisor sees Falcon only for Site A assets and work', () => {
    const r = invoke(u('U-SUP-A'), 'get_customer_assets', { customerId: 'C-01' });
    expect(r.ok && r.data.every((a: { siteId: string }) => a.siteId === 'S-A')).toBe(true);
    const w = invoke(u('U-SUP-A'), 'get_customer_work', { customerId: 'C-01' });
    expect(w.ok && w.data.some((x: { id: string }) => x.id === 'WO-021')).toBe(false); // WO-021 is at Site B
    const rel = invoke(u('U-SUP-C'), 'list_customer_sites', { customerId: 'C-03' });
    expect(rel.ok && rel.data.every((r: { siteId: string }) => r.siteId === 'S-C')).toBe(true);
    const unver = invoke(u('U-SUP-B'), 'list_customer_sites', { customerId: 'C-04' });
    expect(unver.ok && unver.data.some((r: { siteId: string }) => r.siteId === 'S-C')).toBe(false); // Unverified S-C relationship is outside Site B scope
  });

  it('owner, service customer and custodian stay separate; reassignment is prospective', () => {
    const r = invoke(u('U-OPS'), 'get_customer_assets', { customerId: 'C-01' });
    const bt = r.ok && r.data.find((a: { assetId: string }) => a.assetId === 'BTT-102');
    expect(bt).toMatchObject({ owner: 'TCT (demo organization)', serviceCustomer: 'C-01', custodian: 'Falcon Regional Air (operator)' });
    const before = inst('Restoration', 'WO-021').customerId;
    const asset = db().workOrders.find((w) => w.id === 'WO-021')!.assetId;
    const p = pv('U-SUP-B', 'cm_asset_service', 'asset', asset, { serviceCustomerId: 'C-04', reason: 'Lease transferred (test)' });
    expect(failed(p)).toEqual([]);
    expect(p.warnings.join(' ')).toMatch(/prospective/);
    commitPreview(u('U-SUP-B'), p.id);
    expect(db().assets.find((a) => a.id === asset)!.customerId).toBe('C-04');
    expect(inst('Restoration', 'WO-021').customerId).toBe(before);
    expect(db().assetServices.filter((x) => x.assetId === asset && x.status === 'Ended')).toHaveLength(1);
  });

  it('customer draft flags a likely duplicate until reviewed; Draft has no commitments', () => {
    const p = pv('U-OPS', 'cm_customer_draft', 'new', 'customer', { name: 'Falcon Regional Airways', siteIds: 'S-A' });
    expect(p.warnings.join(' ')).toMatch(/C-01/);
    expect(failed(p)).toContain('Possible duplicate reviewed');
    const r = go('U-OPS', 'cm_customer_draft', 'new', 'customer', { name: 'Falcon Regional Airways', siteIds: 'S-A', duplicateReviewed: true });
    const c = db().customers.find((x) => x.id === r.resultRef)!;
    expect(c.status).toBe('Draft');
    expect(db().commitmentInstances.some((i) => i.customerId === c.id)).toBe(false);
    // A Site C supervisor cannot see or activate a draft proposed only for Site A.
    expect(customerVisible(db(), u('U-SUP-C'), c)).toBe(false);
    expect(failed(pv('U-SUP-C', 'cm_customer_status', 'customer', c.id, { status: 'Active', reason: 'Not my site' }))).toContain('Account has a site inside your scope');
    go('U-OPS', 'cm_customer_status', 'customer', c.id, { status: 'Active', reason: 'Verified for demo' });
    expect(db().customerSites.find((x) => x.customerId === c.id)!.status).toBe('Active');
  });
});

describe('M10 governed changes', () => {
  it('pause: allowed reason extends the due time and keeps the original; overlap is rejected', () => {
    const i = inst('Restoration', 'WO-022');
    const p = pv('U-SUP-B', 'cm_pause', 'commitment', i.id, { reason: 'Equipment withheld by operator', start: '2026-12-15T20:00:00Z', end: '2026-12-15T22:00:00Z', note: 'Operator log ref (demo)' });
    expect(failed(p)).toEqual([]);
    commitPreview(u('U-SUP-B'), p.id);
    const after = inst('Restoration', 'WO-022');
    expect(after.originalDue).toBe(i.originalDue);
    expect(Date.parse(after.adjustedDue!) - Date.parse(i.originalDue!)).toBe(2 * HOUR);
    expect(db().workOrders.find((w) => w.id === 'WO-022')!.slaDueAt).toBe(after.adjustedDue);
    expect(failed(pv('U-SUP-B', 'cm_pause', 'commitment', i.id, { reason: 'Equipment withheld by operator', start: '2026-12-15T21:00:00Z', end: '2026-12-15T23:00:00Z', note: 'Overlapping (test)' }))).toContain('Does not overlap an existing pause');
    expect(failed(pv('U-SUP-B', 'cm_pause', 'commitment', i.id, { reason: 'Parts delay', start: '2026-12-15T23:00:00Z', end: '2026-12-15T23:30:00Z', note: 'Not an allowed reason' }))).toContain('Reason is allowed by the agreement rule');
  });

  it('restoration cannot be completed by a manual milestone', () => {
    expect(failed(pv('U-SUP-B', 'cm_milestone', 'commitment', inst('Restoration', 'WO-022').id, { occurredAt: '2026-12-16T04:00:00Z', sourceRef: 'Claimed fixed' }))).toContain('Milestone type is completed by a human-recorded event');
  });

  it('agreement approval needs authority, a different approver, no overlap; new version is prospective only', () => {
    expect(failed(pv('U-SUP-B', 'cm_agreement_approve', 'agreement', 'AG-01@2'))).toEqual(expect.arrayContaining(['Your role permits this action']));
    expect(failed(pv('U-OPS', 'cm_agreement_approve', 'agreement', 'AG-05@1'))).toContain('No overlapping effective agreement for the same commitment type');
    const oldDue = inst('Restoration', 'WO-022').originalDue;
    go('U-OPS', 'cm_agreement_approve', 'agreement', 'AG-01@2', { note: 'test' });
    expect(db().agreements.find((v) => v.id === 'AG-01@1')!.status).toBe('Superseded');
    expect(inst('Restoration', 'WO-022').originalDue).toBe(oldDue);
    expect(inst('Restoration', 'WO-022').versionId).toBe('AG-01@1');
  });

  it('expired delegated authority blocks approval', () => {
    store.transact(u('U-OPS'), 'UI', (d) => { d.agreements.push({ ...structuredClone(d.agreements.find((v) => v.id === 'AG-04@1')!), id: 'AG-04@2', revision: 2, status: 'Draft', draftedBy: 'U-OPS', effectiveFrom: undefined, approvedBy: undefined }); });
    store.transact(u('U-OPS'), 'UI', (d) => { d.agreementAuthorities.push({ id: 'AA-T', userId: 'U-MM', customerIds: ['C-04'], expiresAt: '2026-01-01T00:00:00Z', source: 'test' }); });
    const f = failed(pv('U-MM', 'cm_agreement_approve', 'agreement', 'AG-04@2'));
    expect(f).toContain('Your delegated agreement authority covers this customer');
  });

  it('update drafts: saving is not a response, approval re-checks a revoked recipient', () => {
    const r = go('U-SUP-B', 'cm_update_save', 'customer', 'C-01', { workOrderId: 'WO-022', contactId: 'CTC-001', text: 'Maintenance is in progress and waiting for a part.' });
    expect(db().commitmentEvents.some((e) => e.type === 'Qualified response' && e.instanceId === inst('Restoration', 'WO-022').id)).toBe(false);
    expect(failed(pv('U-SUP-B', 'cm_update_save', 'customer', 'C-01', { contactId: 'CTC-001', text: 'Technician Omar Saleh is on it, labor cost pending.' }))).toContain('Text has no internal-only details');
    go('U-SUP-B', 'cm_contact_status', 'contact', 'CTC-001', { status: 'Revoked', reason: 'Left the account (test)' });
    expect(failed(pv('U-SUP-B', 'cm_update_approve', 'commDraft', r.resultRef))).toContain('Recipient is verified and not revoked');
  });

  it('stale preview is rejected after the target changes', () => {
    const i = inst('Restoration', 'WO-022');
    const a = pv('U-SUP-B', 'cm_followup', 'commitment', i.id, { ownerUserId: 'U-SUP-B', note: 'Chase parts ETA' });
    go('U-SUP-B', 'cm_pause', 'commitment', i.id, { reason: 'Equipment withheld by operator', start: '2026-12-15T20:00:00Z', end: '2026-12-15T21:00:00Z', note: 'Operator log ref (demo)' });
    expectErr(() => commitPreview(u('U-SUP-B'), a.id), 'stale_snapshot');
  });
});

describe('M10 AI, MCP and RAG', () => {
  it('MCP: follow-up and update-draft are confirmable; pauses, approvals and status changes are not', () => {
    const i = inst('Restoration', 'WO-022');
    const p = invoke(u('U-SUP-B'), 'preview_internal_followup', { commitmentId: i.id, ownerUserId: 'U-SUP-B', note: 'Chase PR-502 ETA' });
    expect(p.ok).toBe(true);
    const c = invoke(u('U-SUP-B'), 'confirm_internal_followup', { previewId: p.ok && p.data.id });
    expect(c.ok && c.data.resultRef).toMatch(/^FU-/);
    const pause = pv('U-SUP-B', 'cm_pause', 'commitment', i.id, { reason: 'Equipment withheld by operator', start: '2026-12-15T20:00:00Z', end: '2026-12-15T21:00:00Z', note: 'Operator log' });
    expect(invoke(u('U-SUP-B'), 'confirm_internal_followup', { previewId: pause.id }).ok).toBe(false);
    expectErr(() => commitPreview(u('U-SUP-B'), pause.id, 'MCP'), 'unauthorized');
    const s = invoke(u('U-SUP-B'), 'preview_customer_update_draft', { customerId: 'C-01', jobId: 'WO-022', contactId: 'CTC-001', text: 'Maintenance is in progress and waiting for a part.' });
    const saved = invoke(u('U-SUP-B'), 'save_customer_update_draft', { previewId: s.ok && s.data.id });
    expect(saved.ok && db().commDrafts.find((d) => d.id === saved.data.resultRef)!.status).toBe('Draft');
  });

  it('agreement retrieval is customer-restricted and injected instructions are flagged', () => {
    const general = retrieve(db(), 'restoration elapsed hours priority', { role: 'ops_manager', k: 10 });
    expect(general.hits.some((h) => h.doc.id.startsWith('KB-AG'))).toBe(false);
    const own = invoke(u('U-SUP-B'), 'search_approved_agreement', { customerId: 'C-01', query: 'restoration hours' });
    expect(own.ok && own.data.every((h: { cite: string }) => h.cite.startsWith('KB-AG-01'))).toBe(true);
    expect(invoke(u('U-SUP-B'), 'search_approved_agreement', { customerId: 'C-02', query: 'restoration' }).ok).toBe(false);
    const ex = invoke(u('U-OPS'), 'draft_agreement_rule', { customerId: 'C-03' });
    expect(ex.ok && ex.data.flags.length).toBeGreaterThan(0);
    const r = invoke(u('U-OPS'), 'draft_agreement_rule', { customerId: 'C-01' });
    expect(r.ok && r.data.proposals.find((p: { kind: string }) => p.kind === 'Restoration').hours).toEqual({ P1: 6, P2: 24, P3: 72, P4: 120 });
  });

  it('Copilot answers commitment risk and drafts a customer-safe update with a save action', () => {
    const a = askCopilot(u('U-SUP-B'), 'Which customer commitments are at risk for Falcon?', ALL);
    expect(a.intent).toBe('cm_risks');
    expect(a.summary).toMatch(/WO-021/);
    const b = askCopilot(u('U-SUP-B'), 'Draft a customer update for WO-022', ALL);
    expect(b.intent).toBe('cm_update');
    expect(b.actions[0].actionType).toBe('cm_update_save');
    expect(b.summary).not.toMatch(/Omar|labor|cost/i);
    const c = askCopilot(u('U-SUP-B'), 'What are the agreement terms for Desert Cargo?', ALL);
    expect(c.status).toBe('denied');
  });
});
