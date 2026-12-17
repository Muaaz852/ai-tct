/**
 * M17 source pipeline: authenticate → size/schema → dedupe (namespace + id + revision; same id with a
 * different hash is quarantined) → approved identity mapping → typed normalization → owning domain
 * service (M02 meter validation, M03 fault intake) → outcome, lineage and freshness. Paged mock sync
 * checkpoints after each durable page. Nothing here changes availability, custody, PM or release.
 */
import { nowISO, nowMs } from '../domain/clock';
import { EVENT_TYPES, FIELD_MAPPING_VERSION, SCHEMA, isLate, normalize, payloadHash, resolveIdentity, sizeOf, type SourcePayload } from '../domain/integrations';
import { can, ROLES } from '../domain/rbac';
import type { AuditEntry, ConnectorCommand, DB, IntegrationConnection, ReconCase, SourceEvent, SyncRun, User } from '../domain/types';
import { nextId, store } from '../data/store';
import { submitMeterObservation } from './equipment';
import { ActionError } from './errors';
import { processFleetPayload } from './incidents';

const SVC = { id: 'SVC-INT', role: 'maint_manager', name: 'Integration service (scoped)', siteScope: 'all' } as User;
const PROHIBITED_COMMANDS = /release|available|operate|start|stop|unlock|override|purchase|pay|grant|permission|delete/i;

const need = (user: User, perm: 'int.view' | 'int.admin' | 'int.steward') => { if (!can(user.role, perm)) throw new ActionError('unauthorized', `${ROLES[user.role].label} cannot do this (${perm}).`); };
const conn = (db: DB, id: string) => { const c = db.integrations.find((x) => x.id === id); if (!c) throw new ActionError('not_found', `Connection ${id} not found.`); return c; };

export type IngestResult = { event?: SourceEvent; status: SourceEvent['status'] | 'Rejected (not stored)'; reason: string; replayed?: boolean };

