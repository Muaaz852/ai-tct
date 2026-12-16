/**
 * Copilot intents for M02 (Maintenance Knowledge, Equipment History, Asset Data
 * Quality and Equipment Intelligence agents). Answers come only from MCP tool
 * results and approved, applicable, permitted document passages.
 */
import type { AgentId, BriefingItem, User } from '../domain/types';
import { fmtDateTime } from '../domain/clock';
import { store } from '../data/store';
import type { CopilotAnswer, SuggestedAction } from './agents';
import { historySummary } from './equipment-agents';
import type { ToolResult } from './mcp';

type Base = Omit<CopilotAnswer, 'intent' | 'agent' | 'status' | 'summary'>;
interface Ctx {
  base: Base;
  call: (tool: string, args: Record<string, unknown>, agent: AgentId) => ToolResult;
  assetId?: string;
  denied: (intent: string, agent: AgentId, msg: string) => CopilotAnswer;
}

export function askEquipment(user: User, q: string, c: Ctx): CopilotAnswer | null {
  const l = q.toLowerCase();
  const { base, call, assetId, denied } = c;
  const db = store.get();

  // Data quality across the authorized registry
  if (/(data quality|data issue|missing (field|serial|data)|duplicate|unmapped|stale)/.test(l) && !/(why|unavailable)/.test(l)) {
    const r = call('list_assets', { pageSize: 500 }, 'equipment_intel');
    if (!r.ok) return denied('data_quality', 'equipment_intel', r.error.message);
    const ids: string[] = r.data.items.map((x: any) => x.id);
    const facts: BriefingItem[] = [];
    const stale = r.data.items.filter((x: any) => x.telemetry === 'Stale').map((x: any) => x.id);
    const unm = r.data.items.filter((x: any) => x.telemetry === 'Unmapped').map((x: any) => x.id);
    const noSerial = db.assets.filter((a) => ids.includes(a.id) && !a.serial).map((a) => a.id);
    const flagged = db.assets.filter((a) => ids.includes(a.id) && a.reviewFlags?.length).map((a) => `${a.id} (${a.reviewFlags!.join('; ')})`);
    const held = db.meterObs.filter((o) => o.quality === 'Held for review' && ids.includes(o.assetId));
    const unl = db.mappings.filter((m) => m.status === 'Unmapped');
    if (stale.length) facts.push({ text: `Stale fleet data: ${stale.join(', ')}.`, refs: stale.map((id: string) => ({ kind: 'asset' as const, id })) });
    if (unm.length) facts.push({ text: `Powered assets without a confirmed fleet mapping: ${unm.join(', ')}.`, refs: unm.map((id: string) => ({ kind: 'asset' as const, id })) });
    if (unl.length) facts.push({ text: `External IDs not linked to any asset: ${unl.map((m) => `${m.externalId}${m.candidateAssetId ? ` (possible ${m.candidateAssetId}, unconfirmed)` : ''}`).join(', ')}.`, refs: [] });
    if (noSerial.length) facts.push({ text: `Missing serial: ${noSerial.join(', ')}.`, refs: noSerial.map((id) => ({ kind: 'asset' as const, id })) });
    if (flagged.length) facts.push({ text: `Review flags: ${flagged.join('; ')}.`, refs: [] });
    if (held.length) facts.push({ text: `Meter readings held for review: ${held.map((o) => `${o.id} on ${o.assetId}`).join(', ')}.`, refs: held.map((o) => ({ kind: 'asset' as const, id: o.assetId })) });
    return { ...base, intent: 'data_quality', agent: 'equipment_intel', status: 'answered', facts,
      summary: facts.length ? `${facts.length} data quality issue group(s) in ${r.data.total} authorized assets.` : 'No data quality issues found in your authorized assets.',
      recommendation: 'Resolve each item in Equipment → Data Exceptions. Corrections go through a preview; nothing is overwritten automatically.', limitations: ['The Asset Data Quality Agent flags issues; it never edits records.'] };
  }

  if (!assetId) return null;
  const wantsDocs = /(document|documentation|manual|bulletin|citation|warranty|claim file)/.test(l) && !/(how (do|to)|repair step|torque|wiring|troubleshoot)/.test(l);
  const wantsHistory = /(history|recurring|repeat|previous|past|service record)/.test(l);
  const wantsIntel = /(insight|health|risk|predict|anomal|remaining useful|failure probability|intelligence)/.test(l);
  if (!wantsDocs && !wantsHistory && !wantsIntel) return null;

  const asset = call('get_asset', { assetId }, 'maintenance');
  if (!asset.ok) return denied('asset_documents', 'maintenance', asset.error.code === 'unauthorized' ? 'Access denied. I can only use equipment records inside your authorized scope, and I will not show details for this request.' : asset.error.message);
  const a = asset.data.asset;
  const facts: BriefingItem[] = [];
  const citations: string[] = [];
  const limitations: string[] = [];
  const actions: SuggestedAction[] = [];

  if (wantsIntel) {
    const r = call('get_asset_intelligence', { assetId }, 'equipment_intel');
    if (!r.ok) return denied('asset_intelligence', 'equipment_intel', r.error.message);
    for (const i of r.data.indicators) facts.push({ text: `${i.kind} (${i.level}): ${i.fact} Rule: ${i.rule}.`, refs: i.evidence });
    return { ...base, intent: 'asset_intelligence', agent: 'equipment_intel', status: /predict|remaining useful|failure probability/.test(l) ? 'limited' : 'answered', facts,
      summary: r.data.status === 'Insufficient data' ? `Insufficient data for ${assetId}. That is not the same as low risk.` : `${assetId}: ${r.data.indicators.length} rule-based indicator(s). No failure probability or remaining useful life is estimated.`,
      recommendation: r.data.indicators.find((i: any) => i.recommendation)?.recommendation, citations: ['KB-MNT-010@1#1', 'KB-MNT-010@1#3'], limitations: r.data.limitations,
      actions: r.data.indicators.some((i: any) => i.kind === 'Repeat fault') ? [{ actionType: 'request_asset_review', target: { kind: 'asset', id: assetId }, label: `Request supervisor review of ${assetId}` }] : [] };
  }

  if (wantsDocs) {
    const d = call('get_applicable_documents', { assetId, query: q }, 'maintenance');
    if (d.ok) {
      const hits = d.data.hits as any[];
      for (const h of hits) { facts.push({ text: `${h.doc.id} rev ${h.doc.revision} · ${h.doc.docType} · “${h.chunk.heading}”: ${h.chunk.text}`, refs: [] }); citations.push(h.chunk.id); }
      if (d.data.excludedObsolete.length) limitations.push(`Superseded revisions excluded from this answer: ${[...new Set(d.data.excludedObsolete.map((h: any) => `${h.doc.id} rev ${h.doc.revision}`))].join(', ')} (kept for audit).`);
      if (d.data.excludedNotApplicable.length) limitations.push(`Documents for other models were not used: ${[...new Set(d.data.excludedNotApplicable.map((h: any) => h.doc.id))].join(', ')}.`);
      if (!hits.length) {
        limitations.push(`No approved document is linked to ${asset.data.model?.model ?? 'this model'} for your role. I will not provide manufacturer repair guidance without an approved source.`);
        actions.push({ actionType: 'request_asset_review', target: { kind: 'asset', id: assetId }, params: { note: `Request approved documentation for ${asset.data.model?.model ?? a.modelId}` }, label: 'Request approved documentation' });
      }
    }
  }
  if (wantsHistory || wantsDocs) {
    const h = call('get_asset_history', { assetId }, 'maintenance');
    if (h.ok) {
      const sum = historySummary(db, user, a);
      facts.push(...sum.facts);
      limitations.push(...sum.limitations);
      const openNoJob = h.data.faults.find((f: any) => f.status === 'Open' && !f.workOrderId);
      const openJob = h.data.workOrders.find((w: any) => !['Closed', 'Cancelled'].includes(w.status) && w.type !== 'Preventive');
      if (openJob) facts.push({ text: `An open request already exists: ${openJob.id} (${openJob.status}). Use it instead of creating a duplicate.`, refs: [{ kind: 'workOrder', id: openJob.id }] });
      else if (openNoJob) actions.push({ actionType: 'create_service_request_draft', target: { kind: 'asset', id: assetId }, label: `Draft service request for ${openNoJob.id}` });
      if (h.data.faults.length >= 3) actions.push({ actionType: 'request_asset_review', target: { kind: 'asset', id: assetId }, label: 'Request supervisor review' });
    }
  }
  const repeat = db.faults.filter((f) => f.assetId === assetId).length;
  return { ...base, intent: wantsDocs ? 'asset_documents' : 'asset_history', agent: 'maintenance', status: 'answered', facts, citations, actions, limitations: [...limitations, 'Sample documents are synthetic and are not OEM guidance.'],
    summary: `${assetId} (${a.availability}, ${asset.data.model?.model ?? a.model}): ${citations.length ? `${citations.length} approved passage(s) cited` : 'no approved applicable document'}${repeat ? `; ${repeat} incident(s) on record` : ''}. Data as of ${fmtDateTime(base.at)}.`,
    recommendation: actions[0] ? `${actions[0].label}. Nothing changes until you confirm the preview.` : undefined };
}
