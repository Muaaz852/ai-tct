/**
 * M18 administration services. Grants (scope, role change, release authority, configuration) are
 * drafted by a security admin and take effect only when a different, eligible person approves the
 * exact request against its current base version. Revocations take effect immediately. Audit is
 * append-only and hash-chained; backup is a local synthetic snapshot with an isolated restore check;
 * demo reset runs only in the synthetic environment with explicit confirmation.
 */
import { DAY, nowISO, nowMs } from '../domain/clock';
import { fingerprint } from '../domain/knowledge';
import { activeAccount, can, GRANTABLE, PERM_LIST, ROLES, siteScope, type Permission } from '../domain/rbac';
import type { AccessKind, AccessRequest, AuditEntry, DB, ID, RoleId, User } from '../domain/types';
import { nextId, store } from '../data/store';
import { isOpen } from '../domain/workflow';
import { ActionError } from './errors';

const need = (user: User, perm: Permission) => { const db = store.get(); if (db.users.some((u) => u.id === user.id) && !activeAccount(db, user.id)) throw new ActionError('unauthorized', 'This account is suspended or revoked.'); if (!can(user.role, perm)) throw new ActionError('unauthorized', `${ROLES[user.role].label} cannot do this (${perm}).`); };
const uiOnly = (via: AuditEntry['via']) => { if (via !== 'UI') throw new ActionError('unauthorized', 'Access and policy decisions need a signed-in person in the app; an agent or tool cannot make them.'); };
const CONFIG_RULES: Record<string, { type: 'number' | 'string'; min?: number; max?: number; owner: RoleId }> = {
  'fleet.staleThresholdHours': { type: 'number', min: 1, max: 168, owner: 'maint_manager' },
  'audit.exportMaxRows': { type: 'number', min: 10, max: 5000, owner: 'admin' },
  'ui.timezone': { type: 'string', owner: 'admin' },
};
export const configValue = (db: DB, key: string) => db.configVersions.find((c) => c.key === key && c.state === 'Active')?.value;
const baseVersion = (db: DB, kind: AccessKind, p: Record<string, unknown>) =>
  kind === 'scope_grant' ? `${p.userId}:${db.scopeGrants.filter((g) => g.userId === p.userId).length}`
    : kind === 'role_change' ? `${p.role}:${p.perm}:${db.roleChanges.filter((c) => c.role === p.role).length}`
      : kind === 'authority_grant' ? `${p.userId}:${db.authorities.filter((a) => a.userId === p.userId).length}`
        : `${p.key}@${db.configVersions.find((c) => c.key === p.key && c.state === 'Active')?.version}`;

/** Validate a proposed grant. Returns problems; an empty list means it can be submitted for approval. */
export function validateAccess(db: DB, user: User, kind: AccessKind, p: Record<string, unknown>): string[] {
  const errs: string[] = [];
  const target = typeof p.userId === 'string' ? db.users.find((u) => u.id === p.userId) : undefined;
  if (kind === 'scope_grant' || kind === 'authority_grant') {
    if (!target) errs.push('Choose an existing account. Contacts or IDs typed in do not create access.');
    else if (!activeAccount(db, target.id)) errs.push(`${target.name} is not active.`);
    if (target?.id === user.id) errs.push('You cannot grant access to yourself.');
    if (target?.role === 'customer') errs.push('Customer access is managed through verified M11 memberships, not internal scope grants.');
    const days = Number(p.days);
    if (!(days >= 1 && days <= 90)) errs.push('Effective period must be 1–90 days.');
  }
  if (kind === 'scope_grant') {
    if (!db.sites.some((s) => s.id === p.siteId)) errs.push('Choose a valid site.');
    else if (target && siteScope(target, db).includes(String(p.siteId))) errs.push(`${target.name} already has ${p.siteId}.`);
  }
  if (kind === 'authority_grant') {
    if (target && target.role !== 'quality') errs.push(`Release or inspection authority needs a verified quality qualification; ${ROLES[target.role].label} is not eligible. Admin or supervisor titles never imply technical authority.`);
    if (!['Inspector', 'Release'].includes(String(p.kind))) errs.push('Authority type must be Inspector or Release.');
    if (String(p.evidence ?? '').trim().length < 4) errs.push('Record the qualification reference (synthetic in the demo).');
    if (!Array.isArray(p.siteIds) || !(p.siteIds as string[]).length) errs.push('Choose at least one site.');
  }
  if (kind === 'role_change') {
    const role = p.role as RoleId; const perm = String(p.perm);
    if (!ROLES[role]) errs.push('Choose a valid role.');
    if (!(PERM_LIST() as string[]).includes(perm)) errs.push('Choose a valid permission.');
    if (role === user.role) errs.push('You cannot change permissions of your own role.');
    if (p.op === 'add' && !(GRANTABLE as string[]).includes(perm)) errs.push(`${perm} is protected (technical, commercial or administrative authority). It cannot be added by a role change.`);
    if (p.op === 'add' && ROLES[role] && can(role, perm as Permission)) errs.push(`${ROLES[role].label} already has ${perm}.`);
    if (p.op === 'remove' && ROLES[role] && !can(role, perm as Permission)) errs.push(`${ROLES[role].label} does not have ${perm}.`);
    if (role === 'customer') errs.push('Customer permissions are fixed to the M11 projection.');
  }
  if (kind === 'config_change') {
    const rule = CONFIG_RULES[String(p.key)];
    if (!rule) errs.push('Unknown or protected configuration key.');
    else if (rule.type === 'number' && !(Number(p.value) >= (rule.min ?? -Infinity) && Number(p.value) <= (rule.max ?? Infinity))) errs.push(`Value must be a number from ${rule.min} to ${rule.max}.`);
    else if (String(p.value) === String(configValue(db, String(p.key)))) errs.push('Value is unchanged.');
  }
  return errs;
}

