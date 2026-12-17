/**
 * M14 knowledge ingestion, revocation, conversations, saved questions, feedback, AI configuration
 * and evaluation. Revocation is a governed human decision (kb_revoke). Conversation and feedback
 * writes are per-user records (store.meta); they never change operational data or approved
 * knowledge. Approval of a new revision stays the M02 review_document action.
 */
import { nowISO } from '../domain/clock';
import { docByKey, extractSections, fingerprint } from '../domain/knowledge';
import { can, inScope, type Permission } from '../domain/rbac';
import type { ActionPreviewRecord, ActionType, AiConfig, AssistantFeedback, AuditEntry, Conversation, ConversationTurn, DB, ID, KnowledgeDoc, RecordRef, RoleId, User } from '../domain/types';
import { nextId, store } from '../data/store';
import { ActionError } from './errors';
import { submitDocumentForReview } from './equipment';
import type { Receipt } from './operations';

export const KB_ACTIONS = ['kb_revoke'] as const;
export const isKnowledgeAction = (a: string) => (KB_ACTIONS as readonly string[]).includes(a);
export const KB_HUMAN_ONLY: ActionType[] = ['kb_revoke'];
export const KB_ACTION_LABEL: Record<string, string> = { kb_revoke: 'Revoke knowledge revision' };
const PERM: Record<string, Permission> = { kb_revoke: 'document.review' };
type Check = ActionPreviewRecord['checks'][number];
type EvalInput = { actionType: ActionType; target: ActionPreviewRecord['target']; params?: Record<string, unknown> };
const str = (v: unknown) => String(v ?? '').trim();

// ---------- ingestion ----------
export interface IngestInput { fileName: string; sizeKb: number; text: string; id: string; revision: string; title: string; docType: KnowledgeDoc['docType']; modelIds: ID[]; language?: 'en' | 'ar'; sourceClass: NonNullable<KnowledgeDoc['sourceClass']> }
export function ingestDocument(user: User, input: IngestInput): KnowledgeDoc {
  if (!can(user.role, 'document.submit')) throw new ActionError('unauthorized', 'Your role cannot submit knowledge sources.');
  if (!/\.(txt|md)$/i.test(input.fileName)) throw new ActionError('validation', /\.(pdf|docx)$/i.test(input.fileName) ? 'Text extraction for PDF/DOCX is not configured in this demo (no OCR provider). Upload a .txt or .md export of the document.' : 'Unsupported file type. Use .txt or .md in this demo.');
  if (input.sizeKb > 2048) throw new ActionError('validation', 'File is larger than the 2 MB demo text limit.');
  if (!/^KB-[A-Z0-9-]{2,20}$/.test(input.id)) throw new ActionError('validation', 'Document ID must look like KB-ABC-001.');
  if (!input.revision || !input.title.trim()) throw new ActionError('validation', 'Revision and title are required.');
  const ex = extractSections(input.text);
  if (!ex.ok) throw new ActionError('validation', `Extraction failed: ${ex.note}`);
  const hash = fingerprint(input.text);
  const same = store.get().knowledge.find((k) => k.contentHash === hash);
  if (same) throw new ActionError('duplicate_action', `Identical content is already stored as ${same.id} rev ${same.revision} (${same.status}). Nothing was overwritten.`);
  return submitDocumentForReview(user, {
    id: input.id, revision: input.revision, title: input.title.trim(), docType: input.docType, modelIds: input.modelIds, fileName: input.fileName, sizeKb: input.sizeKb, chunks: ex.chunks, language: input.language,
    extra: { sourceClass: input.sourceClass, contentHash: hash, extractionQuality: ex.quality, extractionNote: ex.note, category: input.sourceClass === 'Manufacturer' ? 'Technical reference' : 'Operational policy', ...(input.modelIds.length ? {} : { appliesTo: ['ALL'] as KnowledgeDoc['appliesTo'] }),
      source: `Demo upload ${input.fileName} (${hash}); fictional content, not OEM material` },
  });
}

