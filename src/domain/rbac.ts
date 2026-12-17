import { ms, nowMs } from './clock';
import type { ModuleId, RoleId, User, DB, ID } from './types';

export const ROLES: Record<RoleId, { label: string; summary: string }> = {
  ops_manager: { label: 'Operations Manager', summary: 'Readiness, cross-site performance, exceptions, service commitments, operational approvals.' },
  maint_manager: { label: 'Maintenance Manager', summary: 'Backlog, service policies, resources, costs, quality and planning oversight.' },
  supervisor: { label: 'Maintenance Supervisor', summary: 'Triage, work orders, assignment, escalation and approved actions within delegated authority.' },
  planner: { label: 'Maintenance Planner', summary: 'Preventive schedules, resource availability, conflicts and planned work.' },
  technician: { label: 'Technician', summary: 'Assigned jobs, asset history, approved knowledge, checklists, evidence and submission.' },
  storekeeper: { label: 'Storekeeper / Procurement', summary: 'Stock, reservations, issues, returns and purchase requests.' },
  quality: { label: 'Quality / Release Reviewer', summary: 'Evidence review, deviations, required checks, rejection or authorized release.' },
  customer: { label: 'Customer / Operator', summary: 'Own equipment, service requests, agreed status and reports only.' },
  admin: { label: 'System Administrator', summary: 'Users, scopes, policies, integrations and audit. No technical release authority.' },
  auditor: { label: 'Auditor (read-only)', summary: 'Scoped read-only audit trail, security activity and configuration history. No data changes.' },
};

const ALL_INTERNAL: ModuleId[] = ['M01', 'M02', 'M03', 'M04', 'M05', 'M06', 'M08', 'M09', 'M10', 'M11', 'M12', 'M13', 'M14', 'M15', 'M16', 'M17'];

export const MODULE_ACCESS: Record<RoleId, ModuleId[]> = {
  ops_manager: [...ALL_INTERNAL, 'M18'],
  maint_manager: [...ALL_INTERNAL, 'M07', 'M18'], // M18: access approvals only
  supervisor: ['M01', 'M02', 'M03', 'M04', 'M05', 'M06', 'M07', 'M08', 'M09', 'M10', 'M11', 'M12', 'M13', 'M14', 'M15', 'M16', 'M17'],
  planner: ['M01', 'M02', 'M03', 'M04', 'M05', 'M06', 'M07', 'M08', 'M09', 'M10', 'M12', 'M13', 'M14', 'M15', 'M16'],
  technician: ['M01', 'M05', 'M06', 'M07', 'M02', 'M03', 'M04', 'M12', 'M14', 'M15', 'M16'],
  storekeeper: ['M01', 'M02', 'M03', 'M04', 'M05', 'M07', 'M09', 'M13', 'M14', 'M16'],
  quality: ['M01', 'M02', 'M03', 'M04', 'M05', 'M07', 'M08', 'M09', 'M11', 'M12', 'M13', 'M14', 'M15', 'M16'],
  customer: ['M11', 'M03', 'M07'],
  admin: ['M01', 'M13', 'M14', 'M15', 'M16', 'M17', 'M18'],
  auditor: ['M18'],
};

