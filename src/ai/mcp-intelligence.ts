/**
 * M15 intelligence MCP tools. Read tools return actual scoped records with freshness and unknowns;
 * draft tools return editable text or exact M05/M15 preview parameters. None commits: review,
 * cases, outcomes, rule changes and job drafts are confirmed by a person (INTEL_HUMAN_ONLY, M05).
 */
import { DAY, ms, nowMs } from '../domain/clock';
import { assetVisible, isPassive, primaryMeter, telemetryStatus } from '../domain/equipment';
import { evaluateBaseline, forecastFor, LIVE, ruleOf, signalVisible, telemetryQuality, unionDowntimeHours } from '../domain/intelligence';
import { incCategory } from '../domain/incidents';
import { pmState } from '../domain/metrics';
import { inScope } from '../domain/rbac';
import { isOpen } from '../domain/workflow';
import type { DB, IntelSignal, User } from '../domain/types';
import { ActionError } from '../services/errors';
import { createPreview } from '../services/operations';
import type { ToolDef } from './mcp';

const guard = (db: DB, user: User, id: string) => {
  const a = db.assets.find((x) => x.id === String(id ?? '').toUpperCase());
  if (!a) throw new ActionError('not_found', `Asset ${id} not found.`);
  if (user.role === 'customer' || !assetVisible(db, user, a) || (user.role === 'technician' && !signalVisible(db, user, { assetId: a.id, siteId: a.siteId }))) throw new ActionError('unauthorized', `Asset ${id} is outside your authorized scope.`);
  return a;
};
export const sigGuard = (db: DB, user: User, id: string): IntelSignal => { const s = db.intelSignals.find((x) => x.id === String(id ?? '').toUpperCase()); if (!s || !signalVisible(db, user, s)) throw new ActionError('not_found', `Signal ${id} not found in your scope.`); return s; };
export const explain = (db: DB, s: IntelSignal) => {
  const rule = ruleOf(db, s.ruleId, s.ruleVersion);
  return { signal: s.id, asset: s.assetId, status: s.status, rule: `${s.ruleId} v${s.ruleVersion}`, ruleState: rule?.state, criterion: rule?.criterion, params: rule?.params, environment: rule?.environment, observed: s.summary, factors: s.factors, evidence: s.evidence, unknowns: s.unknowns, window: [s.windowFrom, s.windowTo],
    limitations: ['Advisory signal from a demo rule with invented parameters.', 'No root cause, probability or safety judgement is implied.', 'Asset status, PM due dates and release are unchanged by this signal.'] };
};

