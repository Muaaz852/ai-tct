/**
 * M18 MCP tools: typed, scoped reads over effective permissions, audit, security activity, policy and
 * configuration versions, health, snapshot status and AI configuration, plus drafts. No tool grants
 * access, reads secrets, activates policy, restores, resets or dumps logs without scope.
 */
import { freshness } from '../domain/integrations';
import { can } from '../domain/rbac';
import { ActionError } from '../services/errors';
import { effectiveAccess, securityEvents, verifyAuditChain } from '../services/admin';
import type { ToolDef } from './mcp';

export const ADMIN_TOOLS: ToolDef[] = [
  { name: 'get_effective_permissions', mode: 'read', permission: 'records.read', input: 'user_id?', output: 'Status, sites (incl. grants), permissions and authorities', description: 'Yourself by default; others need admin.view.',
    run: (db, user, a: { userId?: string }) => { const id = String(a.userId ?? user.id).toUpperCase(); if (id !== user.id && !can(user.role, 'admin.view')) throw new ActionError('unauthorized', 'You can view your own access only.'); return effectiveAccess(db, id); }, summarize: (r) => `${r.permissions.length} permission(s), ${r.sites.length} site(s)` },
  { name: 'list_audit_events', mode: 'read', permission: 'audit.view', input: 'entity?, actor?, text?, limit≤50', output: 'Matching audit entries (redacted detail)', description: 'Bounded query; no full dump.',
    run: (db, _u, a: { entity?: string; actor?: string; text?: string; limit?: number }) => db.audit.filter((e) => (!a.entity || e.entity === a.entity) && (!a.actor || e.actorUserId === a.actor) && (!a.text || `${e.action} ${e.detail}`.toLowerCase().includes(String(a.text).toLowerCase()))).slice(-Math.min(50, Number(a.limit ?? 20)))
      .map((e) => ({ id: e.id, at: e.at, actor: e.actorUserId, via: e.via, action: e.action, entity: e.entity, entityId: e.entityId, outcome: e.outcome ?? 'success' })), summarize: (r) => `${(r as unknown[]).length} entr(ies)` },
  { name: 'get_audit_trace', mode: 'read', permission: 'audit.view', input: 'entity_id', output: 'Ordered audit entries for one record with chain status', description: 'Correlates actions on a record.',
    run: (db, _u, a: { id: string }) => ({ entityId: a.id, chain: verifyAuditChain(db).ok ? 'verified' : 'broken', entries: db.audit.filter((e) => e.entityId === String(a.id).toUpperCase()).map((e) => ({ id: e.id, at: e.at, actor: e.actorUserId, action: e.action, outcome: e.outcome ?? 'success', before: e.before, after: e.after })) }), summarize: (r) => `${r.entries.length} entr(ies)` },
  { name: 'get_security_exceptions', mode: 'read', permission: 'admin.view', input: '—', output: 'Recent denials and advisory pattern flags', description: 'Advisory only; no accusation or lockout.',
    run: (db) => ({ denials: securityEvents(db).slice(0, 20), flags: db.securityFlags }), summarize: (r) => `${r.denials.length} denial(s), ${r.flags.length} flag(s)` },
  { name: 'get_policy_version', mode: 'read', permission: 'admin.view', input: 'key?', output: 'Active configuration versions and approved role changes', description: 'Versions with owner and approver.',
    run: (db, _u, a: { key?: string }) => ({ config: db.configVersions.filter((c) => c.state === 'Active' && (!a.key || c.key === a.key)), roleChanges: db.roleChanges.filter((c) => c.status === 'Active') }), summarize: (r) => `${r.config.length} config, ${r.roleChanges.length} role change(s)` },
  { name: 'get_system_health', mode: 'read', permission: 'admin.view', input: '—', output: 'Environment, connection freshness, automation queue and exceptions', description: 'Actual values only; no SLA claims.',
    run: (db) => ({ environment: db.environment, connections: db.integrations.map((c) => ({ id: c.id, mode: c.mode === 'Simulated' ? 'Mock' : 'Not connected', freshness: freshness(c).state })), automationQueued: db.triggerEvents.filter((e) => e.status === 'Queued').length, automationExceptions: db.autoExceptions.filter((x) => x.state !== 'Resolved').length, openReconciliation: db.reconCases.filter((r) => r.status === 'Open').length, auditChain: verifyAuditChain(db).ok ? 'verified' : 'broken' }), summarize: (r) => `${r.environment}` },
  { name: 'get_backup_run_status', mode: 'read', permission: 'admin.view', input: '—', output: 'Production backup state and last local snapshot check', description: 'Production backup is not configured.',
    run: (db) => ({ production: 'Not configured', lastSnapshot: db.backupRuns.at(-1) ? { id: db.backupRuns.at(-1)!.id, at: db.backupRuns.at(-1)!.at, restoreCheck: db.backupRuns.at(-1)!.restoreCheck } : null }), summarize: (r) => `production ${r.production}` },
  { name: 'get_ai_config_status', mode: 'read', permission: 'admin.view', input: '—', output: 'AI mode, retrieval, disabled tools, provider policy', description: 'No secrets; no fallback provider.',
    run: (db) => ({ mode: db.aiConfig?.mode ?? 'Deterministic demo', retrieval: db.aiConfig?.retrieval, externalProvider: 'None configured; no data leaves the demo', disabledTools: db.disabledTools }), summarize: (r) => r.mode },
  { name: 'draft_access_review', mode: 'read', permission: 'admin.view', input: 'user_id', output: 'Editable access review note', description: 'Draft only; grants nothing.',
    run: (db, _u, a: { userId: string }) => { const e = effectiveAccess(db, String(a.userId).toUpperCase()); return { draft: true, note: `Access review for ${e.name} (${e.role}, ${e.status}): sites ${e.sites.join(', ') || 'none'}; ${e.permissions.length} permissions; authorities ${e.authorities.map((x) => `${x.id} ${x.kind} ${x.state}`).join(', ') || 'none'}; grants ${e.grants.map((g) => `${g.siteId} until ${g.to?.slice(0, 10)}`).join(', ') || 'none'}. Confirm each item is still needed.` }; }, summarize: () => 'draft' },
  { name: 'draft_policy_change', mode: 'read', permission: 'admin.view', input: 'text', output: 'Typed draft or refusal', description: 'Never activates; protected rights are refused.',
    run: (_db, _u, a: { text: string }) => { const t = String(a.text ?? ''); if (/(all rights|full access|make me admin|grant me|release|approve|purchase|stock adjust)/i.test(t)) return { refused: 'Protected rights (technical, commercial, admin) cannot be granted by request. Ask an administrator to draft a scoped access request for independent approval.' }; return { draft: true, note: `Proposed change for review: ${t}. A security admin drafts it in Administration; a different approver decides.` }; }, summarize: (r) => ('refused' in r ? 'refused' : 'draft') },
];
