/**
 * M17 integration domain: the synthetic fleet schema (fgw.v1), deterministic typed field mapping,
 * identity resolution through approved M02 mappings, freshness and scope. Pure functions only;
 * the pipeline that writes lives in services/integrations.ts.
 */
import { HOUR, ms, nowMs } from './clock';
import { lastAccepted } from './equipment';
import { fingerprint } from './knowledge';
import { inScope } from './rbac';
import type { Asset, DB, IntegrationConnection, MeterDefinition, User } from './types';

export const SCHEMA = 'fgw.v1';
export type SourcePayload = {
  schema: string; eventId: string; rev?: number; type: string; assetRef?: string; occurredAt?: string; seq?: number;
  auth?: string; data?: Record<string, unknown>;
};
/** Approved field mapping for fgw.v1 (version 1). Units convert only where a documented map exists; nothing is inferred. */
export const FIELD_RULES = [
  { source: 'eventId + rev', canonical: 'idempotency key', transform: 'identity', onMissing: 'reject' },
  { source: 'assetRef', canonical: 'asset id (via approved mapping)', transform: 'mapping lookup', onMissing: 'unmapped review' },
  { source: 'occurredAt', canonical: 'event time (UTC)', transform: 'ISO-8601 with explicit offset', onMissing: 'reject' },
  { source: 'data.value (meter)', canonical: 'meter reading', transform: 'number', onMissing: 'unknown (held, never 0)' },
  { source: 'data.unit (meter)', canonical: 'meter unit', transform: 'enum map h|hr|hours→h, kWh→kWh, km→km', onMissing: 'invalid (no conversion)' },
  { source: 'data.state (status)', canonical: 'source status observation', transform: 'stored as observed; never technical availability', onMissing: 'unknown' },
  { source: 'data.siteCode, lat, lon (location)', canonical: 'location observation', transform: 'stored as observed; no custody or access change', onMissing: 'unknown' },
  { source: 'data.code, severity, message (fault)', canonical: 'M03 intake candidate', transform: 'severity enum 1|2|3 → info|warning|critical', onMissing: 'reject' },
] as const;
export const FIELD_MAPPING_VERSION = 1;
const UNIT_MAP: Record<string, string> = { h: 'h', hr: 'h', hours: 'h', kWh: 'kWh', km: 'km' };
const SEV_MAP: Record<string, 'info' | 'warning' | 'critical'> = { '1': 'info', '2': 'warning', '3': 'critical', info: 'info', warning: 'warning', critical: 'critical' };
export const EVENT_TYPES = ['meter', 'heartbeat', 'location', 'status', 'fault'] as const;

export const payloadHash = (p: SourcePayload) => fingerprint(JSON.stringify({ ...p, auth: undefined }));
export const sizeOf = (p: unknown) => JSON.stringify(p ?? null).length;

/** Approved identity mapping for a source reference. Ambiguous = more than one confirmed mapping. */
export function resolveIdentity(db: DB, sourceId: string, ref?: string): { asset?: Asset; mappingVersion?: number; ambiguous?: boolean } {
  if (!ref) return {};
  const ms_ = db.mappings.filter((m) => m.sourceId === sourceId && m.externalId === ref && m.status === 'Confirmed' && m.assetId);
  if (ms_.length > 1) return { ambiguous: true };
  const asset = ms_[0] && db.assets.find((a) => a.id === ms_[0].assetId && a.lifecycle === 'Active');
  return asset ? { asset, mappingVersion: ms_[0].mappingVersion } : {};
}

export const primaryMeter = (db: DB, a: Asset): MeterDefinition | undefined => db.assetModels.find((m) => m.id === a.modelId)?.meters.find((x) => x.primary && x.unit);

