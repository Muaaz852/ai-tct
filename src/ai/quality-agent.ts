/**
 * M08 Quality Agent (SIMULATED demo adapter). Reproducible flags from seeded
 * facts only: deterministic rule results, labeled heuristics and suggested
 * reviewer questions. It never decides acceptance, never says equipment is
 * safe and never invents a measurement. No live model or vision pipeline.
 */
import { nowISO } from '../domain/clock';
import { inspectionDeviations, releaseAssessment, reviewState } from '../domain/quality';
import type { DB, ID, WorkOrder } from '../domain/types';
import { evidenceOf, laborMinutes, latestSubmission, submissionGaps } from '../domain/workorders';
import { inspectionGaps } from '../domain/quality';

export type FlagType = 'Deterministic rule' | 'Heuristic' | 'AI suggestion (simulated)';
export interface QualityFlag { id: string; type: FlagType; text: string; source: string }
export const AGENT_MODE = 'Simulated demo adapter (no live model, no vision)';

export function qualityDraft(db: DB, w: WorkOrder, opts: { unavailable?: boolean } = {}) {
  const s = reviewState(db, w);
  const base = { mode: AGENT_MODE, workOrderId: w.id, sourceVersion: s.sub ? `v${s.sub.version}` : '—', generatedAt: nowISO() };
  if (opts.unavailable) return { ...base, available: false as const, flags: [] as QualityFlag[], questions: [] as string[], changes: [] as string[], summary: 'AI quality agent unavailable (simulated outage). Review manually: every mandatory rule and human check still applies.', limitations: ['No output generated.'] };
  const flags: QualityFlag[] = [];
  let n = 0;
  const add = (type: FlagType, text: string, source: string) => flags.push({ id: `${w.id}-F${++n}`, type, text, source });
  for (const g of submissionGaps(db, w).filter((x) => !x.startsWith('An open hold'))) add('Deterministic rule', g, `${w.id} task/evidence record`);
  for (const g of s.ins ? inspectionGaps(db, s.ins) : ['No inspection record']) add('Deterministic rule', g, s.ins ? `${s.ins.id} · ${s.ins.templateId} rev ${s.ins.templateRevision}` : w.id);
  for (const r of inspectionDeviations(s.ins)) add('Deterministic rule', `${r.itemId} recorded as "${r.outcome}"${r.note ? `: ${r.note}` : ''}`, `${s.ins!.id} ${r.itemId}`);
  for (const f of s.open) add('Deterministic rule', `Prior finding ${f.id} (v${f.submissionVersion}) still open: ${f.description}`, f.id);
  if (s.tpl && s.tpl.status !== 'Approved') add('Deterministic rule', `Template ${s.tpl.id} rev ${s.tpl.revision} is ${s.tpl.status}; check current eligibility`, `${s.tpl.id}@${s.tpl.revision}`);
  const ev = evidenceOf(db, w.id);
  const seen = new Map<string, ID>();
  for (const e of ev) { const k = `${e.label}|${e.text ?? ''}`.toLowerCase(); if (seen.has(k)) add('Heuristic', `Possible duplicate attachment: ${e.id} matches ${seen.get(k)}`, e.id); else seen.set(k, e.id); }
  for (const e of ev.filter((x) => /synthetic|demo/i.test(x.kind))) add('Heuristic', `${e.id} is a synthetic placeholder: no image content can be described. Vision uncertainty: high; inspect the original.`, e.id);
  if (s.sub && laborMinutes(db, w.id) > 0 && laborMinutes(db, w.id) < 15) add('Heuristic', `Only ${laborMinutes(db, w.id)} min labor recorded; confirm with the technician`, `${w.id} labor`);
  const prev = db.woSubmissions.filter((x) => x.workOrderId === w.id && s.sub && x.version === s.sub.version - 1)[0];
  const changes: string[] = [];
  if (prev && s.sub) {
    for (const r of s.sub.inspectionSnapshot ?? []) { const o = prev.inspectionSnapshot?.find((x) => x.itemId === r.itemId); if (!o || o.outcome !== r.outcome || o.evidenceId !== r.evidenceId) changes.push(`${r.itemId}: ${o ? `${o.outcome}${o.evidenceId ? ` (${o.evidenceId})` : ''}` : 'not recorded'} → ${r.outcome}${r.evidenceId ? ` (${r.evidenceId})` : ''}`); }
    const added = s.sub.evidenceIds.filter((x) => !prev.evidenceIds.includes(x));
    if (added.length) changes.push(`New evidence since v${prev.version}: ${added.join(', ')}`);
    if (!changes.length) changes.push(`No recorded change since v${prev.version}`);
  }
  const questions = flags.length ? flags.slice(0, 3).map((f) => `Can the technician supply or clarify: ${f.text}?`) : ['Does the original evidence match the stated observations for each required item?'];
  const summary = flags.some((f) => f.type === 'Deterministic rule')
    ? `${flags.filter((f) => f.type === 'Deterministic rule').length} rule gap(s) in ${base.sourceVersion}. Review cannot assess these items yet; ask the assigned technician for the record or route an authorized correction.`
    : 'No issues detected in supplied records (data check only, with the limitations below; this is not a safety approval or acceptance).';
  return { ...base, available: true as const, flags, questions, changes, summary, limitations: ['Checks only the stored records; cannot see the equipment.', 'Synthetic photos carry no image content.', 'Draft only: the inspector decides.'] };
}