/** Discrete permissions checked by domain services and MCP tools alike. */
export type Permission =
  | 'briefing.generate'
  | 'exception.acknowledge'
  | 'exception.assignOwner'
  | 'exception.dismiss'
  | 'followup.request'
  | 'notify.escalate'
  | 'wo.createDraft'
  | 'wo.createPmDraft'
  | 'assignment.propose'
  | 'assignment.approve'
  | 'equipment.release'
  | 'fleet.replay'
  | 'demo.reset'
  | 'metrics.read'
  | 'records.read'
  | 'knowledge.read'
  | 'asset.register'
  | 'asset.activate'
  | 'asset.edit'
  | 'asset.editIdentity'
  | 'asset.transfer.propose'
  | 'asset.transfer.approve'
  | 'asset.archive'
  | 'meter.submit'
  | 'meter.review'
  | 'document.submit'
  | 'document.review'
  | 'import.preview'
  | 'import.commit'
  | 'mapping.confirm'
  | 'plan.read'
  | 'plan.propose'
  | 'plan.publish'
  | 'roster.request'
  | 'roster.approve'
  | 'schedule.ack'
  | 'mobile.use'
  | 'customer.portal'
  | 'cust.view' | 'cust.manage' | 'cust.agreement' | 'cust.commit' | 'cust.comm'
  | 'portal.publish'
  | 'rental.view' | 'rental.demand' | 'rental.allocate' | 'rental.field' | 'rental.review'
  | 'observation.record'
  | 'asset.lookup'
  | 'incident.report'
  | 'incident.acknowledge'
  | 'incident.triage'
  | 'incident.assign'
  | 'incident.close'
  | 'incident.note'
  | 'customer.communicate'
  | 'pm.read'
  | 'pm.policy.draft'
  | 'pm.policy.approve'
  | 'pm.enroll'
  | 'pm.enroll.propose'
  | 'pm.acknowledge'
  | 'pm.deferral.request'
  | 'pm.completion.record'
  | 'pm.evaluate'
  | 'wo.read'
  | 'wo.triage'
  | 'wo.assign'
  | 'wo.execute'
  | 'wo.hold'
  | 'wo.parts.request'
  | 'wo.review.correct'
  | 'quality.view'
  | 'quality.inspect'
  | 'quality.assign'
  | 'quality.accept'
  | 'quality.release'
  | 'quality.hold'
  | 'quality.admin'
  | 'report.view'
  | 'report.build'
  | 'report.approve'
  | 'report.publish'
  | 'report.schedule'
  | 'intel.view'
  | 'intel.review'
  | 'intel.govern'
  | 'auto.view'
  | 'auto.admin'
  | 'auto.approve'
  | 'int.view'
  | 'int.admin'
  | 'int.steward'
  | 'admin.view'
  | 'admin.manage'
  | 'access.approve'
  | 'audit.view'
  | 'audit.export'
  | 'inv.view'
  | 'inv.stores'
  | 'inv.approve'
  | 'inv.disposition'
  | 'inv.procure.decide'
  | 'wo.close'
  | 'wo.cancel';

