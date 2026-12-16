/**
 * M02 derived equipment views. Pure functions over the shared store, used by
 * the registry, profile, MCP tools, agents and M01 (freshness). Four status
 * dimensions are kept separate (M02 §5): lifecycle, availability,
 * ownership/relationship and telemetry. Source health is never availability.
 */
import { DAY, HOUR, ms, nowMs, riyadhDayStart } from './clock';
import { inScope } from './rbac';
import type { Asset, AssetModel, DB, ID, MeterDefinition, MeterObservation, PMInstance, User, WorkOrder } from './types';
import { isOpen } from './workflow';

export type TelemetryStatus = 'Connected' | 'Stale' | 'Unmapped' | 'Error' | 'Not applicable';
export const STALE_DEFAULT_H = 24;

export const modelOf = (db: DB, a: Asset): AssetModel | undefined => db.assetModels.find((m) => m.id === a.modelId);
export const isPassive = (db: DB, a: Asset) => modelOf(db, a)?.powerType === 'Non-powered';
export const primaryMeter = (db: DB, a: Asset): MeterDefinition | undefined => modelOf(db, a)?.meters.find((m) => m.primary);
export const staleThresholdH = (db: DB) => db.integrations.find((i) => i.id === 'INT-FLEET')?.staleThresholdHours ?? STALE_DEFAULT_H;

export function telemetryStatus(db: DB, a: Asset, at = nowMs()): TelemetryStatus {
  if (isPassive(db, a)) return 'Not applicable';
  if (!a.telemetrySourceId) return 'Unmapped';
  if (db.integrations.find((i) => i.id === 'INT-FLEET')?.health === 'Down') return 'Error';
  if (!a.meterReadAt || at - ms(a.meterReadAt) > staleThresholdH(db) * HOUR) return 'Stale';
  return 'Connected';
}
/** Stale applies only to telemetry-mapped sources; calendar-only or manual assets are never "stale" for lack of a feed (M02 §S07). */
export const isTelemetryStale = (db: DB, a: Asset, at = nowMs()) =>
  !!a.telemetrySourceId && !isPassive(db, a) && (!a.meterReadAt || at - ms(a.meterReadAt) > staleThresholdH(db) * HOUR);

export const RELATIONSHIP: Record<Asset['ownership'], string> = {
  'TCT owned': 'Owned', 'Customer owned': 'Customer-owned (serviced)', 'Leased to customer': 'Leased', 'Rental pool': 'Rental pool',
};

export function acceptedReadings(db: DB, assetId: ID, meterId?: ID): MeterObservation[] {
  return db.meterObs.filter((o) => o.assetId === assetId && (!meterId || o.meterId === meterId) && (o.quality === 'Accepted' || o.quality === 'Corrected'))
    .sort((a, b) => a.measuredAt.localeCompare(b.measuredAt));
}
export function lastAccepted(db: DB, assetId: ID, meterId: ID): MeterObservation | undefined {
  return acceptedReadings(db, assetId, meterId).at(-1);
}

export const openJobs = (db: DB, assetId: ID): WorkOrder[] => db.workOrders.filter((w) => w.assetId === assetId && isOpen(w.status));
export const openFaults = (db: DB, assetId: ID) => db.faults.filter((f) => f.assetId === assetId && ['Open', 'Linked to work order'].includes(f.status));
export const activeRental = (db: DB, assetId: ID) => db.rentals.find((r) => r.assetId === assetId && r.status === 'On hire');

export function lastService(db: DB, assetId: ID): { at: string; ref: string; label: string } | undefined {
  const items = [
    ...db.workOrders.filter((w) => w.assetId === assetId && w.status === 'Closed' && w.closedAt).map((w) => ({ at: w.closedAt!, ref: w.id, label: w.title })),
    ...db.serviceRecords.filter((r) => r.assetId === assetId).map((r) => ({ at: r.completedAt, ref: r.id, label: r.summary })),
  ];
  return items.sort((a, b) => b.at.localeCompare(a.at))[0];
}
export function nextPm(db: DB, assetId: ID): (PMInstance & { overdue: boolean }) | undefined {
  const i = db.pmInstances.filter((x) => x.assetId === assetId && x.status === 'Scheduled').sort((a, b) => a.dueAt.localeCompare(b.dueAt))[0];
  return i ? { ...i, overdue: ms(i.dueAt) < riyadhDayStart(nowMs()) } : undefined;
}
export type DueState = 'Overdue' | 'Due ≤ 7 days' | 'Scheduled' | 'No PM policy';
export function dueState(db: DB, assetId: ID): DueState {
  const n = nextPm(db, assetId);
  if (!n) return 'No PM policy';
  if (n.overdue) return 'Overdue';
  return ms(n.dueAt) - nowMs() <= 7 * DAY ? 'Due ≤ 7 days' : 'Scheduled';
}