export const INTEL_TOOLS: ToolDef[] = [
  { name: 'get_asset_signals', mode: 'read', permission: 'intel.view', input: 'asset_id', output: 'Recorded status, live and past signals, telemetry freshness', description: 'Recorded status is shown separately from advisory signals.',
    run: (db, user, a: { assetId: string }) => { const x = guard(db, user, a.assetId); return { asset: x.id, recordedStatus: x.availability, telemetry: telemetryStatus(db, x), lastReading: x.meterReadAt ?? null, signals: db.intelSignals.filter((s) => s.assetId === x.id).map((s) => ({ id: s.id, rule: `${s.ruleId} v${s.ruleVersion}`, status: s.status, priority: s.priority, summary: s.summary })) }; },
    summarize: (r) => `${r.asset}: ${r.signals.filter((s: { status: string }) => ['Open', 'Acknowledged', 'Investigating'].includes(s.status)).length} live signal(s)` },
  { name: 'get_telemetry_series', mode: 'read', permission: 'intel.view', input: 'asset_id, days (≤ 30)', output: 'Accepted readings and raw events with quality, unit and coverage', description: 'Bounded window. Missing periods stay missing; passive assets return not applicable.',
    run: (db, user, a: { assetId: string; days?: number }) => {
      const x = guard(db, user, a.assetId);
      if (isPassive(db, x)) return { asset: x.id, applicable: false, note: 'Non-powered: no operating-hour meter (not applicable, not zero).', readings: [], raw: [] };
      const days = Math.min(30, Math.max(1, Number(a.days ?? 14)));
      const since = nowMs() - days * DAY;
      const m = primaryMeter(db, x);
      const q = telemetryQuality(db);
      return { asset: x.id, applicable: true, meter: m ? `${m.label} (${m.unit ?? 'calendar'})` : null, days, readings: db.meterObs.filter((o) => o.assetId === x.id && ms(o.measuredAt) >= since).map((o) => ({ id: o.id, at: o.measuredAt, value: o.value, unit: o.unit, quality: o.quality })),
        raw: db.telemetry.filter((t) => t.assetId === x.id && t.kind === 'meter' && ms(t.receivedAt) >= since).map((t) => ({ id: t.id, at: t.occurredAt, received: t.receivedAt, value: t.value, unit: t.unit, quality: q.find((y) => y.id === t.id)?.quality })), source: 'Simulated fleet gateway (M17 mock)' };
    }, summarize: (r) => (r.applicable ? `${r.readings.length} reading(s), ${r.raw.length} raw event(s)` : 'not applicable') },
  { name: 'get_repeat_faults', mode: 'read', permission: 'intel.view', input: 'asset_id, days?', output: 'Recorded incidents grouped by recorded category with IDs and dates', description: 'Duplicates and cancelled reports are excluded. No cause inferred.',
    run: (db, user, a: { assetId: string; days?: number }) => { const x = guard(db, user, a.assetId); const since = nowMs() - Number(a.days ?? 60) * DAY; const g: Record<string, string[]> = {}; for (const f of db.faults.filter((f) => f.assetId === x.id && !['Duplicate', 'Cancelled'].includes(f.status) && ms(f.reportedAt) >= since)) (g[incCategory(f)] ??= []).push(`${f.id} ${f.reportedAt.slice(0, 10)}`); return { asset: x.id, days: Number(a.days ?? 60), groups: g }; },
    summarize: (r) => `${Object.values(r.groups).flat().length} incident(s)` },
  { name: 'get_asset_downtime', mode: 'read', permission: 'intel.view', input: 'asset_id, days?', output: 'Unplanned unavailable hours with overlaps merged', description: 'Union of intervals; open intervals counted up to now.',
    run: (db, user, a: { assetId: string; days?: number }) => { const x = guard(db, user, a.assetId); const days = Number(a.days ?? 30); return { asset: x.id, days, ...unionDowntimeHours(db, x.id, nowMs() - days * DAY, nowMs()) }; }, summarize: (r) => `${r.hours.toFixed(1)} h in ${r.days} days` },
  { name: 'get_pm_occurrences', mode: 'read', permission: 'intel.view', input: 'asset_id', output: 'Approved PM occurrences with original due target and state', description: 'Due dates are from M04 and never changed here.',
    run: (db, user, a: { assetId: string }) => { const x = guard(db, user, a.assetId); return db.pmInstances.filter((i) => i.assetId === x.id && i.status === 'Scheduled').map((i) => ({ id: i.id, dueAt: i.dueAt, state: pmState(i), job: i.workOrderId ?? null })); }, summarize: (r) => `${r.length} occurrence(s)` },
  { name: 'get_signal_explanation', mode: 'read', permission: 'intel.view', input: 'signal_id', output: 'Rule version, criterion, factors, evidence, unknowns and limitations', description: 'Observed facts only.',
    run: (db, user, a: { signalId: string }) => explain(db, sigGuard(db, user, a.signalId)), summarize: (r) => `${r.signal} ${r.rule}` },
  { name: 'get_data_quality', mode: 'read', permission: 'intel.view', input: 'none', output: 'Raw event quality, held readings and stale streams in your scope', description: 'Data issues are not equipment faults.',
    run: (db, user) => { const vis = (id: string) => { const x = db.assets.find((y) => y.id === id); return !!x && inScope(user, db, x.siteId); }; return { events: telemetryQuality(db).filter((t) => t.assetId ? vis(t.assetId) : user.role === 'admin' || user.role === 'maint_manager'), held: db.meterObs.filter((o) => o.quality === 'Held for review' && vis(o.assetId)).map((o) => ({ id: o.id, assetId: o.assetId, reason: o.reason })), stale: db.assets.filter((x) => vis(x.id) && telemetryStatus(db, x) === 'Stale').map((x) => ({ assetId: x.id, lastReading: x.meterReadAt })) }; },
    summarize: (r) => `${r.events.filter((e: { quality: string }) => e.quality !== 'Valid (pending acceptance)').length} raw issue(s), ${r.held.length} held, ${r.stale.length} stale` },
  { name: 'get_investigation_context', mode: 'read', permission: 'intel.view', input: 'signal_id', output: 'Open jobs, incidents, holds and case on the asset', description: 'Used to avoid duplicate jobs.',
    run: (db, user, a: { signalId: string }) => { const s = sigGuard(db, user, a.signalId); return { signal: s.id, asset: s.assetId, openJobs: db.workOrders.filter((w) => w.assetId === s.assetId && isOpen(w.status)).map((w) => ({ id: w.id, type: w.type, status: w.status })), activeIncidents: db.faults.filter((f) => f.assetId === s.assetId && ['Open', 'Linked to work order'].includes(f.status)).map((f) => f.id), holds: db.holds.filter((h) => h.assetId === s.assetId && h.state === 'Active').map((h) => h.id), case: s.caseId ?? null }; },
    summarize: (r) => `${r.openJobs.length} open job(s)` },
  { name: 'get_model_evaluation', mode: 'read', permission: 'intel.view', input: 'cutoff_days_ago?, horizon_days?', output: 'Sandbox baseline metrics on a temporal split with sample size', description: 'Synthetic sandbox only; no deployed model.',
    run: (db, _u, a: { cutoffDaysAgo?: number; horizonDays?: number }) => ({ model: db.modelVersions[0], ...evaluateBaseline(db, nowMs() - Number(a.cutoffDaysAgo ?? 30) * DAY, Number(a.horizonDays ?? 30)) }), summarize: (r) => `n=${r.n}, positives=${r.positives}${r.sufficient ? '' : ' (insufficient)'}` },
  { name: 'get_asset_forecast', mode: 'read', permission: 'intel.view', input: 'asset_id', output: 'Unavailable unless a validated model is deployed, plus known facts', description: 'Never returns a probability without a validated model.',
    run: (db, user, a: { assetId: string }) => forecastFor(db, guard(db, user, a.assetId)), summarize: (r) => (r.available ? 'forecast' : 'unavailable') },
  { name: 'draft_investigation', mode: 'read', permission: 'intel.view', input: 'signal_id', output: 'Editable investigation notes from the evidence (not saved)', description: 'Draft only; opening a case needs a person to confirm.',
    run: (db, user, a: { signalId: string }) => { const s = sigGuard(db, user, a.signalId); return { signal: s.id, notes: `Review ${s.assetId}: ${s.summary} Evidence: ${s.evidence.map((e) => e.id).join(', ')}. Check source records and approved references; record findings. No cause assumed.` }; }, summarize: (r) => `draft for ${r.signal}` },
  { name: 'draft_work_order', mode: 'read', permission: 'intel.view', input: 'signal_id', output: 'Exact wo_create_draft parameters, or the open job that already covers the asset', description: 'Never creates a job; M05 preview checks duplicates.',
    run: (db, user, a: { signalId: string }) => { const s = sigGuard(db, user, a.signalId); const open = db.workOrders.filter((w) => w.assetId === s.assetId && isOpen(w.status)); return open.length ? { signal: s.id, existing: open.map((w) => w.id), params: null } : { signal: s.id, existing: [], params: { assetId: s.assetId, type: 'Investigation', priority: s.priority === 'High' ? 'P2' : 'P3', source: 'Manual request', title: `Investigate ${s.kind.replace('_', ' ')} signal ${s.id}`, scope: `Follow-up from ${s.id} (${s.ruleId} v${s.ruleVersion}): ${s.summary}`, estimatedHours: 2, aiDrafted: true } }; },
    summarize: (r) => (r.params ? 'draft parameters' : `covered by ${r.existing.join(', ')}`) },
  { name: 'draft_data_quality_followup', mode: 'read', permission: 'intel.view', input: 'event_or_reading_id', output: 'Editable reconciliation note for the data owner', description: 'No raw event or reading is edited.',
    run: (db, user, a: { id: string }) => { const q = telemetryQuality(db).find((t) => t.id === a.id); const o = db.meterObs.find((x) => x.id === a.id); const aid = q?.assetId ?? o?.assetId; const ok = aid ? (() => { try { guard(db, user, aid); return true; } catch { return false; } })() : ['admin', 'maint_manager'].includes(user.role); if ((!q && !o) || !ok) throw new ActionError('not_found', `${a.id} not found in your scope.`); return { id: a.id, note: `Please reconcile ${a.id}: ${q ? `${q.quality}. ${q.detail}` : `${o!.quality}. ${o!.reason ?? ''}`} Owner: fleet integration (M17) / meter review (M02). No value has been changed.` }; }, summarize: () => 'draft note' },
  { name: 'draft_intelligence_report', mode: 'read', permission: 'intel.view', input: 'none', output: 'Factual summary of live signals in your scope', description: 'Counts from records only; no accuracy claims.',
    run: (db, user) => { const live = db.intelSignals.filter((s) => LIVE(s) && signalVisible(db, user, s)); const by: Record<string, number> = {}; for (const s of live) by[s.ruleId] = (by[s.ruleId] ?? 0) + 1; return { live: live.length, byRule: by, text: `${live.length} live advisory signal(s) in scope: ${Object.entries(by).map(([k, v]) => `${k} ${v}`).join(', ') || 'none'}. Signals are investigation prompts, not failures.` }; }, summarize: (r) => `${r.live} live` },
  { name: 'preview_signal_review', mode: 'preview', permission: 'intel.review', input: 'signal_id, decision, disposition?, reason?', output: 'Persisted preview; a person confirms in the UI', description: 'Never confirms by itself.',
    run: (_db, user, a: { signalId: string; decision: string; disposition?: string; reason?: string }) => createPreview(user, { actionType: 'intel_review', target: { kind: 'intelSignal', id: String(a.signalId) }, params: { decision: a.decision, disposition: a.disposition, reason: a.reason } }, 'MCP'), summarize: (r) => `${r.id}` },
];
