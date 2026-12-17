/**
 * M17 MCP gateway tools: scoped read and draft tools over connections, sync runs, source events,
 * mappings and the tool registry itself. No tool returns credentials, raw payloads of other scopes,
 * or performs mapping approval, reconciliation, write-back or connection changes.
 */
import { freshness, sourceVisible } from '../domain/integrations';
import { can } from '../domain/rbac';
import type { DB } from '../domain/types';
import { ActionError } from '../services/errors';
import { toolCatalog, type ToolDef } from './mcp';

const live = (db: DB, id: string) => {
  const c = db.integrations.find((x) => x.id === String(id ?? 'INT-FLEET').toUpperCase());
  if (!c) throw new ActionError('not_found', `Connection ${id} not found.`);
  if (c.state === 'Revoked') throw new ActionError('unauthorized', `${c.id} is revoked; integration data access is closed.`);
  return c;
};
/** Public view of a connection: references and status only, never secret material. */
const view = (c: ReturnType<typeof live>) => ({ id: c.id, name: c.name, kind: c.kind, mode: c.mode === 'Simulated' ? 'Mock' : 'Not connected', state: c.state, health: c.health, writeBack: c.writeBack, schema: c.schemaVersion, capabilities: c.capabilities, credential: c.credentialRef ? 'reference held in secret store (value never shown)' : 'none', freshness: freshness(c), note: c.note });