/** A security admin drafts a grant. It has no effect until a different eligible person approves it. */
export function draftAccess(user: User, kind: AccessKind, payload: Record<string, unknown>, reason: string, via: AuditEntry['via'] = 'UI'): AccessRequest {
  need(user, 'admin.manage'); uiOnly(via);
  if (reason.trim().length < 5) throw new ActionError('validation', 'Give a reason for the request.');
  const db = store.get();
  const errs = validateAccess(db, user, kind, payload);
  if (errs.length) throw new ActionError('validation', errs.join(' '));
  const owner = kind === 'config_change' ? CONFIG_RULES[String(payload.key)].owner : undefined;
  const requiredRole: RoleId[] = kind === 'config_change' ? (owner === 'admin' ? ['ops_manager'] : [owner!]) : ['ops_manager', 'maint_manager'];
  const tgt = db.users.find((u) => u.id === payload.userId);
  const summary = kind === 'scope_grant' ? `Grant ${payload.siteId} to ${tgt?.name} for ${payload.days} days`
    : kind === 'authority_grant' ? `${payload.kind} authority for ${tgt?.name} at ${(payload.siteIds as string[]).join(', ')} for ${payload.days} days (ref ${payload.evidence})`
      : kind === 'role_change' ? `${payload.op === 'add' ? 'Add' : 'Remove'} ${payload.perm} ${payload.op === 'add' ? 'to' : 'from'} ${ROLES[payload.role as RoleId].label}`
        : `Set ${payload.key} to ${payload.value} (now ${configValue(db, String(payload.key))})`;
  return store.meta(user, via, (d, audit) => {
    const r: AccessRequest = { id: nextId(d, 'ACR'), kind, summary, payload, status: 'Pending', draftedBy: user.id, requiredRole, reason, createdAt: nowISO(), baseVersion: baseVersion(d, kind, payload) };
    d.accessRequests.push(r);
    audit({ action: 'Access request drafted', entity: 'accessRequest', entityId: r.id, detail: `${summary}. ${reason}`, outcome: 'success' });
    return r;
  });
}