/** Process one source payload through the full pipeline. Rejections before authentication or schema are audited but not stored. */
export function ingestSource(actor: User, connectionId: string, p: SourcePayload, ctx: { syncRunId?: string; reprocessOf?: string } = {}): IngestResult {
  const db = store.get();
  const c = conn(db, connectionId);
  const reject = (reason: string): IngestResult => {
    store.meta(actor, 'Integration', (_d, audit) => audit({ action: 'Source payload rejected', entity: 'integration', entityId: c.id, detail: `${String(p?.eventId ?? '—')}: ${reason}`, outcome: 'rejected' }));
    return { status: 'Rejected (not stored)', reason };
  };
  if (c.state !== 'Active' || c.mode !== 'Simulated') return reject(`${c.name} is ${c.state === 'Revoked' ? 'revoked' : c.mode === 'Not connected' ? 'not connected' : (c.state ?? 'inactive').toLowerCase()}; nothing was processed.`);
  if (p?.auth !== 'mock-signed') return reject('Source authenticity check failed (mock signature missing or wrong). Rejected before any processing.');
  if (sizeOf(p) > (c.syncPolicy?.maxPayloadBytes ?? 2048)) return reject(`Payload exceeds ${c.syncPolicy?.maxPayloadBytes ?? 2048} bytes.`);
  if (!p.eventId || !p.type) return reject('Required fields eventId and type are missing.');
  const rev = p.rev ?? 1;
  const hash = payloadHash(p);
  const prior = db.sourceEvents.find((e) => e.connectionId === c.id && e.externalId === p.eventId && e.revision === rev && e.status !== 'Reprocessed' && !ctx.reprocessOf);
  if (prior && prior.hash === hash) {
    store.meta(actor, 'Integration', (_d, audit) => audit({ action: 'Source event replay ignored', entity: 'sourceEvent', entityId: prior.id, detail: `${p.eventId} rev ${rev} already ${prior.status.toLowerCase()}`, outcome: 'success' }));
    return { event: prior, status: 'Duplicate', reason: `Exact replay of ${prior.id} (${prior.status}). No new effect.`, replayed: true };
  }
  const id = resolveIdentity(db, c.sourceId ?? '', p.assetRef);
  const a = id.asset;
  const norm = a ? normalize(db, a, p) : undefined;
  let status: SourceEvent['status'] = 'Accepted';
  let reason = '';
  let recon: ReconCase['kind'] | undefined;
  if (prior) { status = 'Quarantined'; recon = 'Conflicting duplicate'; reason = `Same event id ${p.eventId} rev ${rev} as ${prior.id} with a different payload. Quarantined; neither version applied twice.`; }
  else if (p.schema !== (c.schemaVersion ?? SCHEMA)) { status = 'Quarantined'; recon = 'Unknown schema'; reason = `Schema ${p.schema} is not the approved ${c.schemaVersion ?? SCHEMA}. Not interpreted.`; }
  else if (!(EVENT_TYPES as readonly string[]).includes(p.type)) { status = 'Quarantined'; recon = 'Unknown schema'; reason = `Event type ${p.type} is not in the approved list.`; }
  else if (!p.occurredAt || isNaN(Date.parse(p.occurredAt)) || !/[zZ]|[+-]\d\d:\d\d$/.test(p.occurredAt)) { status = 'Rejected'; recon = 'Invalid value'; reason = 'Event time missing or without an explicit offset.'; }
  else if (id.ambiguous) { status = 'Quarantined'; recon = 'Ambiguous mapping'; reason = `${p.assetRef} matches more than one confirmed mapping. Human review required; nothing merged.`; }
  else if (p.type !== 'heartbeat' && !a) { status = 'Unmapped'; recon = 'Unmapped ID'; reason = `No approved mapping for ${p.assetRef ?? '(no asset ref)'}. Held for mapping review; no asset was created.`; }
  else if (norm && !norm.ok) { status = 'Rejected'; recon = 'Invalid value'; reason = norm.reason; }
  const values = norm?.ok ? norm.values : undefined;
  const refs: SourceEvent['refs'] = a ? [{ kind: 'asset', id: a.id }] : [];
  // Owning services decide the domain effect (outside the record transaction so each keeps its own audit).
  if (status === 'Accepted' && a && values) {
    if (p.type === 'meter') {
      if (values.value === null) { status = 'Held for review'; reason = 'Meter value missing: recorded as unknown, not zero. No reading accepted.'; }
      else {
        const late = isLate(db, a, String(values.meterId), p.occurredAt!);
        const r = submitMeterObservation(SVC, { assetId: a.id, meterId: String(values.meterId), value: Number(values.value), unit: String(values.unit), measuredAt: p.occurredAt!, source: 'Fleet telemetry', sourceRef: `${c.sourceId}:${p.eventId}#${rev}` }, 'Integration');
        refs.push({ kind: 'meterObs' as never, id: r.id });
        status = r.outcome === 'Accepted' || r.outcome === 'Accepted (cross-check)' ? 'Accepted' : r.outcome === 'Duplicate' ? 'Duplicate' : r.outcome === 'Rejected' ? 'Rejected' : 'Held for review';
        reason = `${late ? 'Late / out-of-order event kept as history; current accepted reading unchanged. ' : ''}M02 meter validation: ${r.outcome}${r.reasons.length ? ` (${r.reasons.join(' ')})` : ''}.`;
      }
    } else if (p.type === 'fault') {
      const r = processFleetPayload(SVC, { source: c.sourceId!, externalId: p.eventId, externalAssetRef: p.assetRef!, code: String(values.code), severity: values.severity as 'info', message: String(values.message), observedAt: p.occurredAt! });
      if (r.event.incidentId) refs.push({ kind: 'fault', id: r.event.incidentId });
      refs.push({ kind: 'fleetEvent' as never, id: r.event.id });
      reason = `M03 intake candidate: ${r.outcome}. ${r.message} No diagnosis assumed.`;
    } else if (p.type === 'status') { status = 'Observation only'; reason = `Source reports "${values.sourceState ?? 'unknown'}". Stored as an observation; technical availability and release stay with M02/M08.`; }
    else if (p.type === 'location') { status = 'Observation only'; reason = `Location ${values.siteCode ?? 'unknown'} stored as observed. No custody, rental handover or access change.`; }
  }
  if (p.type === 'heartbeat' && status === 'Accepted') { status = 'Observation only'; reason = 'Heartbeat received: connection alive. Not an accepted data event.'; }
  if (status === 'Accepted' && !reason) reason = 'Accepted.';
  return store.transact(actor, 'Integration', (d, audit) => {
    const x = d.integrations.find((y) => y.id === c.id)!;
    const ev: SourceEvent = { id: nextId(d, 'SRC'), connectionId: c.id, source: c.sourceId ?? '', externalId: p.eventId, revision: rev, schema: p.schema, type: p.type, hash, rawRef: `vault://inbox/${c.id}/${p.eventId}.${rev}.json`,
      preview: { type: p.type, assetRef: p.assetRef, occurredAt: p.occurredAt, seq: p.seq, data: p.data }, externalAssetRef: p.assetRef, occurredAt: p.occurredAt, receivedAt: nowISO(), sequence: p.seq,
      siteId: a?.siteId, mappingVersion: id.mappingVersion, status, reason, normalized: a && norm ? { assetId: a.id, values: values ?? {}, trace: norm.trace } : undefined, refs, correlationId: `cor-${c.id}-${p.eventId}`,
      syncRunId: ctx.syncRunId, reprocessOf: ctx.reprocessOf };
    d.sourceEvents.push(ev);
    if (ctx.reprocessOf) { const o = d.sourceEvents.find((e) => e.id === ctx.reprocessOf); if (o) { o.status = 'Reprocessed'; o.reason += ` Reprocessed as ${ev.id} with mapping v${id.mappingVersion ?? '—'}.`; } }
    x.lastReceivedAt = nowISO();
    if (p.type === 'heartbeat') x.lastHeartbeatAt = nowISO();
    if (status === 'Accepted') { x.lastAcceptedAt = nowISO(); x.lastSyncAt = nowISO(); }
    if (recon && !(status === 'Unmapped' && d.reconCases.some((r) => r.status === 'Open' && r.kind === 'Unmapped ID' && d.sourceEvents.find((e) => e.id === r.sourceEventId)?.externalAssetRef === p.assetRef))) {
      d.reconCases.push({ id: nextId(d, 'RC'), connectionId: c.id, sourceEventId: ev.id, kind: recon, evidence: reason, ownerRole: recon === 'Unmapped ID' || recon === 'Ambiguous mapping' ? 'maint_manager' : 'admin', siteId: a?.siteId, status: 'Open', createdAt: nowISO() });
      if (recon === 'Unmapped ID' && p.assetRef && !d.mappings.some((m) => m.sourceId === c.sourceId && m.externalId === p.assetRef))
        d.mappings.push({ id: nextId(d, 'MAP'), sourceId: c.sourceId!, externalId: p.assetRef, assetId: null, status: 'Unmapped', fieldAuthority: { meter: 'source', location: 'workflow', ownership: 'local', identity: 'local', availability: 'workflow' }, effectiveFrom: nowISO(), mappingVersion: 0, note: `First seen in ${ev.id}` });
    }
    audit({ action: `Source event ${status.toLowerCase()}`, entity: 'sourceEvent', entityId: ev.id, detail: `${c.id} ${p.eventId} rev ${rev} (${p.type}): ${reason}`, outcome: ['Rejected', 'Quarantined'].includes(status) ? 'rejected' : 'success' });
    return { event: ev, status, reason };
  });
}

