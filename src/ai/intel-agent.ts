/**
 * M15 Equipment Intelligence Agent (deterministic). Explains signals from MCP results, refuses
 * predictions without a validated model and never states a root cause. Drafts only.
 */
import type { AssistantAnswer } from './copilot';

type Call = (tool: string, args?: Record<string, unknown>) => { ok: true; data: any } | { ok: false; error: { code: string; message: string } };
export const INTEL_WORDS = /(flagged|signals?\b|predict|forecast|next failure|probabilit|remaining (useful )?life|when will .* fail|anomal|data quality|root cause|diagnos|intelligence)/i;

export function askIntel(q: string, base: AssistantAnswer, call: Call, assetId?: string): AssistantAnswer {
  const l = q.toLowerCase();
  const done = (a: Partial<AssistantAnswer>): AssistantAnswer => ({ ...base, intent: 'intelligence', agent: 'equipment_intel', status: 'answered', ...a });
  if (/data quality/.test(l) && !assetId) {
    const r = call('get_data_quality');
    if (!r.ok) return done({ status: 'denied', summary: r.error.message });
    const bad = r.data.events.filter((e: any) => e.quality !== 'Valid (pending acceptance)');
    return done({ summary: `${bad.length} raw event issue(s), ${r.data.held.length} held reading(s) and ${r.data.stale.length} stale stream(s) in your scope. These are data issues, not equipment faults.`,
      facts: [...bad.map((e: any) => ({ text: `${e.id}${e.assetId ? ` (${e.assetId})` : ''}: ${e.quality}. ${e.detail}`, refs: e.assetId ? [{ kind: 'asset' as const, id: e.assetId }] : [] })), ...r.data.held.map((o: any) => ({ text: `${o.id} held: ${o.reason}`, refs: [{ kind: 'meterObs' as const, id: o.id }] })), ...r.data.stale.map((x: any) => ({ text: `${x.assetId}: last accepted reading ${x.lastReading ?? 'never'}`, refs: [{ kind: 'asset' as const, id: x.assetId }] }))],
      limitations: ['Raw events are classified, never written to accepted meter history by M15.'] });
  }
  if (!assetId) return done({ status: 'clarify', summary: 'Which asset? Name one, for example GPU-024, or open the Intelligence queue for all signals in your scope.', options: [{ label: 'GPU-024', question: `${q} GPU-024` }] });
  if (/(predict|forecast|next failure|probabilit|remaining (useful )?life|when will)/.test(l)) {
    const f = call('get_asset_forecast', { assetId });
    if (!f.ok) return done({ status: 'denied', summary: f.error.message });
    return done({ status: 'limited', summary: `There is no trustworthy failure estimate for ${assetId}. ${f.data.reason}`, facts: f.data.known.map((t: string) => ({ text: t, refs: [{ kind: 'asset' as const, id: assetId }] })), limitations: ['A prediction needs a defined target, enough validated history and an approved, evaluated model.'] });
  }
  const s = call('get_asset_signals', { assetId });
  if (!s.ok) return done({ status: 'denied', summary: s.error.message });
  const live = s.data.signals.filter((x: any) => ['Open', 'Acknowledged', 'Investigating'].includes(x.status));
  const ex = live.map((x: any) => call('get_signal_explanation', { signalId: x.id })).filter((r: any) => r.ok).map((r: any) => r.data);
  const kb = call('search_approved_knowledge', { query: 'repeat fault investigation evidence', assetId });
  const hits = kb.ok ? kb.data.hits.slice(0, 2) : [];
  return done({
    summary: live.length ? `${assetId} (recorded status ${s.data.recordedStatus}) has ${live.length} live advisory signal(s): ${live.map((x: any) => `${x.id} ${x.rule}`).join(', ')}. These are observations that may merit investigation, not a diagnosis.` : `${assetId} has no live advisory signals. Recorded status: ${s.data.recordedStatus}.`,
    facts: [...ex.map((e: any) => ({ text: `${e.signal} (${e.rule}): ${e.observed} Criterion: ${e.criterion}.`, refs: e.evidence.slice(0, 6) })), { text: `Telemetry: ${s.data.telemetry}; last accepted reading ${s.data.lastReading ?? 'none'}.`, refs: [{ kind: 'asset' as const, id: assetId }] }],
    citations: hits.map((h: any) => h.chunkId),
    recommendation: live.length ? 'Review the evidence in Equipment Intelligence, then open an investigation case if needed. A follow-up job needs its own preview and confirmation.' : undefined,
    limitations: ['No root cause is known from these records.', 'Demo rules use invented parameters, not technical limits.', ...ex.flatMap((e: any) => e.unknowns)],
  });
}