const PERMS: Record<Permission, RoleId[]> = {
  'briefing.generate': ['ops_manager', 'maint_manager', 'supervisor', 'planner'],
  'exception.acknowledge': ['ops_manager', 'maint_manager', 'supervisor', 'planner', 'storekeeper', 'quality'],
  'exception.assignOwner': ['ops_manager', 'maint_manager', 'supervisor'],
  'exception.dismiss': ['ops_manager', 'maint_manager', 'supervisor'],
  'followup.request': ['ops_manager', 'maint_manager', 'supervisor', 'planner', 'storekeeper', 'quality'],
  'notify.escalate': ['ops_manager', 'maint_manager', 'supervisor'],
  'wo.createDraft': ['maint_manager', 'supervisor'],
  'wo.createPmDraft': ['maint_manager', 'supervisor', 'planner'],
  'assignment.propose': ['maint_manager', 'supervisor', 'planner'],
  'assignment.approve': ['maint_manager', 'supervisor'],
  'equipment.release': ['quality'],
  'fleet.replay': ['ops_manager', 'maint_manager', 'supervisor', 'admin'],
  'demo.reset': ['admin', 'ops_manager', 'maint_manager', 'supervisor'],
  'metrics.read': ['ops_manager', 'maint_manager', 'supervisor', 'planner', 'storekeeper', 'quality', 'admin'],
  'records.read': ['ops_manager', 'maint_manager', 'supervisor', 'planner', 'storekeeper', 'quality', 'admin', 'technician'],
  'knowledge.read': ['ops_manager', 'maint_manager', 'supervisor', 'planner', 'storekeeper', 'quality', 'admin', 'technician'],
  // M02 equipment governance
  'asset.register': ['maint_manager', 'supervisor'],
  'asset.activate': ['maint_manager'],
  'asset.edit': ['maint_manager', 'supervisor'],
  'asset.editIdentity': ['maint_manager'],
  'asset.transfer.propose': ['ops_manager', 'maint_manager', 'supervisor'],
  'asset.transfer.approve': ['ops_manager', 'maint_manager'],
  'asset.archive': ['maint_manager'],
  'meter.submit': ['maint_manager', 'supervisor', 'planner', 'technician'],
  'meter.review': ['maint_manager'],
  'document.submit': ['maint_manager', 'supervisor', 'quality', 'admin'],
  'document.review': ['maint_manager', 'quality'],
  'import.preview': ['ops_manager', 'maint_manager', 'admin'],
  'import.commit': ['maint_manager', 'admin'],
  'mapping.confirm': ['maint_manager', 'admin'],
  'observation.record': ['technician', 'supervisor', 'maint_manager'],
  'asset.lookup': ['ops_manager', 'maint_manager', 'supervisor', 'planner', 'technician', 'storekeeper', 'quality', 'admin'],
  // M03 breakdowns and corrective maintenance
  'incident.report': ['ops_manager', 'maint_manager', 'supervisor', 'planner', 'technician', 'storekeeper', 'quality', 'customer'],
  'incident.acknowledge': ['ops_manager', 'maint_manager', 'supervisor', 'planner'],
  'incident.triage': ['maint_manager', 'supervisor'],
  'incident.assign': ['ops_manager', 'maint_manager', 'supervisor'],
  'incident.close': ['maint_manager', 'supervisor'],
  'incident.note': ['ops_manager', 'maint_manager', 'supervisor', 'planner', 'technician', 'quality'],
  'customer.communicate': ['ops_manager', 'maint_manager', 'supervisor'],
  // M04 preventive maintenance
  'pm.read': ['ops_manager', 'maint_manager', 'supervisor', 'planner', 'technician', 'storekeeper', 'quality', 'admin'],
  'pm.policy.draft': ['maint_manager', 'planner'],
  'pm.policy.approve': ['maint_manager'],
  'pm.enroll': ['maint_manager'],
  'pm.enroll.propose': ['planner', 'supervisor'],
  'pm.acknowledge': ['ops_manager', 'maint_manager', 'supervisor', 'planner'],
  'pm.deferral.request': ['maint_manager', 'supervisor', 'planner'],
  'pm.completion.record': ['maint_manager', 'quality'],
  'pm.evaluate': ['ops_manager', 'maint_manager', 'supervisor', 'planner', 'admin'],
  // M05 work order management (technicians are further limited to their own assigned jobs)
  'wo.read': ['ops_manager', 'maint_manager', 'supervisor', 'planner', 'technician', 'storekeeper', 'quality'],
  'wo.triage': ['maint_manager', 'supervisor', 'planner'],
  'wo.assign': ['maint_manager', 'supervisor'],
  'wo.execute': ['technician', 'supervisor'],
  'wo.hold': ['technician', 'supervisor', 'maint_manager'],
  'wo.parts.request': ['technician', 'supervisor', 'planner', 'maint_manager'],
  'wo.review.correct': ['quality', 'supervisor', 'maint_manager'],
  // M08: role permission is necessary but never sufficient; accept/release also need a valid scoped authority record.
  'quality.view': ['ops_manager', 'maint_manager', 'supervisor', 'planner', 'quality', 'admin'],
  'quality.inspect': ['technician', 'quality', 'supervisor'],
  'quality.assign': ['quality', 'supervisor', 'maint_manager'],
  'quality.accept': ['quality', 'supervisor'],
  'quality.release': ['quality', 'supervisor', 'maint_manager'],
  'quality.hold': ['ops_manager', 'maint_manager', 'supervisor', 'quality'],
  'quality.admin': ['admin', 'maint_manager', 'quality'],
  // M09: stores post movements; approvals additionally need a delegated InvAuthority record (segregation of duties).
  'inv.view': ['ops_manager', 'maint_manager', 'supervisor', 'planner', 'storekeeper', 'quality'],
  'inv.stores': ['storekeeper'],
  'inv.approve': ['maint_manager', 'supervisor'],
  'inv.disposition': ['quality', 'maint_manager'],
  'inv.procure.decide': ['maint_manager', 'supervisor'],
  'wo.close': ['supervisor', 'maint_manager'],
  'wo.cancel': ['supervisor', 'maint_manager'],
  // M06 planning and scheduling (technicians see and acknowledge only their own slots)
  'plan.read': ['ops_manager', 'maint_manager', 'supervisor', 'planner', 'technician', 'admin'],
  'plan.propose': ['planner', 'supervisor', 'maint_manager'],
  'plan.publish': ['supervisor', 'maint_manager'],
  'roster.request': ['technician', 'supervisor', 'planner', 'maint_manager'],
  'roster.approve': ['supervisor', 'maint_manager'],
  'schedule.ack': ['technician'],
  'mobile.use': ['ops_manager', 'maint_manager', 'supervisor', 'planner', 'technician', 'storekeeper', 'quality', 'customer'],
  'customer.portal': ['customer'],
  // M10: internal customer and service-commitment management (never customers or technicians)
  'cust.view': ['ops_manager', 'maint_manager', 'supervisor', 'planner'],
  'cust.manage': ['ops_manager', 'maint_manager', 'supervisor'],
  'cust.agreement': ['ops_manager', 'maint_manager'],
  'cust.commit': ['ops_manager', 'maint_manager', 'supervisor'],
  'cust.comm': ['ops_manager', 'maint_manager', 'supervisor'],
  'portal.publish': ['ops_manager', 'maint_manager', 'quality'],
  // M12: fleet coordinator duties map to ops manager (all sites) and site supervisors (own sites); planners read; field roles hand over/return
  'rental.view': ['ops_manager', 'maint_manager', 'supervisor', 'planner', 'quality', 'technician'],
  'rental.demand': ['ops_manager', 'supervisor', 'planner', 'customer'],
  'rental.allocate': ['ops_manager', 'supervisor'],
  'rental.field': ['ops_manager', 'supervisor', 'technician'],
  'rental.review': ['maint_manager', 'supervisor', 'quality'],
  // M13: reporting. Row access still comes from site scope and each metric's own permission; approval/publication are delegated managers.
  'report.view': ['ops_manager', 'maint_manager', 'supervisor', 'planner', 'storekeeper', 'quality', 'admin'],
  'report.build': ['ops_manager', 'maint_manager', 'supervisor', 'planner', 'storekeeper', 'quality', 'admin'],
  'report.approve': ['ops_manager', 'maint_manager'],
  'report.publish': ['ops_manager', 'maint_manager'],
  'report.schedule': ['ops_manager', 'maint_manager', 'admin'],
  // M15: intelligence signals are advisory. Technicians see only assets on their own assigned jobs (signalVisible).
  'intel.view': ['ops_manager', 'maint_manager', 'supervisor', 'planner', 'quality', 'technician', 'admin'],
  'intel.review': ['ops_manager', 'maint_manager', 'supervisor'],
  'intel.govern': ['maint_manager', 'admin'],
  // M16: admins manage drafts and pauses; domain owners approve versions (never their own draft).
  'auto.view': ['ops_manager', 'maint_manager', 'supervisor', 'planner', 'storekeeper', 'quality', 'admin'],
  'auto.admin': ['maint_manager', 'admin'],
  'auto.approve': ['ops_manager', 'maint_manager'],
  // M17: integration admins configure and sync; source/domain owners (data stewards) map and reconcile; supervisors see scoped freshness.
  'int.view': ['ops_manager', 'maint_manager', 'supervisor', 'admin'],
  'int.admin': ['admin'],
  'int.steward': ['maint_manager', 'admin'],
  // M18: security admin drafts and revokes; an executive (not the drafter) approves grants; auditors read audit only.
  'admin.view': ['ops_manager', 'admin', 'auditor'],
  'admin.manage': ['admin'],
  'access.approve': ['ops_manager', 'maint_manager'],
  'audit.view': ['ops_manager', 'admin', 'auditor'],
  'audit.export': ['admin', 'auditor'],
};