/** Mock fleet adapter: deterministic pages of fgw.v1 payloads relative to the demo clock. */
export function mockPages(db: DB): SourcePayload[][] {
  const ref = (id: string) => db.assets.find((a) => a.id === id)?.telemetrySourceId ?? `FGW-${id}`;
  const last = (id: string) => db.meterObs.filter((o) => o.assetId === id && o.quality.startsWith('Accepted')).sort((a, b) => a.measuredAt.localeCompare(b.measuredAt)).at(-1);
  const t = (minAgo: number) => new Date(nowMs() - minAgo * 60000).toISOString();
  const base = (eventId: string, type: string, assetRef: string | undefined, minAgo: number, data?: Record<string, unknown>, seq = 0): SourcePayload => ({ schema: SCHEMA, eventId, rev: 1, type, assetRef, occurredAt: t(minAgo), seq, auth: 'mock-signed', data });
  const g18 = last('GPU-018');
  const b101 = last('BTT-101');
  return [
    [base('FGW-EV-1001', 'meter', ref('GPU-018'), 20, { meter: 'engine', value: (g18?.value ?? 1000) + 0.3, unit: 'hr' }, 1001), base('FGW-EV-1001', 'meter', ref('GPU-018'), 20, { meter: 'engine', value: (g18?.value ?? 1000) + 0.3, unit: 'hr' }, 1001), base('FGW-HB-1002', 'heartbeat', undefined, 5, {}, 1002)],
    [base('FGW-EV-1003', 'meter', 'FGW-X-999', 18, { value: 812, unit: 'h' }, 1003), base('FGW-EV-1004', 'meter', ref('BTT-101'), 15, { value: 120, unit: 'gal' }, 1004), base('FGW-EV-1005', 'meter', ref('BTT-101'), 14, { unit: 'h' }, 1005)],
    [base('FGW-EV-1001', 'meter', ref('GPU-018'), 20, { meter: 'engine', value: (g18?.value ?? 1000) + 9, unit: 'hr' }, 1006), base('FGW-EV-1007', 'meter', ref('BTT-101'), 60 * 24 * 9, { value: (b101?.value ?? 500) - 40, unit: 'h' }, 1007),
      base('FGW-EV-1008', 'status', ref('BTT-106'), 10, { state: 'Available' }, 1008), base('FGW-EV-1009', 'location', ref('PBT-404'), 9, { siteCode: 'S-B', lat: 24.95, lon: 46.70 }, 1009),
      { ...base('FGW-EV-1010', 'meter', ref('GPU-019'), 8, { value: 5 }, 1010), schema: 'fgw.v9' }, base('FGW-EV-1011', 'fault', ref('GPU-023'), 6, { code: 'E-OIL-07', severity: 2, message: 'Low oil pressure warning' }, 1011)],
  ];
}