/** Release readiness explainer: deterministic gates only, never "release it". */
export function explainRelease(db: DB, assetId: ID) {
  const ra = releaseAssessment(db, assetId);
  const blocked = ra.gates.filter((g) => g.state === 'Blocked');
  return { assetId, availability: ra.asset?.availability, blocked: blocked.map((g) => ({ gate: g.label, detail: g.detail, owner: g.owner })),
    text: !ra.asset ? `${assetId} not found.` : blocked.length ? `${assetId} is ${ra.asset.availability}. ${blocked.length} gate(s) blocked: ${blocked.map((g) => `${g.label} (${g.detail}${g.owner ? `; owner ${g.owner}` : ''})`).join('; ')}.` : `${assetId} is ${ra.asset.availability}. No gate is blocked in the stored records; only an authorized release reviewer can record a release.` };
}

/** Internal or customer-safe quality report draft. Never invents a signature or release. */
export function qualityReport(db: DB, w: WorkOrder, audience: 'internal' | 'customer') {
  const s = reviewState(db, w);
  const a = db.assets.find((x) => x.id === w.assetId);
  const rel = [...db.releases].reverse().find((r) => r.workOrderIds.includes(w.id));
  const subs = db.woSubmissions.filter((x) => x.workOrderId === w.id);
  const lines = [
    `QUALITY REPORT — DRAFT (demo; not approved for distribution; no signature)`,
    `Asset ${w.assetId}${a ? ` (${a.model})` : ''} · Job ${w.id} · ${db.sites.find((x) => x.id === w.siteId)?.name ?? w.siteId}`,
    `Current status: ${a?.availability ?? '—'}${rel ? ` · released ${rel.at.slice(0, 16).replace('T', ' ')} UTC (${rel.id}, simulated)` : ' · no release recorded'}`,
    '',
  ];
  if (audience === 'customer') {
    lines.push(`Work: ${w.title}`, `Review outcome: ${latestSubmission(db, w.id)?.outcome === 'Accepted' ? 'Work accepted by quality review' : 'Review in progress'}`, `Equipment: ${rel ? 'Returned to service (demo record)' : 'Not yet returned to service'}`);
  } else {
    lines.push(`Template: ${s.ins ? `${s.ins.templateId} rev ${s.ins.templateRevision}` : '—'}`, `Submissions: ${subs.map((x) => `v${x.version} ${x.outcome}`).join(', ')}`);
    for (const r of s.sub?.inspectionSnapshot ?? []) lines.push(`  ${r.itemId}: ${r.outcome}${r.evidenceId ? ` · ${r.evidenceId}` : ''}${r.note ? ` · ${r.note}` : ''}`);
    lines.push(`Findings: ${s.findings.map((f) => `${f.id} ${f.status} (v${f.submissionVersion}) ${f.description}`).join('; ') || 'none'}`);
    lines.push(`Decisions: ${db.qDecisions.filter((d) => d.workOrderId === w.id).map((d) => `${d.id} ${d.outcome} v${d.submissionVersion} by ${db.users.find((u) => u.id === d.by)?.name}`).join('; ') || 'none'}`);
  }
  return { audience, text: lines.join('\n'), sources: [w.id, ...(s.ins ? [s.ins.id] : []), ...(rel ? [rel.id] : [])], draft: true };
}