/** Only these permissions can be added by an approved role change; technical, commercial and admin authority never can. */
export const GRANTABLE: Permission[] = ['metrics.read', 'records.read', 'knowledge.read', 'pm.read', 'wo.read', 'plan.read', 'inv.view', 'quality.view', 'cust.view', 'rental.view', 'report.view', 'report.build', 'intel.view', 'auto.view', 'int.view', 'briefing.generate', 'exception.acknowledge', 'followup.request', 'observation.record', 'incident.report', 'incident.note', 'asset.lookup'];
let overrides: { add: Set<string>; remove: Set<string> } = { add: new Set(), remove: new Set() };
/** M18: approved role changes, applied from the store after every load and commit. */
export function setRoleOverrides(changes: { role: RoleId; perm: string; op: 'add' | 'remove'; status: string }[] = []) {
  const live = changes.filter((c) => c.status === 'Active');
  overrides = { add: new Set(live.filter((c) => c.op === 'add' && (GRANTABLE as string[]).includes(c.perm)).map((c) => `${c.role}:${c.perm}`)), remove: new Set(live.filter((c) => c.op === 'remove').map((c) => `${c.role}:${c.perm}`)) };
}
export function can(role: RoleId, perm: Permission): boolean {
  const k = `${role}:${perm}`;
  if (overrides.remove.has(k)) return false;
  return overrides.add.has(k) || (PERMS[perm]?.includes(role) ?? false);
}
export const PERM_LIST = () => Object.keys(PERMS) as Permission[];
/** Account is usable only when it exists in the store and is Active (missing status = Active for seeded accounts). */
export function activeAccount(db: DB, userId: ID) {
  const u = db.users.find((x) => x.id === userId);
  return !!u && (u.status ?? 'Active') === 'Active';
}
export function rolesWith(perm: Permission): RoleId[] {
  return PERMS[perm];
}
export function canAccessModule(role: RoleId, m: ModuleId) {
  return MODULE_ACCESS[role].includes(m);
}