export type Normalized = { ok: true; values: Record<string, string | number | null>; trace: string[] } | { ok: false; kind: 'Invalid value'; reason: string; trace: string[] };
/** Deterministic, typed transformation of one fgw.v1 payload for a resolved asset. */
export function normalize(db: DB, a: Asset, p: SourcePayload): Normalized {
  const d = p.data ?? {};
  const trace = [`schema ${p.schema}, field mapping v${FIELD_MAPPING_VERSION}`, `assetRef ${p.assetRef} → ${a.id}`, `occurredAt ${p.occurredAt} (UTC)`];
  if (p.type === 'meter') {
    const m = primaryMeter(db, a);
    if (!m) return { ok: false, kind: 'Invalid value', reason: `${a.id} has no telemetry meter configured.`, trace };
    const unit = UNIT_MAP[String(d.unit ?? '')];
    if (!unit) return { ok: false, kind: 'Invalid value', reason: `Unit "${String(d.unit ?? '—')}" has no documented conversion. Nothing was converted or accepted.`, trace: [...trace, `unit ${String(d.unit)} → no rule`] };
    if (unit !== m.unit) return { ok: false, kind: 'Invalid value', reason: `Unit ${unit} does not match the ${m.label.toLowerCase()} unit (${m.unit}); no conversion is documented.`, trace };
    const raw = d.value;
    const value = typeof raw === 'number' && isFinite(raw) ? raw : null;
    return { ok: true, values: { meterId: m.id, value, unit }, trace: [...trace, `unit ${String(d.unit)} → ${unit}`, value === null ? 'value missing → unknown (not zero)' : `value ${value}`] };
  }
  if (p.type === 'fault') {
    const sev = SEV_MAP[String(d.severity ?? '')];
    if (!d.code || !sev) return { ok: false, kind: 'Invalid value', reason: 'Fault code or severity missing or outside the configured enum.', trace };
    return { ok: true, values: { code: String(d.code), severity: sev, message: String(d.message ?? '') }, trace: [...trace, `severity ${String(d.severity)} → ${sev}`] };
  }
  if (p.type === 'status') return { ok: true, values: { sourceState: d.state == null ? null : String(d.state) }, trace: [...trace, 'source status kept as observed; technical availability is owned by M02/M08'] };
  if (p.type === 'location') return { ok: true, values: { siteCode: d.siteCode == null ? null : String(d.siteCode), lat: typeof d.lat === 'number' ? d.lat : null, lon: typeof d.lon === 'number' ? d.lon : null }, trace: [...trace, 'location kept as observed; custody and access unchanged'] };
  return { ok: true, values: {}, trace: [...trace, 'heartbeat'] };
}

/** Meter reading is late when older than the last accepted reading (history, not latest status). */
export function isLate(db: DB, a: Asset, meterId: string, occurredAt: string) {
  const last = lastAccepted(db, a.id, meterId);
  return !!last && ms(occurredAt) < ms(last.measuredAt);
}

export type Freshness = { state: 'Fresh' | 'Stale' | 'No data' | 'Not connected' | 'Revoked' | 'Paused' | 'Source down'; heartbeatH?: number; receivedH?: number; acceptedH?: number; note: string };
/** Heartbeat, last received and last accepted are distinct; stale means late data, never equipment failure. */
export function freshness(c: IntegrationConnection, at = nowMs()): Freshness {
  const age = (t?: string) => (t ? Math.round(((at - ms(t)) / HOUR) * 10) / 10 : undefined);
  const base = { heartbeatH: age(c.lastHeartbeatAt), receivedH: age(c.lastReceivedAt), acceptedH: age(c.lastAcceptedAt ?? c.lastSyncAt) };
  if (c.state === 'Revoked') return { state: 'Revoked', ...base, note: 'Access revoked; no further sync or tool access.' };
  if (c.mode === 'Not connected') return { state: 'Not connected', note: 'No live source configured. Discovery required; nothing is shown as connected.' };
  if (c.state === 'Paused') return { state: 'Paused', ...base, note: 'Sync paused by an administrator.' };
  if (c.health === 'Down') return { state: 'Source down', ...base, note: 'Mock provider outage. Manual workflows continue; equipment state is not inferred.' };
  if (base.acceptedH === undefined) return { state: 'No data', ...base, note: 'No accepted event yet.' };
  const lim = c.staleThresholdHours ?? 24;
  return base.acceptedH > lim ? { state: 'Stale', ...base, note: `Last accepted event ${base.acceptedH} h ago exceeds the ${lim} h expectation. Data freshness warning only, not an equipment failure.` }
    : { state: 'Fresh', ...base, note: `Last accepted event ${base.acceptedH} h ago (expectation ${lim} h).` };
}

/** Source records are visible by site scope; events with no resolved site are visible to integration staff only. */
export const sourceVisible = (db: DB, user: User, siteId?: string) => (siteId ? inScope(user, db, siteId) : user.siteScope === 'all');