/** One sync run: resumes from the checkpoint, commits each page durably, retries transient failures with a bound. */
export function runSync(user: User, connectionId: string, opts: { simulate?: 'rate_limit' | 'outage' } = {}): SyncRun {
  need(user, 'int.admin');
  const db = store.get();
  const c = conn(db, connectionId);
  if (c.mode !== 'Simulated') throw new ActionError('validation', `${c.name} is not connected. There is no live source to sync; discovery is required.`);
  if (c.state !== 'Active') throw new ActionError('validation', `${c.name} is ${c.state?.toLowerCase()}; sync is disabled.`);
  const pages = mockPages(db);
  const from = c.cursor ?? 0;
  const counts: SyncRun['counts'] = { received: 0, accepted: 0, duplicate: 0, rejected: 0, unmapped: 0, quarantined: 0, held: 0, observation: 0, failed: 0 };
  const runId = store.meta(user, 'Integration', (d) => nextId(d, 'SYN'));
  const started = nowISO();
  let cursor = from; let attempts = 0; let status: SyncRun['status'] = from >= pages.length ? 'Nothing new' : 'Succeeded'; const notes: string[] = [];
  const max = c.syncPolicy?.maxRetries ?? 3;
  for (let i = from; i < pages.length; i++) {
    let ok = false;
    for (let attempt = 1; attempt <= max && !ok; attempt++) {
      attempts++;
      const down = c.health === 'Down' || (opts.simulate === 'outage' && i === from + 1) || (opts.simulate === 'rate_limit' && i === from && attempt === 1);
      if (down) { notes.push(`Page ${i + 1} attempt ${attempt}: ${opts.simulate === 'rate_limit' ? 'rate limited (429, mock)' : 'provider unavailable (mock)'}`); continue; }
      ok = true;
    }
    if (!ok) { status = 'Partial (checkpointed)'; counts.failed++; notes.push(`Stopped at page ${i + 1} after ${max} attempts; checkpoint kept at page ${cursor}. Nothing lost; next run resumes here.`); break; }
    for (const p of pages[i]) {
      counts.received++;
      const r = ingestSource(user, c.id, p, { syncRunId: runId });
      const k = r.status === 'Accepted' ? 'accepted' : r.status === 'Duplicate' ? 'duplicate' : r.status === 'Unmapped' ? 'unmapped' : r.status === 'Quarantined' ? 'quarantined' : r.status === 'Held for review' ? 'held' : r.status === 'Observation only' ? 'observation' : 'rejected';
      counts[k]++;
    }
    cursor = i + 1;
    store.meta(user, 'Integration', (d) => { d.integrations.find((y) => y.id === c.id)!.cursor = cursor; }); // checkpoint only after the page is durable
  }
  if (c.health === 'Down' && status === 'Partial (checkpointed)' && cursor === from) status = 'Failed';
  return store.transact(user, 'Integration', (d, audit) => {
    const run: SyncRun = { id: runId, connectionId: c.id, startedAt: started, finishedAt: nowISO(), cursorFrom: from, cursorTo: cursor, pagesDone: cursor - from, counts, status, attempts, note: notes.join(' ') || (status === 'Nothing new' ? 'No pages after the checkpoint.' : 'All pages processed.'), actorUserId: user.id };
    d.syncRuns.push(run);
    audit({ action: `Sync run ${status.toLowerCase()}`, entity: 'integration', entityId: c.id, detail: `${run.id}: pages ${from}→${cursor}, ${counts.received} received, ${counts.accepted} accepted, ${counts.duplicate} duplicate, ${counts.unmapped} unmapped, ${counts.quarantined} quarantined`, outcome: status === 'Failed' ? 'failed' : 'success' });
    return run;
  });
}