/** Base membership scope plus approved, currently effective scope grants (M18). Suspended or revoked accounts have none. */
export function siteScope(user: User, db: DB): ID[] {
  if (db.users.some((u) => u.id === user.id) && !activeAccount(db, user.id)) return [];
  const base = user.siteScope === 'all' ? db.sites.map((s) => s.id) : user.siteScope;
  const at = nowMs();
  const extra = (db.scopeGrants ?? []).filter((g) => g.userId === user.id && g.status === 'Active' && ms(g.from) <= at && (!g.to || ms(g.to) > at)).map((g) => g.siteId);
  return extra.length ? [...new Set([...base, ...extra])] : base;
}
export function inScope(user: User, db: DB, siteId: ID) {
  return siteScope(user, db).includes(siteId);
}

export class PermissionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PermissionError';
  }
}
export function assertCan(user: User, perm: Permission) {
  if (!can(user.role, perm)) {
    throw new PermissionError(`${ROLES[user.role].label} is not permitted to perform "${perm}". Allowed: ${rolesWith(perm).map((r) => ROLES[r].label).join(', ')}.`);
  }
}
export function assertSite(user: User, db: DB, siteId: ID) {
  if (!inScope(user, db, siteId)) {
    const s = db.sites.find((x) => x.id === siteId);
    throw new PermissionError(`${user.name} is scoped to ${siteScope(user, db).join(', ')} and cannot act on ${s?.name ?? siteId}.`);
  }
}