/** An eligible approver (never the drafter) decides; approval revalidates against the base version and applies atomically. */
export function decideAccess(user: User, id: ID, decision: 'approve' | 'reject', note: string, via: AuditEntry['via'] = 'UI'): AccessRequest {
  uiOnly(via);
  const db = store.get();
  const r = db.accessRequests.find((x) => x.id === id);
  if (!r) throw new ActionError('not_found', `Request ${id} not found.`);
  if (r.status !== 'Pending') throw new ActionError('duplicate_action', `${id} is already ${r.status.toLowerCase()}; it is decided once.`);
  if (r.draftedBy === user.id) throw new ActionError('unauthorized', 'The person who drafted a request cannot approve it.');
  if (!r.requiredRole.includes(user.role)) throw new ActionError('unauthorized', `This request needs ${r.requiredRole.map((x) => ROLES[x].label).join(' or ')}.`);
  if (decision === 'reject' && note.trim().length < 5) throw new ActionError('validation', 'Give a reason for rejecting.');
  if (decision === 'approve' && baseVersion(db, r.kind, r.payload) !== r.baseVersion) {
    store.meta(user, via, (d, audit) => { const x = d.accessRequests.find((y) => y.id === id)!; x.status = 'Conflict'; x.decidedBy = user.id; x.decidedAt = nowISO(); audit({ action: 'Access request conflict', entity: 'accessRequest', entityId: id, detail: 'Underlying access changed since drafting; redraft.', outcome: 'rejected' }); });
    throw new ActionError('stale_snapshot', 'Access changed since this request was drafted. Nothing was applied; redraft it.');
  }
  if (decision === 'approve') { const errs = validateAccess(db, db.users.find((u) => u.id === r.draftedBy) ?? user, r.kind, r.payload); if (errs.length) throw new ActionError('validation', errs.join(' ')); }
  return store.transact(user, via, (d, audit) => {
    const x = d.accessRequests.find((y) => y.id === id)!;
    Object.assign(x, { status: decision === 'approve' ? 'Approved' : 'Rejected', decidedBy: user.id, decidedAt: nowISO(), decision: note });
    if (decision === 'approve') {
      const p = x.payload; const now = nowMs();
      if (x.kind === 'scope_grant') { const g = { id: nextId(d, 'SG'), userId: String(p.userId), siteId: String(p.siteId), from: nowISO(), to: new Date(now + Number(p.days) * DAY).toISOString(), issuedBy: x.draftedBy, approvedBy: user.id, reason: x.reason, status: 'Active' as const }; d.scopeGrants.push(g); x.receipt = g.id; }
      if (x.kind === 'role_change') { const c = { id: nextId(d, 'RCH'), role: p.role as RoleId, perm: String(p.perm), op: p.op as 'add' | 'remove', status: 'Active' as const, draftedBy: x.draftedBy, approvedBy: user.id, at: nowISO(), version: d.roleChanges.length + 1 }; d.roleChanges.push(c); x.receipt = c.id; }
      if (x.kind === 'authority_grant') { const aid = `AUTH-${String(d.authorities.length + 1).padStart(3, '0')}`; d.authorities.push({ id: aid, userId: String(p.userId), kind: p.kind as 'Release', siteIds: p.siteIds as string[], typeIds: ['ALL'], issuedBy: `${user.name} (ref ${p.evidence})`, validFrom: nowISO(), expiresAt: new Date(now + Number(p.days) * DAY).toISOString(), synthetic: true }); x.receipt = aid; }
      if (x.kind === 'config_change') {
        const cur = d.configVersions.find((c) => c.key === p.key && c.state === 'Active')!;
        cur.state = 'Superseded';
        const v = { id: nextId(d, 'CFG'), key: cur.key, value: CONFIG_RULES[cur.key].type === 'number' ? Number(p.value) : String(p.value), version: cur.version + 1, state: 'Active' as const, owner: cur.owner, reason: x.reason, draftedBy: x.draftedBy, approvedBy: user.id, at: nowISO() };
        d.configVersions.push(v); x.receipt = v.id;
        if (cur.key === 'fleet.staleThresholdHours') d.integrations.find((i) => i.id === 'INT-FLEET')!.staleThresholdHours = Number(p.value);
      }
    }
    audit({ action: `Access request ${decision === 'approve' ? 'approved' : 'rejected'}`, entity: 'accessRequest', entityId: id, detail: `${x.summary}${x.receipt ? ` → ${x.receipt}` : ''}. ${note}`, outcome: 'success' });
    return x;
  });
}

/** Suspend, revoke or restore an account. Suspension cancels the account's open previews and pending drafts. */
export function setAccountStatus(user: User, userId: ID, status: 'Active' | 'Suspended' | 'Revoked', reason: string, via: AuditEntry['via'] = 'UI') {
  need(user, 'admin.manage'); uiOnly(via);
  if (userId === user.id) throw new ActionError('validation', 'You cannot change your own account status.');
  if (reason.trim().length < 5) throw new ActionError('validation', 'Give a reason.');
  return store.meta(user, via, (d, audit) => {
    const u = d.users.find((x) => x.id === userId);
    if (!u) throw new ActionError('not_found', `Account ${userId} not found.`);
    if (u.status === 'Revoked' && status === 'Active') throw new ActionError('validation', 'A revoked account cannot be restored; create and verify a new account.');
    const before = u.status ?? 'Active'; u.status = status;
    let cancelled = 0;
    if (status !== 'Active') {
      for (const p of d.previews.filter((x) => x.createdBy === userId && x.status === 'Open')) { p.status = 'Cancelled'; cancelled++; }
      for (const r of d.accessRequests.filter((x) => x.draftedBy === userId && x.status === 'Pending')) { r.status = 'Rejected'; r.decision = 'Drafter account suspended'; cancelled++; }
    }
    audit({ action: `Account ${status.toLowerCase()}`, entity: 'user', entityId: userId, detail: `${reason}${cancelled ? ` · ${cancelled} open preview(s)/request(s) cancelled` : ''}`, before, after: status, outcome: 'success' });
    return u;
  });
}