// ---------- governed revoke ----------
export function knowledgeTargetVersion(db: DB, t: ActionPreviewRecord['target']) { const d = docByKey(db, t.id); return d ? `kb:${d.status}|${d.indexStatus}` : 'missing'; }
export function evaluateKnowledge(db: DB, user: User, input: EvalInput) {
  const p = input.params ?? {};
  const checks: Check[] = [], warnings: string[] = [], changes: string[] = [];
  let notFound: string | undefined;
  const d = docByKey(db, input.target.id);
  if (!d) notFound = `${input.target.id} does not exist.`;
  else {
    checks.push({ label: 'Revision is approved or pending (not already revoked)', ok: ['Approved (demo)', 'Pending review'].includes(d.status), detail: d.status });
    checks.push({ label: 'Reason recorded', ok: str(p.reason).length >= 5, detail: str(p.reason) || 'Required' });
    const cited = db.conversations.reduce((n, c) => n + c.turns.filter((t) => t.citations.some((x) => x.docId === d.id && x.revision === d.revision)).length, 0);
    changes.push(`${d.id} rev ${d.revision}: ${d.status} → Revoked; removed from retrieval immediately`, `${cited} earlier Copilot answer(s) citing it will show it as revoked`, 'Approved PM policies, templates and releases are not changed by this');
    if (d.status === 'Approved (demo)') warnings.push('No earlier revision is restored automatically; approve a replacement through document review.');
  }
  if (notFound) checks.push({ label: 'Record exists', ok: false, detail: notFound });
  checks.unshift({ label: 'Your role permits this action', ok: can(user.role, PERM[input.actionType]), detail: user.role });
  return { checks, warnings, changes, perm: PERM[input.actionType], siteId: undefined as ID | undefined, notFound, ok: !notFound && checks.every((c) => c.ok) };
}
export function executeKnowledge(user: User, pv: ActionPreviewRecord, via: AuditEntry['via']): Receipt {
  return store.transact(user, via, (d, audit): Receipt => {
    const ev = evaluateKnowledge(d, user, pv);
    const bad = ev.checks.find((c) => !c.ok);
    if (bad) throw new ActionError('validation', `${bad.label}: ${bad.detail ?? 'check failed'}. Nothing was changed.`);
    const doc = docByKey(d, pv.target.id)!;
    const before = doc.status;
    Object.assign(doc, { status: 'Revoked', indexStatus: 'Removed from index', revokedBy: user.id, revokedAt: nowISO(), revokeReason: str(pv.params.reason) });
    d.indexJobs.push({ id: nextId(d, 'IDX', 3), docKey: pv.target.id, stage: 'Removed', mode: d.aiConfig.retrieval, chunks: doc.chunks.length, at: nowISO(), by: user.id, note: `Revoked: ${str(pv.params.reason)}` });
    audit({ action: 'Knowledge revision revoked', entity: 'knowledge', entityId: pv.target.id, detail: str(pv.params.reason), before, after: 'Revoked', outcome: 'success' });
    return { previewId: pv.id, actionType: pv.actionType, resultRef: pv.target.id, message: `${pv.target.id} revoked and removed from retrieval.`, auditIds: [], replayed: false };
  });
}

// ---------- conversations (own records only) ----------
const own = (d: DB, user: User, id: ID) => { const c = d.conversations.find((x) => x.id === id && x.userId === user.id); if (!c) throw new ActionError('not_found', 'Conversation not found.'); return c; };
export function appendTurn(user: User, conversationId: ID | undefined, turn: Omit<ConversationTurn, 'id'>, context?: RecordRef): { conversationId: ID; turnId: ID } {
  return store.meta(user, 'UI', (d) => {
    let c = conversationId ? d.conversations.find((x) => x.id === conversationId && x.userId === user.id && !x.archived) : undefined;
    if (!c) { c = { id: nextId(d, 'CNV', 4), userId: user.id, role: user.role, title: turn.question.slice(0, 60), context, createdAt: nowISO(), updatedAt: nowISO(), archived: false, turns: [] }; d.conversations.push(c); }
    const id = `${c.id}-T${c.turns.length + 1}`;
    c.turns.push({ ...turn, id }); c.updatedAt = nowISO();
    if (c.turns.length > 60) c.turns.splice(0, c.turns.length - 60);
    return { conversationId: c.id, turnId: id };
  });
}
export const renameConversation = (user: User, id: ID, title: string) => store.meta(user, 'UI', (d) => { own(d, user, id).title = title.trim().slice(0, 80) || 'Untitled'; });
export const archiveConversation = (user: User, id: ID, archived = true) => store.meta(user, 'UI', (d) => { own(d, user, id).archived = archived; });
/** Deletes the user's copy; audit of tool calls and actions is retained separately. */
export const deleteConversation = (user: User, id: ID) => store.meta(user, 'UI', (d, audit) => { own(d, user, id); d.conversations = d.conversations.filter((x) => x.id !== id); audit({ action: 'Conversation deleted by owner', entity: 'conversation', entityId: id, detail: 'Tool and action audit retained', outcome: 'success' }); });
export const saveQuestion = (user: User, text: string) => store.meta(user, 'UI', (d) => { if (!text.trim() || d.savedQuestions.some((s) => s.userId === user.id && s.text === text.trim())) return; d.savedQuestions.push({ id: nextId(d, 'SQ', 3), userId: user.id, text: text.trim().slice(0, 200), createdAt: nowISO() }); });
export const removeSaved = (user: User, id: ID) => store.meta(user, 'UI', (d) => { d.savedQuestions = d.savedQuestions.filter((s) => !(s.id === id && s.userId === user.id)); });

