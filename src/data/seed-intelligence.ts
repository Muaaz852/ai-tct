/**
 * M15 synthetic fixtures: seven approved-for-demo rule versions (invented parameters, not technical
 * limits), raw simulated meter events covering valid, duplicate, invalid-unit, late, out-of-order
 * and unmapped cases, one shadow sandbox model, and the initial signal evaluation. No new faults,
 * downtime or jobs are added, so the M01 baseline is unchanged. Idempotent.
 */
import { HOUR } from '../domain/clock';
import { lastAccepted, primaryMeter } from '../domain/equipment';
import { syncSignals } from '../domain/intelligence';
import type { AutomationRule, DB, IntelRule, TelemetryEvent } from '../domain/types';

export const M15_RULES: AutomationRule[] = [
  { id: 'AR-100', name: 'Intelligence signal routed', module: 'M15', trigger: 'SignalCreated', conditions: 'Active rule matched; priority High or Medium; outside cooldown', action: 'In-app notification to the site supervisor; no job, status or release change', approver: 'None (advisory)', enabled: true, idempotency: 'One signal per asset + rule@version + window; one notification per asset + rule per cooldown', retry: 'Re-evaluated after every committed change' },
];
const rule = (id: string, kind: IntelRule['kind'], name: string, criterion: string, params: IntelRule['params'], priority: IntelRule['priority'], cooldownHours: number, at: string, appliesTo: IntelRule['appliesTo'] = 'ALL', minCoverage = 'Validated records in the window'): IntelRule => ({
  id, version: 1, kind, name, criterion, appliesTo, params, minCoverage, cooldownHours, priority, owner: 'Maintenance engineering (demo)', state: 'Active', effectiveFrom: at, approvedBy: 'U-MM', draftedBy: 'U-MM',
  environment: 'Demo (not approved for production)', history: [{ at, by: 'U-MM', note: 'Approved for demo use with invented parameters' }],
});

export function extendWithM15(db: DB) {
  if (db.intelRules?.length) return;
  const at = new Date(db.clockMs - 30 * 24 * HOUR).toISOString();
  db.intelRules = [
    rule('IR-REPEAT', 'repeat_fault', 'Recorded repeat fault', 'Validated incidents on one asset in the same recorded category within the lookback', { lookbackDays: 60, threshold: 3 }, 'High', 72, at),
    rule('IR-GAP', 'meter_gap', 'Meter data gap', 'Telemetry-mapped powered asset with no accepted reading within the expected cadence', { lookbackDays: 7, threshold: 24 }, 'Low', 24, at, 'ALL', 'Fleet integration healthy'),
    rule('IR-PLAUS', 'meter_plausibility', 'Meter plausibility exception', 'Held reading (rollback, unverified reset) or raw event with an invalid unit', { lookbackDays: 30, threshold: 1 }, 'Medium', 48, at),
    rule('IR-DOWN', 'downtime_change', 'Downtime increase', 'Unplanned unavailable hours (overlaps merged) at or above the threshold and above the previous equal window', { lookbackDays: 30, threshold: 24 }, 'Medium', 72, at),
    rule('IR-PM', 'pm_risk', 'PM risk', 'Approved PM occurrence overdue, or due today with no job', { lookbackDays: 1, threshold: 1 }, 'Medium', 24, at),
    rule('IR-RWO', 'repeat_corrective', 'Repeat corrective work', 'Corrective jobs on one asset within the lookback', { lookbackDays: 90, threshold: 2 }, 'Medium', 72, at),
    rule('IR-HOLD', 'release_dependency', 'Quality or release dependency', 'Asset awaiting authorized release or under an active equipment hold', { lookbackDays: 1, threshold: 1 }, 'Info', 24, at),
  ];
  db.intelSignals = []; db.intelCases = [];
  db.modelVersions = [{ id: 'MV-01', name: 'Baseline repeat-incident heuristic (synthetic sandbox)', version: 1, mode: 'Shadow (sandbox)', target: 'Any validated incident on the asset within the horizon', horizonDays: 30,
    features: ['Validated incidents in the 60 days before the cutoff'], labelDefinition: 'A validated (not duplicate or cancelled) incident reported after the cutoff and before cutoff + horizon; no logged issue is unknown, not healthy',
    trainingCutoff: new Date(db.clockMs - 30 * 24 * HOUR).toISOString(), cohort: 'Active demo assets (synthetic)', approval: 'Not approved for advisory or production use', synthetic: true, notes: 'Transparent rule baseline used to show evaluation mechanics; not a trained ML model.' }];
  // Raw simulated meter events (M17 mock gateway). M15 classifies them; none is written to accepted meter history.
  const ev = (id: string, assetId: string, ext: string, value: number, unit: string, occurredH: number, receivedH: number, sequence?: number, ref?: string): TelemetryEvent => ({
    id, source: 'fleet-gateway-mock', externalId: ext, externalAssetRef: ref ?? `FGW-${assetId}`, assetId, kind: 'meter', signal: 'Operating hours', value, unit, sequence, message: `Meter ${value} ${unit}`,
    occurredAt: new Date(db.clockMs + occurredH * HOUR).toISOString(), receivedAt: new Date(db.clockMs + receivedH * HOUR).toISOString(), synthetic: true });
  const lastOf = (id: string) => { const a = db.assets.find((x) => x.id === id)!; const m = primaryMeter(db, a)!; return lastAccepted(db, id, m.id)?.value ?? 0; };
  if (!db.telemetry.some((t) => t.id === 'TE-9500')) db.telemetry.push(
    ev('TE-9500', 'GPU-018', 'mtr-GPU-018-551', lastOf('GPU-018') + 0.1, 'h', -0.1, -0.05, 551),
    ev('TE-9501', 'GPU-018', 'mtr-GPU-018-551', lastOf('GPU-018') + 0.1, 'h', -0.1, -0.04, 551),
    ev('TE-9502', 'GPU-019', 'mtr-GPU-019-300', 5.2, 'kWh', -1, -0.9, 300),
    ev('TE-9503', 'GPU-023', 'mtr-GPU-023-118', lastOf('GPU-023') - 6, 'h', -30, -0.8, 118),
    ev('TE-9504', 'BTT-101', 'mtr-BTT-101-42', lastOf('BTT-101') + 0.1, 'h', -0.08, -0.07, 42),
    ev('TE-9505', 'BTT-101', 'mtr-BTT-101-41', lastOf('BTT-101') + 0.05, 'h', -0.09, -0.06, 41),
    ev('TE-9506', '', 'mtr-unknown-7', 812, 'h', -2, -1.9, 7, 'FGW-X-999'),
  );
  if (!db.automationRules.some((r) => r.id === 'AR-100')) db.automationRules.push(...structuredClone(M15_RULES));
  syncSignals(db, db.clockMs);
}