export function revokeScopeGrant(user: User, id: ID, reason: string, via: AuditEntry['via'] = 'UI') {
  need(user, 'admin.manage'); uiOnly(via);
  if (reason.trim().length < 5) throw new ActionError('validation', 'Give a reason.');
  return store.meta(user, via, (d, audit) => {
    const g = d.scopeGrants.find((x) => x.id === id);
    if (!g || g.status !== 'Active') throw new ActionError('validation', `${id} is not an active grant.`);
    g.status = 'Revoked'; g.revokedAt = nowISO();
    for (const p of d.previews.filter((x) => x.createdBy === g.userId && x.status === 'Open')) p.status = 'Cancelled'; // scope is rechecked on the next call
    audit({ action: 'Scope grant revoked', entity: 'user', entityId: g.userId, detail: `${g.id} ${g.siteId}: ${reason}`, outcome: 'success' });
    return g;
  });
}
export function revokeAuthority(user: User, id: ID, reason: string, via: AuditEntry['via'] = 'UI') {
  need(user, 'admin.manage'); uiOnly(via);
  if (reason.trim().length < 5) throw new ActionError('validation', 'Give a reason.');
  return store.transact(user, via, (d, audit) => {
    const a = d.authorities.find((x) => x.id === id);
    if (!a || a.revokedAt) throw new ActionError('validation', `${id} is not an active authority.`);
    a.revokedAt = nowISO();
    audit({ action: 'Release authority revoked', entity: 'user', entityId: a.userId, detail: `${a.id} (${a.kind}): ${reason}`, outcome: 'success' });
    return a;
  });
}
export function rollbackRoleChange(user: User, id: ID, reason: string, via: AuditEntry['via'] = 'UI') {
  need(user, 'admin.manage'); uiOnly(via);
  if (reason.trim().length < 5) throw new ActionError('validation', 'Give a reason.');
  return store.meta(user, via, (d, audit) => {
    const c = d.roleChanges.find((x) => x.id === id);
    if (!c || c.status !== 'Active') throw new ActionError('validation', `${id} is not active.`);
    c.status = 'Rolled back';
    audit({ action: 'Role change rolled back', entity: 'config', entityId: id, detail: `${c.role} ${c.op} ${c.perm}: ${reason}`, outcome: 'success' });
    return c;
  });
}

/** Effective rights computed by the same backend checks the services use. */
export function effectiveAccess(db: DB, userId: ID) {
  const u = db.users.find((x) => x.id === userId);
  if (!u) throw new ActionError('not_found', `Account ${userId} not found.`);
  const at = nowMs();
  return {
    userId: u.id, name: u.name, role: ROLES[u.role].label, status: u.status ?? 'Active', authSource: u.authSource,
    sites: siteScope(u, db), grants: db.scopeGrants.filter((g) => g.userId === u.id && g.status === 'Active'),
    permissions: PERM_LIST().filter((p) => activeAccount(db, u.id) && can(u.role, p)),
    authorities: db.authorities.filter((a) => a.userId === u.id).map((a) => ({ id: a.id, kind: a.kind, sites: a.siteIds, state: a.revokedAt ? 'Revoked' : Date.parse(a.expiresAt) < at ? 'Expired' : Date.parse(a.validFrom) > at ? 'Not yet effective' : 'Active' })),
  };
}

/** Verify the append-only hash chain. Entries written before the chain existed are reported, not hidden. */
export function verifyAuditChain(db: DB) {
  const first = db.audit.findIndex((e) => e.hash);
  if (first < 0) return { ok: true, checked: 0, unchained: db.audit.length, note: 'No chained entries yet.' };
  let prev = db.audit[first].prevHash;
  for (let i = first; i < db.audit.length; i++) {
    const e = db.audit[i];
    if (!e.hash || e.prevHash !== prev || fingerprint(JSON.stringify({ ...e, hash: undefined })) !== e.hash) return { ok: false, checked: i - first, unchained: first, brokenAt: e.id, note: `Chain broken at ${e.id}: the entry or its predecessor was changed or removed.` };
    prev = e.hash;
  }
  return { ok: true, checked: db.audit.length - first, unchained: first, note: `${db.audit.length - first} entries verified in order; ${first} seed entries predate the chain.` };
}

