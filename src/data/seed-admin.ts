/**
 * M18 seed: demo local accounts get an explicit status and source, plus a read-only auditor and a
 * suspended account for scope tests. Baseline configuration versions and one pending scope-grant
 * request. No real identities, passwords or secrets.
 */
import { nowISO } from '../domain/clock';
import type { DB } from '../domain/types';

export function extendWithM18(db: DB) {
  db.environment ??= 'demo-synthetic';
  db.scopeGrants ??= []; db.accessRequests ??= []; db.roleChanges ??= []; db.configVersions ??= []; db.securityFlags ??= []; db.backupRuns ??= []; db.resetRuns ??= [];
  for (const u of db.users) { u.status ??= 'Active'; u.authSource ??= 'Demo local account (synthetic)'; }
  if (!db.users.some((u) => u.id === 'U-AUD')) db.users.push({ id: 'U-AUD', name: 'Read-only auditor (demo)', role: 'auditor', siteScope: 'all', title: 'Internal Auditor (read-only)', status: 'Active', authSource: 'Demo local account (synthetic)' });
  if (!db.users.some((u) => u.id === 'U-RST')) db.users.push({ id: 'U-RST', name: 'Former contractor (demo)', role: 'technician', siteScope: ['S-B'], title: 'Contract technician, Site B (suspended)', status: 'Suspended', authSource: 'Demo local account (synthetic)' });
  const at = nowISO();
  if (!db.configVersions.length) db.configVersions.push(
    { id: 'CFG-001', key: 'fleet.staleThresholdHours', value: db.integrations.find((i) => i.id === 'INT-FLEET')?.staleThresholdHours ?? 24, version: 1, state: 'Active', owner: 'maint_manager', reason: 'Demo baseline (not a TCT policy)', draftedBy: 'SYSTEM', approvedBy: 'SYSTEM', at },
    { id: 'CFG-002', key: 'audit.exportMaxRows', value: 500, version: 1, state: 'Active', owner: 'admin', reason: 'Demo baseline', draftedBy: 'SYSTEM', approvedBy: 'SYSTEM', at },
    { id: 'CFG-003', key: 'ui.timezone', value: 'Asia/Riyadh', version: 1, state: 'Active', owner: 'admin', reason: 'Demo clock time zone', draftedBy: 'SYSTEM', approvedBy: 'SYSTEM', at },
  );
  if (!db.accessRequests.length) db.accessRequests.push({ id: 'ACR-001', kind: 'scope_grant', summary: 'Temporary Site B cover for Layla Fares (U-SUP-C) for 7 days', payload: { userId: 'U-SUP-C', siteId: 'S-B', days: 7 }, status: 'Pending', draftedBy: 'U-ADM', requiredRole: ['ops_manager', 'maint_manager'], reason: 'Supervisor leave cover at Site B (demo)', createdAt: at, baseVersion: 'U-SUP-C:0' });
  db.counters.ACR = Math.max(db.counters.ACR ?? 0, 1);
  db.counters.CFG = Math.max(db.counters.CFG ?? 0, 3);
}
