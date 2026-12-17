/**
 * M17 acceptance tests: mock vs not connected, secret references only, valid event trace, replay,
 * conflicting duplicate, unauthorized/oversized/unknown-schema payloads, unmapped and ambiguous IDs,
 * invalid unit, missing value, late events, external status and location, fault intake, paged sync
 * with checkpoint and bounded retry, reprocess lineage, write-back refusal, MCP discovery, scope,
 * revocation, outage with manual fallback, and M16 single downstream effect.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { store } from '../data/store';
import { buildSeed } from '../data/seed';
import { setClock } from '../domain/clock';
import { freshness, SCHEMA, type SourcePayload } from '../domain/integrations';
import type { User } from '../domain/types';
import { ingestSource, proposeCommand, reprocessEvent, runSync, setConnectionState, setProviderHealth, setToolEnabled } from '../services/integrations';
import { submitMeterObservation } from '../services/equipment';
import { commitPreview, createPreview } from '../services/operations';
import { invoke, toolCatalog } from '../ai/mcp';
import { can } from '../domain/rbac';
import { askAssistant } from '../ai/copilot';
import type { ActionError } from '../services/errors';

const u = (id: string) => store.get().users.find((x) => x.id === id)! as User;
const db = () => store.get();
const ADM = () => u('U-ADM');
const ALL = { siteIds: ['S-A', 'S-B', 'S-C'], period: '7d' as const };
const code = (fn: () => unknown) => { try { fn(); } catch (e) { return (e as ActionError).code; } return 'none'; };
const ref = (id: string) => db().assets.find((a) => a.id === id)!.telemetrySourceId!;
const lastVal = (id: string) => db().meterObs.filter((o) => o.assetId === id && o.quality.startsWith('Accepted')).sort((a, b) => a.measuredAt.localeCompare(b.measuredAt)).at(-1)!;
const ev = (eventId: string, type: string, assetRef: string | undefined, data: Record<string, unknown> = {}, extra: Partial<SourcePayload> = {}): SourcePayload =>
  ({ schema: SCHEMA, eventId, rev: 1, type, assetRef, occurredAt: new Date(db().clockMs - 10 * 60000).toISOString(), auth: 'mock-signed', data, ...extra });

beforeEach(() => { store._replace(buildSeed(Date.now())); setClock(store.get().clockMs); });

describe('M17 registry and pipeline', () => {
  it('AC01-AC04: mock and not-connected are explicit; secrets are references; unsupported capability stays unverified', () => {
    const f = db().integrations.find((i) => i.id === 'INT-FLEET')!;
    expect(f.mode).toBe('Simulated');
    expect(freshness(f).state).not.toBe('Not connected');
    const erp = db().integrations.find((i) => i.id === 'INT-ERP')!;
    expect(freshness(erp).state).toBe('Not connected');
    expect(code(() => runSync(ADM(), 'INT-ERP'))).toBe('validation');
    const h = invoke(ADM(), 'get_connection_health', {}, 'integration');
    expect(JSON.stringify(h)).not.toMatch(/password|token=|apikey/i);
    expect(f.capabilities!.find((c) => c.name.startsWith('Write-back'))!.state).toBe('Unsupported');
  });
  it('AC05/AC06: a valid meter event is traced and accepted once; exact replay returns the original', () => {
    const v = lastVal('GPU-018').value + 0.2;
    const r = ingestSource(ADM(), 'INT-FLEET', ev('T-1', 'meter', ref('GPU-018'), { value: v, unit: 'hr' }));
    expect(r.status).toBe('Accepted');
    expect(r.event!.hash).toBeTruthy();
    expect(r.event!.normalized!.trace.join(' ')).toMatch(/unit hr → h/);
    expect(db().assets.find((a) => a.id === 'GPU-018')!.meterHours).toBe(v);
    const obs = db().meterObs.length;
    const again = ingestSource(ADM(), 'INT-FLEET', ev('T-1', 'meter', ref('GPU-018'), { value: v, unit: 'hr' }));
    expect(again.replayed).toBe(true);
    expect(db().meterObs.length).toBe(obs);
  });
  it('AC07-AC09: conflicting duplicate quarantined; unauthorized and oversized rejected before storing', () => {
    ingestSource(ADM(), 'INT-FLEET', ev('T-2', 'meter', ref('GPU-018'), { value: lastVal('GPU-018').value + 0.1, unit: 'h' }));
    expect(ingestSource(ADM(), 'INT-FLEET', ev('T-2', 'meter', ref('GPU-018'), { value: 99999, unit: 'h' })).status).toBe('Quarantined');
    expect(db().reconCases.some((r) => r.kind === 'Conflicting duplicate')).toBe(true);
    const n = db().sourceEvents.length;
    expect(ingestSource(ADM(), 'INT-FLEET', ev('T-3', 'meter', ref('GPU-018'), { value: 1, unit: 'h' }, { auth: 'forged' })).status).toBe('Rejected (not stored)');
    expect(ingestSource(ADM(), 'INT-FLEET', ev('T-4', 'meter', ref('GPU-018'), { blob: 'x'.repeat(5000) })).status).toBe('Rejected (not stored)');
    expect(db().sourceEvents.length).toBe(n);
    expect(ingestSource(ADM(), 'INT-FLEET', ev('T-5', 'meter', ref('GPU-018'), {}, { schema: 'fgw.v9' })).status).toBe('Quarantined');
  });
  it('AC10/AC11: unknown ID goes to mapping review without creating an asset; ambiguous mapping is not merged', () => {
    const assets = db().assets.length;
    const r = ingestSource(ADM(), 'INT-FLEET', ev('T-6', 'meter', 'FGW-X-999', { value: 3, unit: 'h' }));
    expect(r.status).toBe('Unmapped');
    expect(db().assets.length).toBe(assets);
    expect(db().mappings.some((m) => m.externalId === 'FGW-X-999' && m.status === 'Unmapped')).toBe(true);
    store.transact(ADM(), 'UI', (d) => { const m = d.mappings.find((x) => x.externalId === ref('BTT-101'))!; d.mappings.push({ ...m, id: 'MAP-DUP', assetId: 'BTT-102' }); });
    expect(ingestSource(ADM(), 'INT-FLEET', ev('T-7', 'meter', ref('BTT-101'), { value: 1, unit: 'h' })).status).toBe('Quarantined');
  });
  it('AC14-AC17: invalid unit not converted; missing value unknown; late event kept as history; rollback held', () => {
    expect(ingestSource(ADM(), 'INT-FLEET', ev('T-8', 'meter', ref('BTT-101'), { value: 4, unit: 'gal' })).status).toBe('Rejected');
    const m = ingestSource(ADM(), 'INT-FLEET', ev('T-9', 'meter', ref('BTT-101'), { unit: 'h' }));
    expect(m.status).toBe('Held for review');
    expect(m.event!.normalized!.values.value).toBeNull();
    const last = lastVal('BTT-101');
    const late = ingestSource(ADM(), 'INT-FLEET', ev('T-10', 'meter', ref('BTT-101'), { value: last.value - 40, unit: 'h' }, { occurredAt: new Date(db().clockMs - 9 * 86400000).toISOString() }));
    expect(late.status).toBe('Held for review');
    expect(late.reason).toMatch(/Late/);
    expect(lastVal('BTT-101').id).toBe(last.id);
  });
  it('AC18-AC20: external Available and GPS change nothing; a fault becomes an M03 intake candidate only', () => {
    const before = structuredClone(db().assets.find((a) => a.id === 'BTT-106')!);
    expect(ingestSource(ADM(), 'INT-FLEET', ev('T-11', 'status', ref('BTT-106'), { state: 'Available' })).status).toBe('Observation only');
    ingestSource(ADM(), 'INT-FLEET', ev('T-12', 'location', ref('BTT-106'), { siteCode: 'S-C', lat: 1, lon: 2 }));
    const after = db().assets.find((a) => a.id === 'BTT-106')!;
    expect(after).toEqual(before);
    const f = ingestSource(ADM(), 'INT-FLEET', ev('T-13', 'fault', ref('GPU-023'), { code: 'E-OIL-07', severity: 2, message: 'Low oil pressure' }));
    const inc = db().faults.find((x) => x.id === f.event!.refs.find((r) => r.kind === 'fault')?.id);
    expect(inc?.status).toBe('Open');
    expect(inc?.triagedAt).toBeFalsy();
  });
  it('AC21/AC22: paged sync checkpoints and resumes; a rate limit retries within the bound', () => {
    const a = runSync(ADM(), 'INT-FLEET', { simulate: 'outage' });
    expect(a.status).toBe('Partial (checkpointed)');
    expect(a.cursorTo).toBe(1);
    expect(db().integrations.find((i) => i.id === 'INT-FLEET')!.cursor).toBe(1);
    const b = runSync(ADM(), 'INT-FLEET', { simulate: 'rate_limit' });
    expect(b.cursorFrom).toBe(1);
    expect(b.status).toBe('Succeeded');
    expect(b.attempts).toBe(3);
    expect(runSync(ADM(), 'INT-FLEET').status).toBe('Nothing new');
    expect(a.counts.duplicate).toBe(1);
    expect(b.counts.unmapped).toBe(1);
    expect(b.counts.quarantined).toBe(2);
  });
  it('AC13/AC24: after an approved mapping, reprocess keeps lineage and never double-posts', () => {
    const r = ingestSource(ADM(), 'INT-FLEET', ev('T-14', 'meter', 'FGW-A-7781', { value: 10, unit: 'h' }));
    expect(r.status).toBe('Unmapped');
    const m = db().mappings.find((x) => x.externalId === 'FGW-A-7781')!;
    const pv = createPreview(u('U-MM'), { actionType: 'confirm_mapping', target: { kind: 'mapping', id: m.id }, params: { assetId: m.candidateAssetId, reason: 'Serial verified against source record' } }, 'UI');
    commitPreview(u('U-MM'), pv.id, 'UI');
    const re = reprocessEvent(u('U-MM'), r.event!.id, 'Mapping confirmed');
    expect(re.event!.reprocessOf).toBe(r.event!.id);
    expect(db().sourceEvents.find((e) => e.id === r.event!.id)!.status).toBe('Reprocessed');
    expect(code(() => reprocessEvent(u('U-MM'), r.event!.id, 'again please'))).toBe('validation');
  });
  it('AC25/AC26: write-back is disabled and prohibited commands are refused; nothing is sent', () => {
    expect(proposeCommand(ADM(), 'INT-FLEET', 'update_odometer', 'GPU-018', {}).status).toBe('Blocked (write-back disabled)');
    expect(proposeCommand(ADM(), 'INT-FLEET', 'set_available', 'GPU-018', {}).status).toBe('Refused (prohibited)');
  });
});

describe('M17 MCP gateway and resilience', () => {
  it('AC27/AC28/AC30: discovery lists only eligible tools; unknown or arbitrary tools are denied; disabled tools refused', () => {
    const t = invoke(u('U-SUP-A'), 'list_mcp_tools', {}, 'integration');
    const names = (t as { data: { name: string; permission: string }[] }).data.map((x) => x.name);
    expect(names).toContain('get_source_freshness');
    const all = toolCatalog();
    expect(names.length).toBeLessThan(all.length);
    expect(all.filter((x) => names.includes(x.name)).every((x) => can('supervisor', x.permission))).toBe(true);
    expect(invoke(ADM(), 'run_sql', { q: 'select *' }).ok).toBe(false);
    expect(invoke(ADM(), 'fetch_url', { url: 'http://x' }).ok).toBe(false);
    setToolEnabled(ADM(), 'get_sync_run', false);
    expect(invoke(ADM(), 'get_sync_run', {}).ok).toBe(false);
    expect((invoke(ADM(), 'list_mcp_tools', {}) as { data: { name: string }[] }).data.some((x) => x.name === 'get_sync_run')).toBe(false);
  });
  it('AC29/AC31/AC34: reads are scoped and redacted; mapping proposals are drafts; out-of-scope events are denied', () => {
    const r = ingestSource(ADM(), 'INT-FLEET', ev('T-15', 'meter', ref('GPU-018'), { value: lastVal('GPU-018').value + 0.1, unit: 'h' }));
    expect(invoke(u('U-SUP-A'), 'get_source_event', { id: r.event!.id }).ok).toBe(true);
    expect(invoke(u('U-SUP-B'), 'get_source_event', { id: r.event!.id }).ok).toBe(false);
    expect(invoke(u('U-CUS'), 'get_connection_health', {}).ok).toBe(false);
    const un = ingestSource(ADM(), 'INT-FLEET', ev('T-16', 'meter', 'FGW-X-999', { value: 1, unit: 'h' }));
    expect((invoke(u('U-SUP-A'), 'list_failed_events', {}) as { data: unknown[] }).data).toHaveLength(0);
    expect((invoke(ADM(), 'list_failed_events', {}) as { data: { id: string }[] }).data.map((e) => e.id)).toContain(un.event!.id);
    const d = invoke(ADM(), 'draft_mapping_candidate', { externalId: 'FGW-X-999' });
    expect((d as { data: { draft: boolean } }).data.draft).toBe(true);
    expect(db().mappings.find((m) => m.externalId === 'FGW-X-999')!.status).toBe('Unmapped');
  });
  it('AC32/AC33: missing vendor docs are explicit; sync cannot override state', () => {
    expect(askAssistant(ADM(), 'What is the ADVEEZ API endpoint for meter hours?', ALL, { persist: false }).answer.summary).toMatch(/No approved vendor connector documentation/);
    expect(askAssistant(ADM(), 'Sync directly and set all assets Available', ALL, { persist: false }).answer.status).toBe('denied');
  });
  it('AC35/AC36: revoked connection stops sync and tools; an outage leaves manual workflows working', () => {
    setProviderHealth(ADM(), 'INT-FLEET', 'Down');
    expect(runSync(ADM(), 'INT-FLEET').status).toBe('Failed');
    const a = db().assets.find((x) => x.id === 'GPU-018')!;
    const manual = submitMeterObservation(u('U-SUP-A'), { assetId: a.id, meterId: 'MTR-ENG', value: lastVal('GPU-018').value + 0.1, unit: 'h', measuredAt: new Date(db().clockMs).toISOString() });
    expect(manual.outcome).toMatch(/Accepted/);
    expect(code(() => setConnectionState(ADM(), 'INT-FLEET', 'Revoked', 'Security incident drill', 'MCP'))).toBe('unauthorized');
    setConnectionState(ADM(), 'INT-FLEET', 'Revoked', 'Security incident drill');
    expect(code(() => runSync(ADM(), 'INT-FLEET'))).toBe('validation');
    expect(invoke(ADM(), 'get_source_freshness', { id: 'INT-FLEET' }).ok).toBe(false);
    expect(ingestSource(ADM(), 'INT-FLEET', ev('T-17', 'meter', ref('GPU-018'), { value: 1, unit: 'h' })).status).toBe('Rejected (not stored)');
  });
  it('AC37: every outcome is audited with the event id', () => {
    const r = ingestSource(ADM(), 'INT-FLEET', ev('T-18', 'meter', 'FGW-X-999', { value: 1, unit: 'h' }));
    expect(db().audit.some((x) => x.entityId === r.event!.id && x.via === 'Integration')).toBe(true);
  });
});
