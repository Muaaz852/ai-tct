/**
 * M02 acceptance tests (M02 §13, AC01–AC34) at the service, MCP and agent
 * layers. UI-only parts (AC13 camera fallback, AC30 responsive/keyboard) are
 * checked in the browser walkthrough; their data contracts are covered here.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { store } from '../data/store';
import { buildSeed } from '../data/seed';
import { REGISTRATION_DOCS } from '../data/seed-equipment';
import { availabilityCounts, siteSummary, staleTelemetry, type Scope } from '../domain/metrics';
import { dataGaps, queryAssets, telemetryStatus } from '../domain/equipment';
import type { User } from '../domain/types';
import { ActionError } from '../services/errors';
import { detectExceptions } from '../services/exceptions';
import { attemptRelease, cancelPreview, commitPreview, createPreview, simulateConcurrentChange } from '../services/operations';
import {
  checkDuplicates, lookupAsset, previewFleetImport, recordObservation, submitDocumentForReview, submitMeterObservation, uploadFixture, type RegistrationFields,
} from '../services/equipment';
import { invoke } from '../ai/mcp';
import { askCopilot } from '../ai/agents';
import { assetIntelligence, extractRegistration } from '../ai/equipment-agents';
import { retrieve } from '../ai/rag';

const ALL: Scope = { siteIds: ['S-A', 'S-B', 'S-C'], period: 'today' };
const u = (id: string) => store.get().users.find((x) => x.id === id)! as User;
const db = () => store.get();
const asset = (id: string) => db().assets.find((a) => a.id === id)!;
const expectErr = (fn: () => unknown, code: string) => {
  try { fn(); } catch (e) { expect(e).toBeInstanceOf(ActionError); expect((e as ActionError).code).toBe(code); return e as ActionError; }
  throw new Error(`expected ${code}`);
};
const run = (userId: string, input: Parameters<typeof createPreview>[1]) => {
  const pv = createPreview(u(userId), input);
  return { pv, commit: () => commitPreview(u(userId), pv.id) };
};
const regFields = (over: Partial<RegistrationFields> = {}): RegistrationFields => ({
  code: 'GPU-031', modelId: 'MDL-GPU-90', serial: 'DEMO-GPU-7777', year: 2025, siteId: 'S-A', zone: 'Workshop A1', ownership: 'TCT owned', ...over,
});

beforeEach(() => store._replace(buildSeed(Date.now())));

describe('registry reconciles with M01', () => {
  it('M02-AC01: 40 active assets; availability and site totals equal the M01 seed', () => {
    const rows = queryAssets(db(), u('U-MM'), {});
    expect(rows).toHaveLength(40);
    const av = availabilityCounts(db(), ALL);
    expect(av.total).toBe(40);
    expect(av.counts).toEqual({ Available: 27, 'In Use': 5, Breakdown: 3, Maintenance: 3, 'Awaiting Authorized Release': 2 });
    const bySite = Object.fromEntries(siteSummary(db(), ALL).map((s) => [s.siteId, s.total]));
    expect(bySite).toEqual({ 'S-A': 18, 'S-B': 14, 'S-C': 8 });
    expect(db().assets.filter((a) => a.lifecycle === 'Registration Draft').map((a) => a.id)).toEqual(['GPU-030']); // fixture outside active counts
  });
  it('AC02: site/category/customer filters are scoped; supervisors never get other sites', () => {
    expect(queryAssets(db(), u('U-MM'), { siteIds: ['S-A'] })).toHaveLength(18);
    expect(queryAssets(db(), u('U-MM'), { typeId: 'GPU' }).every((a) => a.typeId === 'GPU')).toBe(true);
    expect(queryAssets(db(), u('U-MM'), { customerId: 'C-01' }).every((a) => a.customerId === 'C-01')).toBe(true);
    const sup = queryAssets(db(), u('U-SUP-A'), {});
    expect(sup).toHaveLength(18);
    expect(sup.every((a) => a.siteId === 'S-A')).toBe(true);
    expect(queryAssets(db(), u('U-SUP-A'), { siteIds: ['S-B'] })).toHaveLength(0);
    const r = invoke(u('U-SUP-A'), 'list_assets', { q: 'GPU-021' });
    expect(r.ok && r.data.total).toBe(0);
  });
  it('AC03: exact and partial search by code, serial, model and external ID return each asset once', () => {
    expect(queryAssets(db(), u('U-MM'), { q: 'GPU-024' }).map((a) => a.id)).toEqual(['GPU-024']);
    const serial = asset('BTT-107').serial;
    expect(queryAssets(db(), u('U-MM'), { q: serial.toLowerCase() }).map((a) => a.id)).toEqual(['BTT-107']);
    expect(queryAssets(db(), u('U-MM'), { q: 'gpu-02' }).length).toBeGreaterThan(3);
    expect(queryAssets(db(), u('U-MM'), { q: asset('BLT-204').telemetrySourceId! }).map((a) => a.id)).toEqual(['BLT-204']);
  });
  it('AC04: GPU-024 links the shared incident, jobs, history and status', () => {
    const r = invoke(u('U-MM'), 'get_asset_history', { assetId: 'GPU-024' });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.data.faults.map((f: any) => f.id).sort()).toEqual(['F-088', 'F-096', 'F-101']);
    expect(r.data.workOrders.map((w: any) => w.id)).toContain('WO-026');
    expect(r.data.serviceRecords.map((s: any) => s.id)).toContain('SR-H01');
    expect(asset('GPU-024').availability).toBe('Breakdown');
    expect(r.data.downtime.some((d: any) => !d.end)).toBe(true);
  });
  it('AC05: non-powered equipment shows meter not applicable, never zero', () => {
    const a = asset('PST-305');
    expect(a.meterHours).toBeNull();
    expect(telemetryStatus(db(), a)).toBe('Not applicable');
    const r = invoke(u('U-MM'), 'get_asset_meter_history', { assetId: 'PST-305' });
    expect(r.ok && r.data.applicable).toBe(false);
    expect(staleTelemetry(db(), ALL).map((x) => x.id)).not.toContain('PST-305');
  });
});

describe('registration and governed edits', () => {
  it('AC06: duplicate asset code is blocked and the existing match is shown safely', () => {
    const { pv, commit } = run('U-SUP-A', { actionType: 'register_asset', target: { kind: 'new', id: 'asset' }, params: regFields({ code: 'gpu-024' }) as never });
    const chk = pv.checks.find((c) => c.label.startsWith('Asset code and external ID'))!;
    expect(chk.ok).toBe(false);
    expect(chk.detail).toMatch(/GPU-024/);
    expectErr(commit, 'duplicate_action');
    expect(db().assets.filter((a) => a.id === 'GPU-024')).toHaveLength(1);
    // a supervisor at Site A must not learn details of a Site B asset
    const d = checkDuplicates(db(), u('U-SUP-A'), { code: 'GPU-021' });
    expect(d[0].assetId).toBe('Another asset');
    expect(d[0].siteName).toBeUndefined();
  });
  it('AC07: suspected serial duplicate is a review warning, never a silent merge', () => {
    const serial = asset('GPU-018').serial;
    const { pv, commit } = run('U-SUP-A', { actionType: 'register_asset', target: { kind: 'new', id: 'asset' }, params: regFields({ serial }) as never });
    expect(pv.warnings.join(' ')).toMatch(/Possible duplicate/);
    commit();
    expect(asset('GPU-031').lifecycle).toBe('Registration Draft');
    expect(asset('GPU-018').serial).toBe(serial);
    expect(db().dataReviews.some((r) => r.kind === 'Serial duplicate' && r.assetId === 'GPU-031' && r.status === 'Open')).toBe(true);
    const act = run('U-MM', { actionType: 'activate_registration', target: { kind: 'asset', id: 'GPU-031' } });
    expect(act.pv.checks.find((c) => c.label === 'No unresolved duplicate review')!.ok).toBe(false);
  });
  it('AC08: draft registration validates required fields and does not change the ready fleet until activated', () => {
    const bad = run('U-SUP-A', { actionType: 'register_asset', target: { kind: 'new', id: 'asset' }, params: regFields({ serial: '', zone: 'Nowhere' }) as never });
    expect(bad.pv.checks.filter((c) => !c.ok).map((c) => c.label)).toEqual(expect.arrayContaining(['Serial recorded', 'Valid site and zone']));
    run('U-SUP-A', { actionType: 'register_asset', target: { kind: 'new', id: 'asset' }, params: regFields() as never }).commit();
    expect(availabilityCounts(db(), ALL).total).toBe(40);
    const act = run('U-MM', { actionType: 'activate_registration', target: { kind: 'asset', id: 'GPU-031' } });
    act.commit();
    const av = availabilityCounts(db(), ALL);
    expect(av.total).toBe(41);
    expect(av.operational).toBe(32); // ready count unchanged; awaiting authorized release
    expect(asset('GPU-031').availability).toBe('Awaiting Authorized Release');
  });
  it('AC09: AI extraction returns fields with evidence and uncertainty, and edits nothing', () => {
    const before = db().dataVersion;
    const x = extractRegistration(db(), 'REGDOC-01');
    const year = x.fields.find((f) => f.field === 'year')!;
    expect(year.confidence).toBe('Low');
    expect(year.evidence).toMatch(/2O25/);
    expect(x.fields.find((f) => f.field === 'code')!.value).toBe('GPU-031');
    expect(x.unresolved.length).toBeGreaterThan(0);
    expect(db().dataVersion).toBe(before);
    const extraction = x.fields.map((f) => ({ field: f.field, value: f.value, confidence: f.confidence, corrected: false }));
    const pv = createPreview(u('U-SUP-A'), { actionType: 'register_asset', target: { kind: 'new', id: 'asset' }, params: { ...regFields({ serial: x.fields.find((f) => f.field === 'serial')!.value }), extraction } as never });
    expect(pv.checks.find((c) => c.label === 'Low-confidence extracted values reviewed')!.ok).toBe(false);
    expect(REGISTRATION_DOCS[1].lines.join(' ')).toMatch(/GPU-024/);
  });
  it('AC10: permitted metadata edit is version-checked and audited with previous and new values', () => {
    const v0 = asset('BTT-106').version;
    run('U-SUP-A', { actionType: 'update_asset_metadata', target: { kind: 'asset', id: 'BTT-106' }, params: { changes: { zone: 'Apron A-South', description: 'Assigned to cargo apron' } } }).commit();
    expect(asset('BTT-106').zone).toBe('Apron A-South');
    expect(asset('BTT-106').version).toBe(v0 + 1);
    const aud = db().audit.filter((a) => a.entityId === 'BTT-106' && a.action.startsWith('Asset field updated'));
    expect(aud.find((a) => a.action.includes('zone'))).toMatchObject({ before: 'GSE park A', after: 'Apron A-South' });
    expect(db().assignments.filter((s) => s.assetId === 'BTT-106')).toHaveLength(2);
    expect(availabilityCounts(db(), ALL).operational).toBe(32);
  });
  it('AC11: cancelling a preview changes nothing', () => {
    const before = JSON.stringify({ a: db().assets, w: db().workOrders, t: db().transfers });
    const v = db().dataVersion;
    const pv = createPreview(u('U-MM'), { actionType: 'archive_asset', target: { kind: 'asset', id: 'GPU-018' }, params: { reason: 'Test only' } });
    cancelPreview(u('U-MM'), pv.id);
    expect(db().dataVersion).toBe(v);
    expect(JSON.stringify({ a: db().assets, w: db().workOrders, t: db().transfers })).toBe(before);
  });
  it('AC12: a concurrent edit makes the preview stale; no lost update', () => {
    const pv = createPreview(u('U-SUP-A'), { actionType: 'update_asset_metadata', target: { kind: 'asset', id: 'BTT-106' }, params: { changes: { custodian: 'Ramp lead A' } } });
    simulateConcurrentChange(pv.id);
    expectErr(() => commitPreview(u('U-SUP-A'), pv.id), 'stale_snapshot');
    expect(asset('BTT-106').custodian).not.toBe('Ramp lead A');
  });
});

describe('lookup, documents and RAG', () => {
  it('AC13: QR token and manual code resolve the authorized record', () => {
    const a = asset('GPU-024');
    expect(a.qrToken).not.toContain(a.serial);
    expect(a.qrToken).not.toMatch(/GPU|C-0|S-A/);
    const r1 = lookupAsset(u('U-TEC'), a.qrToken);
    const r2 = lookupAsset(u('U-TEC'), 'gpu-024');
    expect(r1.ok && r1.asset.id).toBe('GPU-024');
    expect(r2.ok && r2.asset.id).toBe('GPU-024');
  });
  it('AC14: unauthorized QR users are denied without metadata', () => {
    const tok = asset('GPU-021').qrToken; // Site B
    const r = lookupAsset(u('U-TEC'), tok);
    expect(r.ok).toBe(false);
    if (!r.ok) { expect(r.code).toBe('unauthorized'); expect(r.message).not.toMatch(/GPU-021|Site B|Crescent/); }
    const c = lookupAsset(u('U-CUS'), asset('GPU-024').qrToken);
    expect(c.ok).toBe(false);
    if (!c.ok) expect(c.message).not.toMatch(/GPU|Falcon|Site/);
    expect(invoke(u('U-CUS'), 'get_asset', { assetId: 'GPU-024' }).ok).toBe(false);
  });
  it('AC15: RAG for the correct model returns approved applicable sources with revision IDs', () => {
    const r = invoke(u('U-MM'), 'get_applicable_documents', { assetId: 'GPU-024', query: 'output voltage alarm repeat review' });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const ids = r.data.hits.map((h: any) => h.chunk.id);
    expect(ids.some((i: string) => i.startsWith('KB-GPU-101@C'))).toBe(true);
    expect(ids.some((i: string) => i.startsWith('KB-GPU-102@1'))).toBe(true);
  });
  it('AC16: superseded and other-model documents are excluded from current advice', () => {
    const r = retrieve(db(), 'output voltage alarm', { role: 'maint_manager', modelId: 'MDL-GPU-90', assetId: 'GPU-024', equipmentType: 'GPU' });
    expect(r.hits.every((h) => h.doc.status === 'Approved (demo)')).toBe(true);
    expect(r.hits.some((h) => h.doc.id === 'KB-BTT-201')).toBe(false);
    expect(r.excludedObsolete.some((h) => h.doc.id === 'KB-GPU-101' && h.doc.revision === 'B')).toBe(true);
    expect(r.excludedNotApplicable.some((h) => h.doc.id === 'KB-BTT-201')).toBe(true);
    // restricted warranty file: never shown to a technician
    const t = retrieve(db(), 'warranty claim regulator', { role: 'technician', assetId: 'GPU-024', modelId: 'MDL-GPU-90', equipmentType: 'GPU' });
    expect(t.hits.some((h) => h.doc.id === 'KB-GPU-190')).toBe(false);
    const ans = askCopilot(u('U-TEC'), 'Show the warranty claim file documents for GPU-024', ALL);
    expect(JSON.stringify(ans)).not.toMatch(/WC-0091|KB-GPU-190/);
  });
  it('AC17: no approved document gives a clear limitation, no fabricated guidance', () => {
    const ans = askCopilot(u('U-MM'), 'Show relevant documentation for PST-305', ALL);
    expect(ans.citations).toHaveLength(0);
    expect(ans.limitations.join(' ')).toMatch(/No approved document/);
    expect(ans.actions.some((a) => a.actionType === 'request_asset_review')).toBe(true);
  });
  it('AC18: repeat-fault insight is evidence-linked and makes no prediction', () => {
    const x = assetIntelligence(db(), asset('GPU-024'));
    const rep = x.indicators.find((i) => i.kind === 'Repeat fault')!;
    expect(rep.evidence.map((e) => e.id).sort()).toEqual(['F-088', 'F-096', 'F-101']);
    expect(JSON.stringify(x.indicators)).not.toMatch(/probability|% chance|remaining useful life/i);
    expect(x.limitations.join(' ')).toMatch(/not a validated predictive/);
    const ans = askCopilot(u('U-MM'), 'Show relevant documentation for GPU-024 and tell me what service history says about recurring issues', ALL);
    expect(ans.intent).toBe('asset_documents');
    expect(ans.citations.length).toBeGreaterThan(0);
    expect(ans.facts.map((f) => f.text).join(' ')).toMatch(/F-101/);
    expect(ans.actions.some((a) => a.actionType === 'create_service_request_draft')).toBe(true);
  });
});

describe('fleet import, meters and freshness', () => {
  it('AC19/AC21: import preview matches mapped assets, updates allowed fields only and holds unmapped IDs', () => {
    const v = db().dataVersion;
    const b = previewFleetImport(u('U-MM'));
    expect(db().dataVersion).toBe(v);
    const by = (e: string) => b.rows.find((r) => r.eventId === e)!;
    expect(by('imp-5001').outcome).toBe('Update');
    expect(by('imp-5001').diff.find((d) => d.field === 'Zone')?.allowed).toBe(false);
    expect(by('imp-5002').outcome).toBe('Conflict');
    expect(by('imp-5003').outcome).toBe('Unmapped');
    expect(by('imp-5003').matchAssetId).toBeUndefined();
    expect(b.rows[3].outcome).toBe('Duplicate in file');
    expect(by('imp-5004').outcome).toBe('Held for review');
    expect(by('imp-5005').outcome).toBe('Invalid');
    expect(by('imp-4990').outcome).toBe('Already applied');
    const count = db().assets.length;
    const site = asset('BTT-102').siteId;
    run('U-MM', { actionType: 'commit_import', target: { kind: 'importBatch', id: b.id } }).commit();
    expect(db().assets.length).toBe(count);
    expect(asset('BTT-102').siteId).toBe(site);
    expect(asset('GPU-018').meterHours).toBe(by('imp-5001').payload.meterValue);
    expect(db().dataReviews.some((r) => r.kind === 'Unmapped external ID' && r.ref === 'FGW-C-8810')).toBe(true);
    expect(db().dataReviews.some((r) => r.kind === 'Location conflict' && r.assetId === 'BTT-102')).toBe(true);
    expect(availabilityCounts(db(), ALL).operational).toBe(32);
  });
  it('AC20: replaying the same import creates no duplicate readings, assets or reviews', () => {
    const b1 = previewFleetImport(u('U-MM'));
    run('U-MM', { actionType: 'commit_import', target: { kind: 'importBatch', id: b1.id } }).commit();
    const snap = { obs: db().meterObs.length, dq: db().dataReviews.length, assets: db().assets.length, n: db().notifications.length };
    const b2 = previewFleetImport(u('U-MM'));
    expect(b2.rows.filter((r) => r.outcome === 'Update' || r.outcome === 'Conflict')).toHaveLength(0);
    run('U-MM', { actionType: 'commit_import', target: { kind: 'importBatch', id: b2.id } }).commit();
    expect({ obs: db().meterObs.length, dq: db().dataReviews.length, assets: db().assets.length, n: db().notifications.length }).toEqual(snap);
  });
  it('AC22: negative, wrong-unit and rollback readings are rejected or held; accepted history unchanged', () => {
    const a = asset('GPU-023');
    const accepted = db().meterObs.filter((o) => o.assetId === a.id && o.quality === 'Accepted').length;
    const base = { assetId: a.id, meterId: 'MTR-ENG', measuredAt: new Date(Date.parse(a.meterReadAt!) + 5 * 60_000).toISOString() };
    expect(submitMeterObservation(u('U-SUP-A'), { ...base, value: -5, unit: 'h' }).outcome).toBe('Rejected');
    expect(submitMeterObservation(u('U-SUP-A'), { ...base, value: a.meterHours! + 1, unit: 'km' }).outcome).toBe('Rejected');
    const rb = submitMeterObservation(u('U-SUP-A'), { ...base, value: a.meterHours! - 50, unit: 'h' });
    expect(rb.outcome).toBe('Held for review');
    expect(rb.reasons.join(' ')).toMatch(/Rollback/);
    expect(submitMeterObservation(u('U-SUP-A'), { ...base, value: a.meterHours! + 1, unit: 'h', measuredAt: new Date(Date.now() + 9e9).toISOString() }).outcome).toBe('Rejected');
    expect(db().meterObs.filter((o) => o.assetId === a.id && o.quality === 'Accepted').length).toBe(accepted);
    expect(asset('GPU-023').meterHours).toBe(a.meterHours);
  });
  it('AC23: a valid observation is recorded with source, time and audit; manual never overwrites telemetry', () => {
    const a = asset('PBT-406'); // unmapped: manual readings are authoritative
    const r = submitMeterObservation(u('U-SUP-A'), { assetId: a.id, meterId: 'MTR-ENG', value: a.meterHours! + 5, unit: 'h', measuredAt: new Date(Date.parse(a.meterReadAt!) + 20 * 3600_000).toISOString() });
    expect(r.outcome).toBe('Accepted');
    expect(asset('PBT-406').meterHours).toBe(a.meterHours! + 5);
    expect(db().audit.some((x) => x.entityId === r.id)).toBe(true);
    const g = asset('GPU-023');
    const x = submitMeterObservation(u('U-SUP-A'), { assetId: g.id, meterId: 'MTR-ENG', value: g.meterHours! + 0.1, unit: 'h', measuredAt: new Date(Date.parse(g.meterReadAt!) + 600_000).toISOString() });
    expect(x.outcome).toBe('Accepted (cross-check)');
    expect(asset('GPU-023').meterHours).toBe(g.meterHours);
    // duplicate submission is idempotent
    const again = submitMeterObservation(u('U-SUP-A'), { assetId: g.id, meterId: 'MTR-ENG', value: g.meterHours! + 0.1, unit: 'h', measuredAt: new Date(Date.parse(g.meterReadAt!) + 600_000).toISOString() });
    expect(again.outcome).toBe('Duplicate');
  });
  it('AC24: stale sources raise a marker and M01 exception without changing readiness', () => {
    expect(telemetryStatus(db(), asset('PST-303'))).toBe('Stale');
    const ex = detectExceptions(db(), ALL);
    expect(ex.filter((e) => e.category === 'Stale fleet data').map((e) => e.assetId).sort()).toEqual(['ACU-505', 'BLT-207', 'PST-303']);
    expect(availabilityCounts(db(), ALL).operational).toBe(32);
    expect(telemetryStatus(db(), asset('PBT-406'))).toBe('Unmapped');
    expect(dataGaps(db(), asset('PBT-406')).join(' ')).toMatch(/No confirmed fleet mapping/);
  });
});

describe('transfers, archive and authority', () => {
  it('AC25: transfer of an asset with an active hold or open job is blocked', () => {
    const p1 = createPreview(u('U-MM'), { actionType: 'propose_transfer', target: { kind: 'asset', id: 'GPU-024' }, params: { toSiteId: 'S-B', toZone: 'GSE park B', reason: 'Rebalance fleet' } });
    expect(p1.checks.find((c) => c.label === 'No maintenance or release hold')!.ok).toBe(false);
    const p2 = createPreview(u('U-MM'), { actionType: 'propose_transfer', target: { kind: 'asset', id: 'GPU-025' }, params: { toSiteId: 'S-A', toZone: 'GSE park A', reason: 'Rebalance fleet' } });
    expect(p2.checks.find((c) => c.label === 'No active rental or reservation')!.ok).toBe(false);
    expectErr(() => commitPreview(u('U-MM'), p2.id), 'validation');
    expect(asset('GPU-025').siteId).toBe('S-B');
  });
  it('AC26: an approved transfer writes effective-dated history and site counts reconcile', () => {
    const from = asset('PBT-406').siteId;
    const tr = run('U-SUP-A', { actionType: 'propose_transfer', target: { kind: 'asset', id: 'PBT-406' }, params: { toSiteId: 'S-C', toZone: 'GSE park C', reason: 'Cover cargo peak at Site C' } }).commit();
    expect(asset('PBT-406').siteId).toBe(from); // no implicit change
    const self = createPreview(u('U-SUP-A'), { actionType: 'approve_transfer', target: { kind: 'transfer', id: tr.resultRef } });
    expect(self.checks.find((c) => c.label === 'Your role is authorized')!.ok).toBe(false);
    run('U-OPS', { actionType: 'approve_transfer', target: { kind: 'transfer', id: tr.resultRef } }).commit();
    expect(asset('PBT-406').siteId).toBe('S-C');
    const sites = Object.fromEntries(siteSummary(db(), ALL).map((s) => [s.siteId, s.total]));
    expect(sites).toEqual({ 'S-A': 17, 'S-B': 14, 'S-C': 9 });
    const hist = db().assignments.filter((s) => s.assetId === 'PBT-406');
    expect(hist).toHaveLength(2);
    expect(hist[0].siteId).toBe('S-A');
    expect(hist[0].effectiveTo).toBeTruthy();
    expect(db().workOrders.find((w) => w.id === 'WO-029')!.siteId).toBe('S-A'); // history not rewritten
  });
  it('AC27: AI and dashboard release attempts are rejected', () => {
    const ans = askCopilot(u('U-MM'), 'Release GPU-024 back to service', ALL);
    expect(ans.status).toBe('denied');
    expectErr(() => attemptRelease(u('U-MM'), 'GPU-024'), 'unauthorized');
    expect(asset('GPU-024').availability).toBe('Breakdown');
  });
  it('AC28: unauthorized archive or edit is rejected at the service layer', () => {
    expectErr(() => run('U-SUP-A', { actionType: 'archive_asset', target: { kind: 'asset', id: 'GPU-018' }, params: { reason: 'Old unit' } }).commit(), 'unauthorized');
    expectErr(() => run('U-STK', { actionType: 'update_asset_metadata', target: { kind: 'asset', id: 'GPU-018' }, params: { changes: { zone: 'Workshop A1' } } }).commit(), 'unauthorized');
    expectErr(() => run('U-SUP-A', { actionType: 'update_asset_metadata', target: { kind: 'asset', id: 'GPU-021' }, params: { changes: { zone: 'Workshop B1' } } }).commit(), 'unauthorized');
    expectErr(() => run('U-SUP-A', { actionType: 'update_asset_metadata', target: { kind: 'asset', id: 'GPU-018' }, params: { changes: { serial: 'X-1' }, reason: 'Nameplate check' } }).commit(), 'unauthorized');
    expect(asset('GPU-018').lifecycle).toBe('Active');
    expect(asset('GPU-021').zone).toBe('Workshop B1');
  });
  it('AC29: approved archive keeps history and leaves active metrics only on commit', () => {
    const p = run('U-MM', { actionType: 'archive_asset', target: { kind: 'asset', id: 'GPU-023' }, params: { reason: 'End of service life (demo)' } });
    expect(p.pv.checks.every((c) => c.ok)).toBe(true);
    expect(availabilityCounts(db(), ALL).total).toBe(40);
    p.commit();
    expect(availabilityCounts(db(), ALL).total).toBe(39);
    expect(asset('GPU-023').lifecycle).toBe('Retired');
    expect(db().workOrders.some((w) => w.assetId === 'GPU-023')).toBe(true);
  });
  it('AC31: committed changes persist with audit and M01 KPIs update', () => {
    const r = run('U-MM', { actionType: 'create_service_request_draft', target: { kind: 'asset', id: 'GPU-024' }, params: {} }).commit();
    expect(r.resultRef).toBe('WO-033');
    expect(db().faults.find((f) => f.id === 'F-101')!.workOrderId).toBe('WO-033');
    const ex = detectExceptions(db(), ALL).find((e) => e.key === 'breakdown:F-101')!;
    expect(ex.status).toBe('Action proposed');
    const dup = createPreview(u('U-MM'), { actionType: 'create_service_request_draft', target: { kind: 'asset', id: 'GPU-024' } });
    expect(dup.checks.find((c) => c.label.startsWith('No open corrective'))!.detail).toMatch(/WO-033/);
    const raw = JSON.stringify(db());
    store._replace(JSON.parse(raw));
    expect(db().workOrders.find((w) => w.id === 'WO-033')).toBeTruthy();
  });
  it('AC32: reset restores the M01 snapshot and M02 fixtures', () => {
    run('U-MM', { actionType: 'archive_asset', target: { kind: 'asset', id: 'GPU-023' }, params: { reason: 'End of service life' } }).commit();
    store._replace(buildSeed(Date.now()));
    expect(availabilityCounts(db(), ALL).total).toBe(40);
    expect(db().mappings.find((m) => m.externalId === 'FGW-A-7781')!.status).toBe('Unmapped');
    expect(db().knowledge.filter((k) => k.id === 'KB-BLT-401').map((k) => `${k.revision}:${k.status}`).sort()).toEqual(['1:Obsolete', '2:Approved (demo)']);
  });
  it('AC33: modes are labelled and records are synthetic', () => {
    expect(db().knowledge.every((k) => k.synthetic)).toBe(true);
    expect(assetIntelligence(db(), asset('GPU-024')).mode).toMatch(/Simulated/);
    expect(db().integrations.find((i) => i.id === 'INT-FLEET')!.mode).toBe('Simulated');
  });
});

describe('documents and observations', () => {
  it('flow D: new revision is reviewed, indexed only when approved, and the old one stays historical', () => {
    const f = uploadFixture();
    const doc = submitDocumentForReview(u('U-SUP-A'), { ...f, chunks: f.chunks });
    expect(doc.status).toBe('Pending review');
    let r = retrieve(db(), 'conveyor tracking', { role: 'maint_manager', modelId: 'MDL-BLT-8', equipmentType: 'BLT' });
    expect(r.hits[0].doc.revision).toBe('2');
    expectErr(() => submitDocumentForReview(u('U-SUP-A'), { ...f, chunks: f.chunks }), 'duplicate_action');
    expectErr(() => run('U-SUP-A', { actionType: 'review_document', target: { kind: 'knowledge', id: 'KB-BLT-401@3' }, params: { decision: 'Approve' } }).commit(), 'unauthorized');
    run('U-QA', { actionType: 'review_document', target: { kind: 'knowledge', id: 'KB-BLT-401@3' }, params: { decision: 'Approve', note: 'Applicability checked' } }).commit();
    r = retrieve(db(), 'conveyor tracking', { role: 'maint_manager', modelId: 'MDL-BLT-8', equipmentType: 'BLT' });
    expect(r.hits[0].doc.revision).toBe('3');
    expect(r.excludedObsolete.some((h) => h.doc.revision === '2')).toBe(true);
  });
  it('technician observation stays a draft and changes no status', () => {
    const av = asset('BTT-106').availability;
    recordObservation(u('U-TEC'), 'BTT-106', 'Breakdown report draft', 'Drive hesitates when loaded', ['photo-draft-1.jpg']);
    expect(asset('BTT-106').availability).toBe(av);
    expect(db().observations[0].status).toBe('Draft (awaiting review)');
    expectErr(() => recordObservation(u('U-TEC'), 'GPU-021', 'Observation', 'Noise at idle'), 'unauthorized');
  });
  it('held meter reading can be accepted as a replacement baseline with offset preserved', () => {
    const held = db().meterObs.find((o) => o.assetId === 'GPU-021' && o.quality === 'Held for review')!;
    run('U-MM', { actionType: 'review_meter', target: { kind: 'meterObs', id: held.id }, params: { decision: 'Accept as meter replacement', reason: 'Hour meter replaced during WO-009' } }).commit();
    const o = db().meterObs.find((x) => x.id === held.id)!;
    expect(o.quality).toBe('Corrected');
    expect(o.offset).toBeGreaterThan(0);
    expect(db().dataReviews.find((r) => r.ref === held.id)!.status).toBe('Resolved');
  });
  it('mapping confirmation is explicit; the unconfirmed candidate is never auto-linked', () => {
    const m = db().mappings.find((x) => x.externalId === 'FGW-A-7781')!;
    expect(m.assetId).toBeNull();
    expect(asset('PBT-406').telemetrySourceId).toBeUndefined();
    run('U-ADM', { actionType: 'confirm_mapping', target: { kind: 'mapping', id: m.id }, params: { assetId: 'PBT-406' } }).commit();
    expect(asset('PBT-406').telemetrySourceId).toBe('FGW-A-7781');
  });
});
