import type { Availability, RoleId, WOStatus } from './types';

/**
 * Work order state machine (spec §5). Shared by every module; M05 will expose
 * the full UI, M01 only creates drafts. Arbitrary status edits are impossible:
 * every change goes through `canTransition`.
 */
export const WO_TRANSITIONS: Record<WOStatus, { to: WOStatus; roles: RoleId[] }[]> = {
  Draft: [
    { to: 'Triaged', roles: ['supervisor', 'maint_manager', 'planner'] },
    { to: 'Cancelled', roles: ['supervisor', 'maint_manager', 'planner'] },
  ],
  Triaged: [
    { to: 'Assigned', roles: ['supervisor', 'maint_manager'] },
    { to: 'On Hold', roles: ['supervisor', 'maint_manager'] },
    { to: 'Cancelled', roles: ['supervisor', 'maint_manager'] },
  ],
  Assigned: [
    { to: 'In Progress', roles: ['technician', 'supervisor'] },
    { to: 'On Hold', roles: ['technician', 'supervisor'] },
    { to: 'Triaged', roles: ['supervisor'] }, // unassign
    { to: 'Cancelled', roles: ['supervisor', 'maint_manager'] },
  ],
  'In Progress': [
    { to: 'On Hold', roles: ['technician', 'supervisor'] },
    { to: 'Completed by Technician', roles: ['technician'] },
  ],
  'On Hold': [
    { to: 'In Progress', roles: ['technician', 'supervisor'] },
    { to: 'Assigned', roles: ['supervisor'] },
    { to: 'Cancelled', roles: ['supervisor', 'maint_manager'] },
  ],
  'Completed by Technician': [{ to: 'Awaiting Review', roles: ['technician', 'supervisor'] }],
  // M05: administrative closure by a supervisor/manager, only after a verified review reference (M08 owns technical release).
  'Awaiting Review': [
    { to: 'Closed', roles: ['supervisor', 'maint_manager'] },
    { to: 'Correction Required', roles: ['quality', 'supervisor', 'maint_manager'] },
  ],
  'Correction Required': [{ to: 'In Progress', roles: ['technician', 'supervisor'] }],
  Closed: [],
  Cancelled: [],
};

export function canTransition(from: WOStatus, to: WOStatus, role: RoleId): { ok: boolean; reason?: string } {
  const t = WO_TRANSITIONS[from].find((x) => x.to === to);
  if (!t) return { ok: false, reason: `Transition ${from} → ${to} is not part of the work order lifecycle.` };
  if (!t.roles.includes(role)) return { ok: false, reason: `Role cannot move a work order from ${from} to ${to}.` };
  return { ok: true };
}

export const OPEN_STATUSES: WOStatus[] = ['Draft', 'Triaged', 'Assigned', 'In Progress', 'On Hold', 'Completed by Technician', 'Awaiting Review', 'Correction Required'];
export const LIFECYCLE_ORDER: WOStatus[] = [...OPEN_STATUSES, 'Closed', 'Cancelled'];
export const isOpen = (s: WOStatus) => OPEN_STATUSES.includes(s);
/** Statuses where technician effort is still expected. */
export const ACTIVE_WORK: WOStatus[] = ['Assigned', 'In Progress', 'On Hold', 'Correction Required'];

export const AVAILABILITY_ORDER: Availability[] = ['Available', 'In Use', 'Breakdown', 'Maintenance', 'Awaiting Authorized Release'];
export const OPERATIONAL: Availability[] = ['Available', 'In Use'];

/**
 * Equipment availability is tracked independently from work orders.
 * Completing a task never makes equipment available; only an authorized
 * quality release can move "Awaiting Authorized Release" → "Available".
 */
export const AVAILABILITY_TRANSITIONS: Record<Availability, { to: Availability; roles: RoleId[] | 'system' }[]> = {
  Available: [{ to: 'In Use', roles: ['ops_manager', 'supervisor'] }, { to: 'Breakdown', roles: 'system' }, { to: 'Maintenance', roles: ['supervisor', 'planner'] }],
  'In Use': [{ to: 'Available', roles: ['ops_manager', 'supervisor'] }, { to: 'Breakdown', roles: 'system' }, { to: 'Maintenance', roles: ['supervisor'] }],
  Breakdown: [{ to: 'Maintenance', roles: ['supervisor', 'technician'] }],
  Maintenance: [{ to: 'Awaiting Authorized Release', roles: ['technician', 'supervisor'] }, { to: 'Breakdown', roles: 'system' }],
  'Awaiting Authorized Release': [{ to: 'Available', roles: ['quality'] }, { to: 'Maintenance', roles: ['quality'] }],
};
