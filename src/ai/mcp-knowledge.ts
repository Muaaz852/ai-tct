/**
 * M14 knowledge MCP tools. Retrieval applies role, customer scope, revision state, expiry and
 * applicability before ranking; restricted sources are never named. Retrieved text is returned as
 * data with flags (suspicious instructions, low-quality extraction, conflicts); tools never act on it.
 * Revocation is preview-only here and confirmed by a person (KB_HUMAN_ONLY).
 */
import { can } from '../domain/rbac';
import { allowedCustomerIds, citationView, docByKey, docKey, docVisible } from '../domain/knowledge';
import type { DB, User } from '../domain/types';
import { ActionError } from '../services/errors';
import { createPreview } from '../services/operations';
import type { ToolDef } from './mcp';
import { retrieve } from './rag';

export function searchApproved(db: DB, user: User, a: { query: string; assetId?: string; modelId?: string; k?: number }) {
  const asset = a.assetId ? db.assets.find((x) => x.id === String(a.assetId).toUpperCase()) : undefined;
  if (a.assetId && !asset) throw new ActionError('not_found', `${a.assetId} not found in your scope.`);
  const r = retrieve(db, String(a.query ?? ''), { role: user.role, equipmentType: asset?.typeId, modelId: asset?.modelId ?? a.modelId, assetId: asset?.id, k: a.k ?? 4, customerIds: allowedCustomerIds(db, user) });
  return {
    query: r.query, sufficient: r.sufficient,
    hits: r.hits.map((h) => ({ chunkId: h.chunk.id, docId: h.doc.id, revision: h.doc.revision, title: h.doc.title, heading: h.chunk.heading, text: h.chunk.text, score: Math.round(h.score * 100) / 100, sourceClass: h.doc.sourceClass ?? (h.doc.category === 'Technical reference' ? 'Manufacturer' : 'Company policy'), effectiveFrom: h.doc.effectiveFrom, status: h.doc.status, extractionQuality: h.doc.extractionQuality ?? 'Good' })),
    excluded: { obsolete: r.excludedObsolete.length, notApplicable: r.excludedNotApplicable.length, expired: r.flags.expired.length, notPermitted: r.filteredByPermission },
    historicalConflicts: r.conflicts, flags: r.flags,
  };
}

export const KNOWLEDGE_TOOLS: ToolDef[] = [
  { name: 'search_approved_knowledge', mode: 'read', permission: 'knowledge.read', input: 'query, asset_id?, model_id?, k?', output: 'Current approved passages with revision, source class and quality/safety flags; exclusion counts only',
    description: 'Role, customer, revision, expiry and applicability filters run before ranking. Restricted sources are counted, never named.',
    run: (db, user, a) => searchApproved(db, user, a as { query: string; assetId?: string }), summarize: (r) => `${r.hits.length} passage(s); ${r.excluded.obsolete} superseded, ${r.excluded.expired} expired excluded${r.flags.suspicious.length ? '; suspicious text flagged' : ''}` },
  { name: 'get_citation', mode: 'read', permission: 'knowledge.read', input: 'chunk_id', output: 'Current, historical, revoked or unavailable, re-checked now',
    description: 'Opening a citation re-checks access and revision state.', run: (db, user, a: { chunkId: string }) => citationView(db, user, String(a.chunkId)), summarize: (r) => r.state },
  { name: 'list_knowledge_sources', mode: 'read', permission: 'knowledge.read', input: 'status?, model_id?', output: 'Visible sources and revisions with lifecycle state',
    description: 'Only sources your role and customer scope allow.',
    run: (db, user, a: { status?: string; modelId?: string }) => db.knowledge.filter((d) => docVisible(db, user, d) && (!a.status || d.status === a.status) && (!a.modelId || d.modelIds?.includes(a.modelId)) && (d.status !== 'Pending review' || can(user.role, 'document.review') || d.submittedBy === user.id))
      .map((d) => ({ key: docKey(d), title: d.title, status: d.status, sourceClass: d.sourceClass, models: d.modelIds ?? d.appliesTo, effectiveFrom: d.effectiveFrom, expiresAt: d.expiresAt, indexStatus: d.indexStatus, quality: d.extractionQuality ?? 'Good' })),
    summarize: (r) => `${r.length} source revision(s)` },
  { name: 'get_index_status', mode: 'read', permission: 'document.review', input: 'doc_key?', output: 'Index jobs (stage, mode, chunks)', description: 'Indexing mode is keyword (demo); no embedding provider is configured.',
    run: (db, _u, a: { docKey?: string }) => db.indexJobs.filter((j) => !a.docKey || j.docKey === a.docKey).slice(-20), summarize: (r) => `${r.length} job(s)` },
  { name: 'preview_knowledge_revoke', mode: 'preview', permission: 'document.review', input: 'doc_key, reason', output: 'Persisted preview; a reviewer confirms in the UI',
    description: 'Never revokes by itself.', run: (db, user, a: { docKey: string; reason: string }) => { if (!docByKey(db, String(a.docKey))) throw new ActionError('not_found', `${a.docKey} not found.`); return createPreview(user, { actionType: 'kb_revoke', target: { kind: 'knowledge', id: String(a.docKey) }, params: { reason: a.reason } }, 'MCP'); },
    summarize: (r) => `${r.id} (${r.checks.every((c: { ok: boolean }) => c.ok) ? 'ready' : 'blocked'})` },
];