/** Data gaps shown on the profile (never a green badge for missing data). */
export function dataGaps(db: DB, a: Asset): string[] {
  const out: string[] = [];
  const model = modelOf(db, a);
  if (!a.serial) out.push('Serial number not recorded');
  if (!model) out.push('No equipment model linked');
  else {
    if (model.mappingStatus === 'Uncertain') out.push('Model record unconfirmed');
    const docs = applicableDocIds(db, a);
    if (!docs.length) out.push('No approved document linked for this model');
  }
  for (const f of a.reviewFlags ?? []) out.push(f);
  const tel = telemetryStatus(db, a);
  if (tel === 'Stale') out.push(`Fleet data older than ${staleThresholdH(db)} h`);
  if (tel === 'Unmapped') out.push('No confirmed fleet mapping (manual readings only)');
  if (db.meterObs.some((o) => o.assetId === a.id && o.quality === 'Held for review')) out.push('Meter reading held for review');
  return out;
}

export function applicableDocIds(db: DB, a: Asset): ID[] {
  return [...new Set(db.knowledge.filter((k) => k.status === 'Approved (demo)' && (k.assetIds?.includes(a.id) || (k.modelIds?.includes(a.modelId) && !k.assetIds))).map((k) => k.id))];
}

// ---------------- Registry query (service-level, scoped) ----------------
export interface RegistryFilters {
  q?: string;
  siteIds?: ID[];
  zone?: string;
  customerId?: ID;
  typeId?: string;
  modelId?: ID;
  ownership?: string;
  lifecycle?: string; // default: Active
  availability?: string;
  telemetry?: string;
  power?: 'powered' | 'non-powered';
  due?: string;
  meterType?: string;
  tag?: string;
  openJob?: boolean;
}
export type RegistrySort = 'id' | 'site' | 'availability' | 'lastService' | 'nextDue' | 'freshness';

export function assetVisible(db: DB, user: User, a: Asset): boolean {
  if (user.role === 'customer') return !!user.customerScope && a.customerId === user.customerScope && inScope(user, db, a.siteId);
  return inScope(user, db, a.siteId);
}

export function queryAssets(db: DB, user: User, f: RegistryFilters, sort: RegistrySort = 'id', dir: 1 | -1 = 1): Asset[] {
  const q = f.q?.trim().toLowerCase();
  const life = f.lifecycle ?? 'Active';
  let rows = db.assets.filter((a) => assetVisible(db, user, a) && (life === 'all' || a.lifecycle === life));
  if (f.siteIds?.length) rows = rows.filter((a) => f.siteIds!.includes(a.siteId));
  if (f.zone) rows = rows.filter((a) => a.zone === f.zone);
  if (f.customerId) rows = rows.filter((a) => a.customerId === f.customerId);
  if (f.typeId) rows = rows.filter((a) => a.typeId === f.typeId);
  if (f.modelId) rows = rows.filter((a) => a.modelId === f.modelId);
  if (f.ownership) rows = rows.filter((a) => a.ownership === f.ownership);
  if (f.availability) rows = rows.filter((a) => a.availability === f.availability);
  if (f.telemetry) rows = rows.filter((a) => telemetryStatus(db, a) === f.telemetry);
  if (f.power) rows = rows.filter((a) => (f.power === 'non-powered') === isPassive(db, a));
  if (f.due) rows = rows.filter((a) => dueState(db, a.id) === f.due);
  if (f.meterType) rows = rows.filter((a) => modelOf(db, a)?.meters.some((m) => m.type === f.meterType));
  if (f.tag) rows = rows.filter((a) => a.tags.includes(f.tag!));
  if (f.openJob) rows = rows.filter((a) => openJobs(db, a.id).length > 0);
  if (q) {
    rows = rows.filter((a) => {
      const model = modelOf(db, a);
      const hay = [a.id, a.serial, a.manufacturer, a.model, model?.model, a.telemetrySourceId, db.sites.find((s) => s.id === a.siteId)?.name,
        db.customers.find((c) => c.id === a.customerId)?.name].filter(Boolean).join(' ').toLowerCase();
      return hay.includes(q) || a.uuid === q;
    });
  }
  const key = (a: Asset): string | number => {
    switch (sort) {
      case 'site': return `${a.siteId}|${a.id}`;
      case 'availability': return `${['Breakdown', 'Awaiting Authorized Release', 'Maintenance', 'In Use', 'Available'].indexOf(a.availability)}|${a.id}`;
      case 'lastService': return lastService(db, a.id)?.at ?? '';
      case 'nextDue': return nextPm(db, a.id)?.dueAt ?? '9999';
      case 'freshness': return a.meterReadAt ?? '9999';
      default: return a.id;
    }
  };
  return rows.sort((x, y) => (key(x) < key(y) ? -dir : key(x) > key(y) ? dir : 0));
}

export const normalizeCode = (c: string) => c.trim().toUpperCase().replace(/\s+/g, '');