const SECRETISH = /(password|secret|token|api[_-]?key)\s*[:=]\s*\S+/gi;
const redact = (s: string) => s.replace(SECRETISH, '$1=[redacted]');
/** Scoped audit export with a query trace. Auditors and admins only; capped by the approved export limit. */
export function exportAudit(user: User, f: { entity?: string; actor?: string; text?: string } = {}) {
  need(user, 'audit.export');
  const db = store.get();
  const max = Number(configValue(db, 'audit.exportMaxRows') ?? 500);
  const rows = db.audit.filter((e) => (!f.entity || e.entity === f.entity) && (!f.actor || e.actorUserId === f.actor) && (!f.text || `${e.action} ${e.detail} ${e.entityId}`.toLowerCase().includes(f.text.toLowerCase()))).slice(-max);
  const csv = ['id,at,actor,role,via,action,entity,entityId,outcome,detail,hash', ...rows.map((e) => [e.id, e.at, e.actorUserId, e.actorRole, e.via, e.action, e.entity, e.entityId, e.outcome ?? '', redact(e.detail), e.hash ?? ''].map((v) => `"${String(v).replace(/"/g, '""')}"`).join(','))].join('\n');
  store.meta(user, 'UI', (_d, audit) => audit({ action: 'Audit export', entity: 'system', entityId: 'audit', detail: `${rows.length} rows (limit ${max}); filters ${JSON.stringify(f)}`, outcome: 'success' }));
  return { rows: rows.length, csv, trace: { filters: f, limit: max, exportedAt: nowISO() } };
}

/** Denied or refused attempts across the audit log and MCP gateway (redacted to action and outcome). */
export function securityEvents(db: DB) {
  return [
    ...db.mcpLog.filter((m) => m.outcome === 'denied').map((m) => ({ at: m.at, actor: m.actorUserId, source: 'MCP', what: `${m.tool}: ${m.resultSummary}` })),
    ...db.audit.filter((e) => e.outcome === 'rejected').map((e) => ({ at: e.at, actor: e.actorUserId, source: e.via, what: `${e.action} (${e.entity} ${e.entityId})` })),
  ].sort((a, b) => b.at.localeCompare(a.at));
}
/** Deterministic, advisory pattern check: three or more denials by one actor. Never locks an account by itself. */
export function scanSecurity(user: User) {
  need(user, 'admin.manage');
  const db = store.get();
  const by = new Map<string, string[]>();
  for (const e of securityEvents(db)) by.set(e.actor, [...(by.get(e.actor) ?? []), `${e.at.slice(0, 16)} ${e.source} ${e.what}`]);
  return store.meta(user, 'UI', (d, audit) => {
    const made: string[] = [];
    for (const [actor, ev] of by) {
      if (ev.length < 3 || d.securityFlags.some((f) => f.actorUserId === actor && f.status === 'Open')) continue;
      const id = nextId(d, 'SEC');
      d.securityFlags.push({ id, actorUserId: actor, pattern: `${ev.length} denied or refused attempts`, evidence: ev.slice(0, 6), severity: ev.length >= 6 ? 'Medium' : 'Low', status: 'Open', createdAt: nowISO(), advisory: true });
      made.push(id);
    }
    audit({ action: 'Security pattern scan', entity: 'system', entityId: 'security', detail: made.length ? `Advisory flags ${made.join(', ')}` : 'No new patterns', outcome: 'success' });
    return made;
  });
}
export function closeSecurityFlag(user: User, id: ID, disposition: string) {
  need(user, 'admin.manage');
  if (disposition.trim().length < 5) throw new ActionError('validation', 'Record the disposition.');
  store.meta(user, 'UI', (d, audit) => { const f = d.securityFlags.find((x) => x.id === id); if (!f || f.status !== 'Open') throw new ActionError('validation', `${id} is not open.`); f.status = 'Closed'; f.disposition = disposition; audit({ action: 'Security flag closed', entity: 'system', entityId: id, detail: disposition, outcome: 'success' }); });
}