export const INTEGRATION_TOOLS: ToolDef[] = [
  { name: 'get_connection_health', mode: 'read', permission: 'int.view', input: 'connection_id?', output: 'Mode, state, health, capabilities and freshness; no secrets', description: 'Mock vs not connected is stated explicitly.',
    run: (db, _u, a: { id?: string }) => (a.id ? [view(live(db, a.id))] : db.integrations.filter((c) => c.state !== 'Revoked').map((c) => view(c))), summarize: (r) => `${(r as unknown[]).length} connection(s)` },
  { name: 'get_source_freshness', mode: 'read', permission: 'int.view', input: 'connection_id', output: 'Heartbeat, last received and last accepted ages and stale state', description: 'Stale data is a freshness warning, not an equipment verdict.',
    run: (db, _u, a: { id?: string }) => { const c = live(db, a.id ?? 'INT-FLEET'); return { id: c.id, ...freshness(c) }; }, summarize: (r) => r.state },
  { name: 'get_sync_run', mode: 'read', permission: 'int.view', input: 'run_id?', output: 'Counts, checkpoint, attempts and status', description: 'Latest run when no id is given.',
    run: (db, _u, a: { id?: string }) => { const r = a.id ? db.syncRuns.find((x) => x.id === String(a.id).toUpperCase()) : db.syncRuns.at(-1); if (!r) throw new ActionError('not_found', a.id ? `Sync run ${a.id} not found.` : 'No sync run yet.'); live(db, r.connectionId); return r; }, summarize: (r) => `${r.id} ${r.status}` },
  { name: 'list_failed_events', mode: 'read', permission: 'int.view', input: 'status?', output: 'Unmapped, quarantined, rejected or held events in scope, redacted', description: 'Raw payloads are not returned; only type, reference, status and reason.',
    run: (db, user, a: { status?: string }) => db.sourceEvents.filter((e) => ['Unmapped', 'Quarantined', 'Rejected', 'Held for review', 'Failed'].includes(e.status) && (!a.status || e.status === a.status) && sourceVisible(db, user, e.siteId))
      .map((e) => ({ id: e.id, connectionId: e.connectionId, externalId: e.externalId, type: e.type, status: e.status, reason: e.reason, receivedAt: e.receivedAt })), summarize: (r) => `${(r as unknown[]).length} event(s)` },
  { name: 'get_source_event', mode: 'read', permission: 'int.view', input: 'event_id', output: 'Hash, mapping version, normalized trace, outcome and domain refs', description: 'Scope checked before retrieval.',
    run: (db, user, a: { id: string }) => { const e = db.sourceEvents.find((x) => x.id === String(a.id).toUpperCase()); if (!e || !sourceVisible(db, user, e.siteId)) throw new ActionError('not_found', `Source event ${a.id} not found in your scope.`); live(db, e.connectionId); const { preview: _p, ...rest } = e; void _p; return rest; }, summarize: (r) => `${r.id} ${r.status}` },
  { name: 'get_mapping_status', mode: 'read', permission: 'int.view', input: 'external_id?', output: 'Mapping status, version, effective date; unmapped references', description: 'Read only. Approval is the governed M02 confirm action.',
    run: (db, user, a: { externalId?: string }) => db.mappings.filter((m) => (!a.externalId || m.externalId === String(a.externalId).toUpperCase()) && (m.assetId ? sourceVisible(db, user, db.assets.find((x) => x.id === m.assetId)?.siteId) : user.siteScope === 'all'))
      .map((m) => ({ id: m.id, sourceId: m.sourceId, externalId: m.externalId, assetId: m.assetId, status: m.status, mappingVersion: m.mappingVersion, effectiveFrom: m.effectiveFrom })), summarize: (r) => `${(r as unknown[]).length} mapping(s)` },
  { name: 'list_mcp_tools', mode: 'read', permission: 'int.view', input: '—', output: 'Tool definitions the caller is eligible to call', description: 'Discovery returns only eligible, enabled tools.',
    run: (db, user) => { return toolCatalog().filter((t) => can(user.role, t.permission) && !db.disabledTools.includes(t.name)).map((t) => ({ name: t.name, mode: t.mode, permission: t.permission, input: t.input })); }, summarize: (r) => `${(r as unknown[]).length} eligible tool(s)` },
  { name: 'draft_mapping_candidate', mode: 'read', permission: 'int.view', input: 'external_id', output: 'Candidate assets with evidence for a human to verify; nothing saved', description: 'Advisory only; never approves or creates assets.',
    run: (db, user, a: { externalId: string }) => {
      const ref = String(a.externalId ?? '').toUpperCase();
      const seen = db.sourceEvents.filter((e) => e.externalAssetRef === ref && sourceVisible(db, user, e.siteId));
      const m = /^FGW-([A-C])-/.exec(ref);
      const cands = db.assets.filter((x) => x.lifecycle === 'Active' && !x.telemetrySourceId && (!m || x.siteId === `S-${m[1]}`) && sourceVisible(db, user, x.siteId)).slice(0, 3);
      return { externalId: ref, draft: true, evidence: [`${seen.length} event(s) received for ${ref}`, m ? `Reference prefix suggests site S-${m[1]} (pattern, not proof)` : 'No site hint in the reference'],
        candidates: cands.map((x) => ({ assetId: x.id, why: `Active, no confirmed telemetry mapping, site ${x.siteId}` })), next: 'A data steward verifies serial/model against the source record and confirms through Equipment › Import & mapping.' };
    }, summarize: (r) => `${r.candidates.length} candidate(s), draft only` },
  { name: 'draft_integration_followup', mode: 'read', permission: 'int.view', input: 'event_id', output: 'Editable follow-up note for the owner', description: 'Draft only; not sent or saved.',
    run: (db, user, a: { id: string }) => { const e = db.sourceEvents.find((x) => x.id === String(a.id).toUpperCase()); if (!e || !sourceVisible(db, user, e.siteId)) throw new ActionError('not_found', `Source event ${a.id} not found in your scope.`);
      return { id: e.id, note: `${e.id} (${e.externalId}, ${e.type}) is ${e.status.toLowerCase()}: ${e.reason} Suggested: ${e.status === 'Unmapped' ? 'verify the external ID and confirm a mapping, then reprocess' : e.status === 'Quarantined' ? 'compare both payload versions with the source owner before deciding' : 'ask the source owner to correct and resend'}.` }; }, summarize: () => 'draft note' },
];
