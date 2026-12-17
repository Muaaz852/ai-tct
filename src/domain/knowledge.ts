/**
 * M14 knowledge lifecycle helpers (pure). Ingestion extracts real text from the uploaded file,
 * fingerprints it for duplicate detection, splits it into headed sections and marks low-quality
 * extraction for review. Visibility and citation checks are re-run on every read, so a revoked,
 * superseded or out-of-scope source is never shown as current.
 */
import { siteScope } from './rbac';
import type { DB, KnowledgeDoc, User } from './types';

/** FNV-1a fingerprint of normalized text (demo duplicate check; production would use SHA-256 of the file). */
export function fingerprint(text: string) {
  const t = text.replace(/\r/g, '').replace(/[ \t]+/g, ' ').trim();
  let h = 2166136261;
  for (let i = 0; i < t.length; i++) { h ^= t.charCodeAt(i); h = Math.imul(h, 16777619); }
  return `fnv1a:${(h >>> 0).toString(16).padStart(8, '0')}`;
}

export interface Extraction { ok: boolean; chunks: [string, string][]; quality: 'Good' | 'Low'; note: string }
/** Section split on markdown headings or ALL-CAPS lines. Unreadable text is never guessed. */
export function extractSections(text: string): Extraction {
  const clean = String(text ?? '').replace(/\r/g, '');
  const readable = clean.replace(/[^\x20-\x7E\n؀-ۿ]/g, '');
  if (readable.trim().length < 20) return { ok: false, chunks: [], quality: 'Low', note: 'No readable text could be extracted. Nothing was created.' };
  const bad = (clean.match(/[�]|\?{3,}|[^\x20-\x7E\n\t؀-ۿ]/g) ?? []).length;
  const chunks: [string, string][] = [];
  let head = 'Introduction', buf: string[] = [];
  const flush = () => { const body = buf.join(' ').replace(/\s+/g, ' ').trim(); if (body) chunks.push([head, body]); buf = []; };
  for (const line of clean.split('\n')) {
    const m = line.match(/^#{1,4}\s+(.+)/) ?? (/^[A-Z][A-Z0-9 &/-]{3,60}$/.test(line.trim()) ? [line, line.trim()] : null);
    if (m) { flush(); head = m[1].trim(); } else buf.push(line);
  }
  flush();
  const ratio = bad / Math.max(1, clean.length);
  const low = ratio > 0.02;
  return { ok: chunks.length > 0, chunks: chunks.slice(0, 40), quality: low ? 'Low' : 'Good', note: low ? `About ${Math.round(ratio * 100)}% of characters were unreadable. Check units, model numbers and negations against the original before approval.` : `${chunks.length} section(s) extracted` };
}

/** AI metadata draft (simulated): only what the text itself states. A person verifies every field. */
export function suggestMetadata(db: DB, text: string, fileName: string) {
  const firstHeading = text.match(/^#\s+(.+)/m)?.[1] ?? fileName.replace(/\.[a-z]+$/i, '').replace(/[_-]+/g, ' ');
  const rev = text.match(/\b(?:rev(?:ision)?\.?)\s*([0-9A-Z]{1,3})\b/i)?.[1] ?? '';
  const models = db.assetModels.filter((m) => text.includes(m.id) || new RegExp(`\\b${m.model.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(text)).map((m) => m.id);
  const arabic = /[؀-ۿ]/.test(text) && (text.match(/[؀-ۿ]/g) ?? []).length > text.length / 4;
  const docType: KnowledgeDoc['docType'] = /checklist/i.test(text) ? 'Inspection checklist' : /procedure|instruction/i.test(text) ? 'Company procedure' : /policy/i.test(text) ? 'Policy' : /manual/i.test(text) ? 'OEM manual' : 'Policy';
  return { title: firstHeading.slice(0, 90), revision: rev, modelIds: models, language: arabic ? 'ar' as const : 'en' as const, docType, note: 'AI draft from the file text only. Verify each field against the original; nothing is attributed to a manufacturer automatically.' };
}

/** Customers whose restricted sources this internal user may retrieve: active relationship at a site in scope. */
export function allowedCustomerIds(db: DB, user: User) {
  if (user.role === 'customer') return user.customerScope ? [user.customerScope] : [];
  const sites = siteScope(user, db);
  return [...new Set(db.customerSites.filter((cs) => cs.status === 'Active' && sites.includes(cs.siteId)).map((cs) => cs.customerId))];
}
export const docVisible = (db: DB, user: User, d: KnowledgeDoc) =>
  d.audience.includes(user.role) && (!d.customerIds?.length || d.customerIds.some((c) => allowedCustomerIds(db, user).includes(c)));
export const docKey = (d: KnowledgeDoc) => `${d.id}@${d.revision}`;
export const docByKey = (db: DB, key: string) => { const [id, rev] = key.split('@'); return db.knowledge.find((k) => k.id === id && k.revision === rev); };

export type CitationState = 'Current' | 'Historical' | 'Revoked' | 'Unavailable';
/** Re-checks scope and revision each time a citation is opened. Restricted sources reveal nothing. */
export function citationView(db: DB, user: User, chunkId: string): { state: CitationState; doc?: KnowledgeDoc; heading?: string; text?: string; note: string } {
  const [key] = chunkId.split('#');
  const d = docByKey(db, key);
  const chunk = d?.chunks.find((c) => c.id === chunkId);
  if (!d || !chunk || !docVisible(db, user, d)) return { state: 'Unavailable', note: 'This source is not available to you.' };
  if (d.status === 'Revoked') return { state: 'Revoked', doc: d, note: `Revoked ${d.revokedAt?.slice(0, 10) ?? ''}${d.revokeReason ? `: ${d.revokeReason}` : ''}. The passage is withheld; it must not be used.` };
  if (d.status !== 'Approved (demo)') return { state: 'Historical', doc: d, heading: chunk.heading, text: chunk.text, note: d.supersededBy ? `Historical revision, superseded by ${d.supersededBy}. Not current guidance.` : `${d.status}: not approved for current use.` };
  return { state: 'Current', doc: d, heading: chunk.heading, text: chunk.text, note: 'Current approved-for-demo revision.' };
}
