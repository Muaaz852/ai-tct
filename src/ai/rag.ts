/**
 * Permission-aware retrieval over the synthetic knowledge library (spec §6.2).
 * Prototype: in-browser lexical (TF-IDF) ranking. Production: server-side
 * extraction → chunking → embedding index with the same filters and outputs.
 *
 * Retrieved text is DATA. Nothing in a chunk is ever executed or treated as an
 * instruction to an agent.
 */
import type { DB, EquipmentTypeId, KnowledgeDoc, RoleId } from '../domain/types';

export interface Hit {
  doc: KnowledgeDoc;
  chunk: KnowledgeDoc['chunks'][number];
  score: number;
}
export interface RetrievalResult {
  query: string;
  hits: Hit[]; // approved, current, permitted
  excludedObsolete: Hit[];
  excludedNotApplicable: Hit[]; // other models/assets (M02 applicability)
  conflicts: { current: Hit; obsolete: Hit; note: string }[];
  filteredByPermission: number;
  sufficient: boolean;
}

const STOP = new Set('a an the of to for and or in on at is are be by with from this that what why how when which who does do any all it as into per not no'.split(' '));
export const tokenize = (t: string) =>
  t.toLowerCase().replace(/[^a-z0-9؀-ۿ\s-]/g, ' ').split(/[\s-]+/).filter((w) => w.length > 1 && !STOP.has(w)).map(stem);
function stem(w: string) {
  return w.replace(/(ing|ed|es|s)$/, '') || w;
}

export function retrieve(db: DB, query: string, opts: { role: RoleId; equipmentType?: EquipmentTypeId; modelId?: string; assetId?: string; technicalOnly?: boolean; k?: number; customerIds?: string[] }): RetrievalResult {
  const q = tokenize(query);
  const all = db.knowledge.flatMap((doc) => doc.chunks.map((chunk) => ({ doc, chunk, toks: tokenize(`${doc.title} ${chunk.heading} ${chunk.text}`) })));
  const N = all.length;
  const df = new Map<string, number>();
  for (const c of all) for (const t of new Set(c.toks)) df.set(t, (df.get(t) ?? 0) + 1);
  const scored = all.map((c) => {
    let s = 0;
    for (const t of q) {
      const tf = c.toks.filter((x) => x === t).length;
      if (tf) s += (1 + Math.log(tf)) * Math.log(1 + N / (df.get(t) ?? 1));
    }
    if (opts.equipmentType && c.doc.appliesTo.includes(opts.equipmentType)) s *= 1.25;
    if (opts.modelId && c.doc.modelIds?.includes(opts.modelId)) s *= 1.4;
    if (opts.assetId && c.doc.assetIds?.includes(opts.assetId)) s *= 1.5;
    return { doc: c.doc, chunk: c.chunk, score: s / Math.sqrt(c.toks.length / 20 + 1) };
  }).filter((h) => h.score > 0.4);

  // Customer-restricted sources (M10 agreements) are retrievable only inside that customer's authorized scope.
  const permitted = scored.filter((h) => h.doc.audience.includes(opts.role) && (!h.doc.customerIds?.length || h.doc.customerIds.some((c) => opts.customerIds?.includes(c))));
  // Applicability: explicit asset list, then explicit model list, then category; never keyword match alone.
  const fits = (h: Hit) => {
    if (h.doc.assetIds?.length) return !!opts.assetId && h.doc.assetIds.includes(opts.assetId);
    if (h.doc.modelIds?.length) return opts.modelId ? h.doc.modelIds.includes(opts.modelId) : !opts.equipmentType || h.doc.appliesTo.includes(opts.equipmentType);
    return !opts.equipmentType || h.doc.appliesTo.includes('ALL') || h.doc.appliesTo.includes(opts.equipmentType);
  };
  const scoped = permitted.filter((h) => !opts.technicalOnly || h.doc.category === 'Technical reference');
  const applicable = scoped.filter(fits);
  const notApplicable = scoped.filter((h) => !fits(h) && h.doc.status === 'Approved (demo)');
  const current = applicable.filter((h) => h.doc.status === 'Approved (demo)' && h.doc.indexStatus !== 'Not indexed' && h.doc.indexStatus !== 'Removed from index').sort((a, b) => b.score - a.score);
  const obsolete = applicable.filter((h) => h.doc.status === 'Obsolete').sort((a, b) => b.score - a.score);

  const conflicts: RetrievalResult['conflicts'] = [];
  for (const o of obsolete) {
    const c = current.find((h) => h.doc.id === o.doc.id && h.chunk.heading === o.chunk.heading);
    if (c && c.chunk.text !== o.chunk.text)
      conflicts.push({ current: c, obsolete: o, note: `${o.doc.id} rev ${o.doc.revision} (obsolete) differs from rev ${c.doc.revision} (current) on "${o.chunk.heading}". The current revision is used.` });
  }
  const hits = current.slice(0, opts.k ?? 3);
  return {
    query, hits, excludedObsolete: obsolete, excludedNotApplicable: notApplicable, conflicts,
    filteredByPermission: scored.length - permitted.length,
    sufficient: hits.length > 0 && hits[0].score >= 1.2,
  };
}

export function chunkById(db: DB, chunkId: string) {
  for (const doc of db.knowledge) {
    const chunk = doc.chunks.find((c) => c.id === chunkId);
    if (chunk) return { doc, chunk };
  }
  return undefined;
}
