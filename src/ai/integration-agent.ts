/**
 * M17 Integration assistant (deterministic): explains connection status, failures, stale data and
 * mapping gaps from MCP results; drafts mapping candidates; refuses state overrides through sync and
 * says plainly when vendor documentation does not exist.
 */
import type { AssistantAnswer } from './copilot';

type Call = (tool: string, args?: Record<string, unknown>) => { ok: true; data: any } | { ok: false; error: { code: string; message: string } };
export const INT_WORDS = /(connector|connection|integration|\bsync|source event|unmapped|mapping|ingest|\bstale\b|adveez|vendor|api endpoint|external id|telematics|webhook)/i;

export function askIntegration(q: string, base: AssistantAnswer, call: Call, assetId?: string): AssistantAnswer {
  const done = (a: Partial<AssistantAnswer>): AssistantAnswer => ({ ...base, intent: 'integration', agent: 'integration', status: 'answered', ...a });
  if (/(set|mark|make).*(available|released?|ready)|override|write.?back|push to (adveez|fleet)/i.test(q))
    return done({ status: 'denied', summary: 'I cannot change equipment state through a sync or external write. Source data never sets technical availability or release, and write-back is disabled.', recommendation: 'Open the failed or conflicting events in Integrations › Failed events and reconcile them with the source owner; availability changes go through M02/M08.', limitations: ['External status is stored as an observation only.'] });
  if (/(adveez|vendor|api endpoint|webhook|field name|schema of)/i.test(q)) {
    const r = call('search_approved_workflow_policy', { query: q });
    const hits = r.ok ? (r.data as unknown[]).length : 0;
    return done({ status: 'limited', summary: `No approved vendor connector documentation is in the library${hits ? ' (only general policy matched)' : ''}. Endpoints, fields, units, cadence and authentication for the real fleet system are unknown and must be confirmed in discovery.`, recommendation: 'Use the discovery checklist on the Connections page. The demo uses the synthetic fgw.v1 schema only.', limitations: ['I do not generate endpoints or fields as if verified.'] });
  }
  if (/map|unmapped|external id/i.test(q)) {
    const ref = q.toUpperCase().match(/\bFGW-[A-Z0-9-]+\b/)?.[0];
    if (ref) {
      const r = call('draft_mapping_candidate', { externalId: ref });
      if (!r.ok) return done({ status: 'denied', summary: r.error.message });
      return done({ status: 'limited', summary: `Draft only: ${r.data.candidates.length ? `possible matches for ${ref} are ${r.data.candidates.map((c: any) => c.assetId).join(', ')}` : `no candidate asset for ${ref}`}. A data steward must verify and confirm.`, facts: r.data.evidence.map((t: string) => ({ text: t, refs: [] })), recommendation: r.data.next, limitations: ['Suggestions are never approved by the assistant; unknown IDs never create assets.'] });
    }
    const m = call('get_mapping_status', {});
    if (!m.ok) return done({ status: 'denied', summary: m.error.message });
    const un = m.data.filter((x: any) => x.status !== 'Confirmed' && x.status !== 'Retired');
    return done({ summary: `${un.length} external reference(s) are not mapped: ${un.slice(0, 5).map((x: any) => x.externalId).join(', ') || 'none'}.`, recommendation: 'Confirm mappings in Integrations › Identity mapping, then reprocess the held events.' });
  }
  const h = call('get_source_freshness', { id: 'INT-FLEET' });
  if (!h.ok) return done({ status: 'denied', summary: h.error.message });
  const f = call('list_failed_events', {});
  const run = call('get_sync_run', {});
  const failed = f.ok ? f.data : [];
  return done({
    summary: `Fleet connection (mock adapter): ${h.data.state}. ${h.data.note}${assetId && /stale/i.test(q) ? ` For ${assetId}, staleness reflects when the source last delivered an accepted reading; it says nothing about whether the equipment is safe or working.` : ''}`,
    facts: [
      { text: `Heartbeat ${h.data.heartbeatH ?? '—'} h ago, last received ${h.data.receivedH ?? '—'} h, last accepted ${h.data.acceptedH ?? '—'} h.`, refs: [{ kind: 'integration', id: 'INT-FLEET' }] },
      ...(run.ok ? [{ text: `Last sync ${run.data.id}: ${run.data.status}, ${run.data.counts.accepted} accepted, ${run.data.counts.duplicate} duplicate, ${run.data.counts.unmapped} unmapped, ${run.data.counts.quarantined} quarantined.`, refs: [] }] : []),
      ...failed.slice(0, 4).map((e: any) => ({ text: `${e.id} ${e.externalId}: ${e.status}. ${e.reason}`, refs: [{ kind: 'sourceEvent', id: e.id }] })),
    ],
    recommendation: failed.length ? 'Review the failed events and reconcile or reprocess them; nothing failed was lost.' : undefined,
    limitations: ['This is a mock connection; no live fleet telemetry exists in the demo.'],
  });
}