// ---------- feedback ----------
const OWNER: Record<AssistantFeedback['kind'], RoleId> = { Helpful: 'admin', 'Not helpful': 'admin', 'Factual concern': 'maint_manager' };
export function submitFeedback(user: User, conversationId: ID, turnId: ID, kind: AssistantFeedback['kind'], comment: string, citation?: string) {
  return store.meta(user, 'UI', (d, audit) => {
    const c = own(d, user, conversationId);
    if (!c.turns.some((t) => t.id === turnId)) throw new ActionError('not_found', 'Answer not found.');
    if (kind === 'Factual concern' && comment.trim().length < 5) throw new ActionError('validation', 'Describe the concern (5+ characters).');
    const f: AssistantFeedback = { id: nextId(d, 'FBK', 3), conversationId, turnId, userId: user.id, kind, comment: comment.replace(/\s+/g, ' ').trim().slice(0, 500), citation, ownerRole: citation ? 'maint_manager' : OWNER[kind], status: kind === 'Helpful' ? 'Reviewed' : 'Open', at: nowISO(), version: 1 };
    d.assistantFeedback.push(f);
    audit({ action: 'Copilot feedback submitted', entity: 'feedback', entityId: f.id, detail: `${kind}${citation ? ` on ${citation}` : ''}; routed to ${f.ownerRole}; knowledge unchanged`, outcome: 'success' });
    return f;
  });
}
export function reviewFeedback(user: User, id: ID, disposition: string) {
  return store.meta(user, 'UI', (d, audit) => {
    const f = d.assistantFeedback.find((x) => x.id === id);
    if (!f) throw new ActionError('not_found', `${id} not found.`);
    if (user.role !== f.ownerRole && user.role !== 'admin') throw new ActionError('unauthorized', `Feedback ${id} is routed to ${f.ownerRole}.`);
    if (disposition.trim().length < 5) throw new ActionError('validation', 'Record the outcome (5+ characters).');
    Object.assign(f, { status: 'Reviewed', disposition: disposition.trim(), reviewedBy: user.id, reviewedAt: nowISO(), version: f.version + 1 });
    audit({ action: 'Copilot feedback reviewed', entity: 'feedback', entityId: id, detail: disposition.trim(), outcome: 'success' });
  });
}

// ---------- AI configuration ----------
export function setAiMode(user: User, mode: AiConfig['mode']) {
  if (user.role !== 'admin') throw new ActionError('unauthorized', 'Only the AI administrator can change the provider mode.');
  return store.meta(user, 'UI', (d, audit) => {
    const before = d.aiConfig.mode;
    d.aiConfig = { ...d.aiConfig, mode, version: d.aiConfig.version + 1, changedBy: user.id, changedAt: nowISO() };
    audit({ action: 'AI provider mode changed', entity: 'system', entityId: 'ai-config', detail: `v${d.aiConfig.version}`, before, after: mode, outcome: 'success' });
  });
}
export const conversationsFor = (db: DB, user: User) => db.conversations.filter((c) => c.userId === user.id && c.role === user.role);
/** A stored answer is shown only while the user still holds every site it was computed for. */
export const turnStillVisible = (db: DB, user: User, t: ConversationTurn) => t.siteIds.every((s) => inScope(user, db, s));
export type { Conversation };