/** Reprocess one held event with current mappings, keeping its original lineage. Accepted events are never posted twice. */
export function reprocessEvent(user: User, id: string, reason: string) {
  need(user, 'int.steward');
  if (reason.trim().length < 5) throw new ActionError('validation', 'Give a reason for reprocessing.');
  const db = store.get();
  const e = db.sourceEvents.find((x) => x.id === id);
  if (!e) throw new ActionError('not_found', `Source event ${id} not found.`);
  if (!['Unmapped', 'Failed', 'Held for review'].includes(e.status)) throw new ActionError('validation', `${e.id} is ${e.status.toLowerCase()}; only unmapped, failed or held events can be reprocessed, so no effect is applied twice.`);
  const p: SourcePayload = { schema: e.schema, eventId: e.externalId, rev: e.revision, type: e.type, assetRef: e.externalAssetRef, occurredAt: e.occurredAt, seq: e.sequence, auth: 'mock-signed', data: e.preview.data as Record<string, unknown> };
  return ingestSource(user, e.connectionId, p, { reprocessOf: e.id });
}

/** Resolve or leave a reconciliation case. Mapping approval itself is the M02 confirm_mapping governed action. */
export function decideRecon(user: User, id: string, outcome: 'Resolved' | 'Left as conflict', decision: string) {
  need(user, 'int.steward');
  if (decision.trim().length < 5) throw new ActionError('validation', 'Record the decision and evidence.');
  return store.meta(user, 'UI', (d, audit) => {
    const r = d.reconCases.find((x) => x.id === id);
    if (!r) throw new ActionError('not_found', `Case ${id} not found.`);
    if (r.status !== 'Open') throw new ActionError('validation', `${id} is already ${r.status.toLowerCase()}.`);
    Object.assign(r, { status: outcome, decision, decidedBy: user.id, decidedAt: nowISO() });
    audit({ action: `Reconciliation ${outcome.toLowerCase()}`, entity: 'reconCase', entityId: id, detail: decision, outcome: 'success' });
    return r;
  });
}