const COUNTED = ['assets', 'workOrders', 'faults', 'users', 'audit', 'sourceEvents', 'ruleRuns', 'meterObs'] as const;
const counts = (d: DB) => Object.fromEntries(COUNTED.map((k) => [k, (d[k] as unknown[]).length]));
/** Local synthetic snapshot plus an isolated restore check (parse, counts, audit chain). Not a production backup. */
export function snapshotAndVerify(user: User) {
  need(user, 'admin.manage');
  const db = store.get();
  const json = JSON.stringify(db);
  const hash = fingerprint(json);
  let restoreCheck: 'Passed' | 'Failed' = 'Passed'; let restoreDetail = '';
  try {
    const copy = JSON.parse(json) as DB;
    const a = counts(db); const b = counts(copy);
    const diff = COUNTED.filter((k) => a[k] !== b[k]);
    const chainOk = verifyAuditChain(copy).ok;
    if (diff.length || !chainOk || fingerprint(JSON.stringify(copy)) !== hash) { restoreCheck = 'Failed'; restoreDetail = `Mismatch: ${diff.join(', ') || (chainOk ? 'hash' : 'audit chain')}`; }
    else restoreDetail = `Restored into an isolated in-memory copy: ${COUNTED.length} record sets match, hash matches, audit chain verified. Live data untouched.`;
  } catch (e) { restoreCheck = 'Failed'; restoreDetail = `Parse failed: ${(e as Error).message}`; }
  const run = store.meta(user, 'UI', (d, audit) => {
    const r = { id: nextId(d, 'BKP'), at: nowISO(), kind: 'Local synthetic snapshot' as const, sizeBytes: json.length, hash, counts: counts(db), restoreCheck, restoreDetail, actorUserId: user.id };
    d.backupRuns.push(r);
    audit({ action: `Snapshot restore check ${restoreCheck.toLowerCase()}`, entity: 'system', entityId: r.id, detail: restoreDetail, outcome: restoreCheck === 'Passed' ? 'success' : 'failed' });
    return r;
  });
  return { run, json };
}

export const BASELINE = { assets: 40, workOrders: 32, openWorkOrders: 25, activeIncidents: 3 };
/** Demo reset: synthetic environment only, typed confirmation, visible failure, baseline check after. History of resets survives. */
export function demoReset(user: User, confirmText: string) {
  need(user, 'demo.reset' as Permission);
  const db = store.get();
  const history = db.resetRuns;
  const record = (status: 'Failed' | 'Refused', detail: string) => { store.meta(user, 'UI', (d, audit) => { d.resetRuns.push({ id: `RST-${d.resetRuns.length + 1}`, at: nowISO(), actorUserId: user.id, status, detail }); audit({ action: `Demo reset ${status.toLowerCase()}`, entity: 'system', entityId: 'demo-reset', detail, outcome: 'rejected' }); }); throw new ActionError(status === 'Refused' ? 'unauthorized' : 'connector_unavailable', detail); };
  if (db.environment !== 'demo-synthetic') record('Refused', 'Reset is disabled outside the synthetic demo environment. Nothing changed.');
  if (confirmText !== 'RESET DEMO') throw new ActionError('validation', 'Type RESET DEMO to confirm.');
  if (db.demoFlags.failNextAction) { store.meta(user, 'System', (d) => { d.demoFlags.failNextAction = false; }); record('Failed', 'Reset failed before any change (simulated). The current data is intact; try again.'); }
  store.reset();
  const n = store.get();
  const base = { assets: n.assets.filter((a) => a.lifecycle === 'Active').length, workOrders: n.workOrders.length, openWorkOrders: n.workOrders.filter((w) => isOpen(w.status)).length, activeIncidents: n.faults.filter((f) => f.status === 'Open' || f.status === 'Linked to work order').length };
  const ok = (Object.keys(BASELINE) as (keyof typeof BASELINE)[]).every((k) => base[k] === BASELINE[k]);
  return store.meta(user, 'UI', (d, audit) => {
    d.resetRuns = [...history, { id: `RST-${history.length + 1}`, at: nowISO(), actorUserId: user.id, status: ok ? 'Succeeded' : 'Failed', detail: ok ? 'Synthetic baseline restored and verified.' : 'Reset ran but the baseline check did not match.', baseline: base }];
    audit({ action: 'Demo reset', entity: 'system', entityId: 'demo-reset', detail: `Baseline ${JSON.stringify(base)} ${ok ? 'matches' : 'does not match'} expected ${JSON.stringify(BASELINE)}`, outcome: ok ? 'success' : 'failed' });
    return { ok, baseline: base };
  });
}