/** Pause, resume or revoke a connection. Revocation stops sync and integration tool access immediately. */
export function setConnectionState(user: User, id: string, state: 'Active' | 'Paused' | 'Revoked', reason: string, via: AuditEntry['via'] = 'UI') {
  need(user, 'int.admin');
  if (via !== 'UI') throw new ActionError('unauthorized', 'Connection state changes need a signed-in administrator.');
  if (reason.trim().length < 5) throw new ActionError('validation', 'Give a reason.');
  return store.meta(user, via, (d, audit) => {
    const c = conn(d, id);
    if (c.mode !== 'Simulated') throw new ActionError('validation', `${c.name} is not connected; there is nothing to ${state === 'Active' ? 'activate' : 'change'}.`);
    if (c.state === 'Revoked') throw new ActionError('validation', `${c.name} is revoked; a new connection version needs security approval.`);
    const before = c.state; c.state = state; c.version = (c.version ?? 1) + 1;
    audit({ action: `Connection ${state.toLowerCase()}`, entity: 'integration', entityId: id, detail: reason, before, after: state, outcome: 'success' });
    return c;
  });
}

/** Demo control: simulate a provider outage or recovery. */
export function setProviderHealth(user: User, id: string, health: IntegrationConnection['health']) {
  need(user, 'int.admin');
  store.meta(user, 'System', (d, audit) => { const c = conn(d, id); c.health = health; audit({ action: 'Mock provider health set', entity: 'integration', entityId: id, detail: health, outcome: 'success' }); });
}

/** Write-back is disabled: a proposal is recorded as blocked (or refused if prohibited) and never sent. */
export function proposeCommand(user: User, connectionId: string, action: string, target: string, payload: Record<string, unknown>): ConnectorCommand {
  need(user, 'int.admin');
  return store.meta(user, 'UI', (d, audit) => {
    const c = conn(d, connectionId);
    const prohibited = PROHIBITED_COMMANDS.test(action);
    const cmd: ConnectorCommand = { id: nextId(d, 'XCMD'), connectionId, action, target, payload, requestedBy: user.id, at: nowISO(),
      status: prohibited ? 'Refused (prohibited)' : c.writeBack === 'Approved' ? 'Dry run (not sent)' : 'Blocked (write-back disabled)',
      reason: prohibited ? 'External commands may never operate equipment, release, override safety, commit money or grant access.' : c.writeBack === 'Approved' ? 'Dry run only in this prototype; no provider receipt exists.' : 'Write-back is disabled until vendor documentation, sandbox verification and separate approval exist.' };
    d.connectorCommands.push(cmd);
    audit({ action: `Outbound command ${cmd.status.toLowerCase()}`, entity: 'integration', entityId: connectionId, detail: `${action} → ${target}`, outcome: 'rejected' });
    return cmd;
  });
}

/** Turn an MCP tool off (or back on). Disabled tools are refused by the gateway. */
export function setToolEnabled(user: User, name: string, enabled: boolean) {
  need(user, 'int.admin');
  store.meta(user, 'UI', (d, audit) => {
    d.disabledTools = enabled ? d.disabledTools.filter((t) => t !== name) : [...new Set([...d.disabledTools, name])];
    audit({ action: enabled ? 'MCP tool enabled' : 'MCP tool disabled', entity: 'system', entityId: name, detail: name, outcome: 'success' });
  });
}
export { FIELD_MAPPING_VERSION };
