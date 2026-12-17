/**
 * M15 acceptance tests: rule evaluation with evidence, repeat-fault and downtime merge, passive and
 * unmapped coverage, raw-data quality classes, signal dedupe/cooldown/no-longer-matched, review and
 * investigation actions (human-only, no status side effects), rule governance with independent
 * approval and revoke, technician scope, forecast refusal, leakage-free evaluation, agent routing.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { store } from '../data/store';
import { buildSeed } from '../data/seed';
import { setClock } from '../domain/clock';
import { coverage, evaluateBaseline, evaluateRule, forecastFor, ruleOf, signalVisible, syncSignals, telemetryQuality, unionDowntimeHours } from '../domain/intelligence';
import type { User } from '../domain/types';
import { commitPreview, createPreview } from '../services/operations';
import { askAssistant } from '../ai/copilot';
import { invoke } from '../ai/mcp';

const u = (id: string) => store.get().users.find((x) => x.id === id)! as User;
const db = () => store.get();
const asset = (id: string) => db().assets.find((a) => a.id === id)!;
const sig = (assetId: string, ruleId: string) => db().intelSignals.find((s) => s.assetId === assetId && s.ruleId === ruleId)!;
const run = (uid: string, input: Parameters<typeof createPreview>[1]) => { const p = createPreview(u(uid), input, 'UI'); return { p, commit: () => commitPreview(u(uid), p.id, 'UI') }; };
const ALL = { siteIds: ['S-A', 'S-B', 'S-C'], period: '7d' as const };

beforeEach(() => { store._replace(buildSeed(Date.now())); setClock(store.get().clockMs); });

describe('M15 rules and evidence', () => {
  it('flags GPU-024 repeat faults with the exact incidents and no root cause', () => {
    const s = sig('GPU-024', 'IR-REPEAT');
    expect(s.priority).toBe('High');
    expect(s.evidence.map((e) => e.id).sort()).toEqual(['F-088', 'F-096', 'F-101']);
    expect(s.summary).toMatch(/No root cause/);
    expect(asset('GPU-024').availability).toBe('Breakdown');
  });
  it('merges overlapping downtime and treats passive and unmapped assets as not applicable', () => {
    const d = db();
    const t = d.clockMs;
    d.downtime.push({ ...structuredClone(d.downtime.find((x) => !x.planned)!), id: 'DT-T1', assetId: 'GPU-018', start: new Date(t - 10 * 3600e3).toISOString(), end: new Date(t - 4 * 3600e3).toISOString() },
      { ...structuredClone(d.downtime.find((x) => !x.planned)!), id: 'DT-T2', assetId: 'GPU-018', start: new Date(t - 6 * 3600e3).toISOString(), end: new Date(t - 2 * 3600e3).toISOString() });
    expect(unionDowntimeHours(d, 'GPU-018', t - 86400e3, t).hours).toBeCloseTo(8, 5);
    const gap = ruleOf(d, 'IR-GAP')!;
    expect(evaluateRule(d, gap, asset('PST-302')).result).toBe('not applicable');
    expect(evaluateRule(d, gap, asset('PBT-406')).result).toBe('not applicable');
    expect(coverage(d, d.assets).find((c) => c.rule.id === 'IR-GAP')!.eligible).toBeLessThan(d.assets.length);
  });
  it('classifies raw telemetry without writing accepted readings', () => {
    const before = db().meterObs.length;
    const q = Object.fromEntries(telemetryQuality(db()).map((t) => [t.id, t.quality]));
    expect(q['TE-9501']).toBe('Duplicate');
    expect(q['TE-9502']).toBe('Invalid unit');
    expect(q['TE-9503']).toBe('Late (historical only)');
    expect(q['TE-9505']).toBe('Out of order');
    expect(q['TE-9506']).toBe('Unmapped');
    expect(db().meterObs.length).toBe(before);
    expect(sig('GPU-019', 'IR-PLAUS')).toBeTruthy();
  });
  it('is idempotent: re-evaluation never duplicates signals or notifications', () => {
    const d = db(); const n = d.intelSignals.length; const k = d.notifications.length;
    syncSignals(d); syncSignals(d);
    expect(d.intelSignals.length).toBe(n);
    expect(d.notifications.length).toBe(k);
    expect(new Set(d.intelSignals.map((s) => s.dedupeKey)).size).toBe(n);
  });
});

describe('M15 governed review and investigation', () => {
  it('acknowledge, then dismiss requires disposition and reason; no asset change', () => {
    const s = sig('GPU-024', 'IR-REPEAT');
    run('U-SUP-A', { actionType: 'intel_review', target: { kind: 'intelSignal', id: s.id }, params: { decision: 'Acknowledge' } }).commit();
    expect(sig('GPU-024', 'IR-REPEAT').status).toBe('Acknowledged');
    expect(createPreview(u('U-SUP-A'), { actionType: 'intel_review', target: { kind: 'intelSignal', id: s.id }, params: { decision: 'Dismiss' } }, 'UI').checks.some((c) => !c.ok)).toBe(true);
    run('U-SUP-A', { actionType: 'intel_review', target: { kind: 'intelSignal', id: s.id }, params: { decision: 'Dismiss', disposition: 'Data issue', reason: 'Duplicate reports' } }).commit();
    expect(sig('GPU-024', 'IR-REPEAT').status).toBe('Dismissed');
    expect(asset('GPU-024').availability).toBe('Breakdown');
  });
  it('opens a case linking existing open jobs instead of a new job, then records an outcome', () => {
    const s = sig('GPU-024', 'IR-REPEAT');
    const jobs = db().workOrders.length;
    const r = run('U-SUP-A', { actionType: 'intel_case', target: { kind: 'intelSignal', id: s.id }, params: { ownerUserId: 'U-SUP-A', notes: 'Check the three output faults against job records' } }).commit();
    const c = db().intelCases.find((x) => x.id === r.resultRef)!;
    expect(db().workOrders.length).toBe(jobs);
    expect(sig('GPU-024', 'IR-REPEAT').status).toBe('Investigating');
    expect(createPreview(u('U-SUP-A'), { actionType: 'intel_case', target: { kind: 'intelSignal', id: s.id }, params: { ownerUserId: 'U-SUP-A', notes: 'Second case attempt here' } }, 'UI').checks.some((x) => !x.ok)).toBe(true);
    run('U-MM', { actionType: 'intel_outcome', target: { kind: 'intelCase', id: c.id }, params: { outcome: 'Confirmed finding', evidence: 'Inspection on WO record confirmed output trips' } }).commit();
    expect(db().intelCases.find((x) => x.id === c.id)!.status).toBe('Closed');
    expect(sig('GPU-024', 'IR-REPEAT').disposition).toBe('Real finding');
  });
  it('MCP can preview but never commit an intelligence action', () => {
    const s = sig('GPU-024', 'IR-REPEAT');
    const r = invoke(u('U-SUP-A'), 'preview_signal_review', { signalId: s.id, decision: 'Acknowledge' }, 'maintenance');
    expect(r.ok).toBe(true);
    expect(() => commitPreview(u('U-SUP-A'), (r as { data: { id: string } }).data.id, 'MCP')).toThrow();
    expect(sig('GPU-024', 'IR-REPEAT').status).toBe('Open');
  });
});

describe('M15 rule governance and scope', () => {
  it('a new version needs a different approver, supersedes the old, and revoke makes signals historical', () => {
    const d = run('U-MM', { actionType: 'intel_rule', target: { kind: 'intelRule', id: 'IR-REPEAT@1' }, params: { op: 'draft', lookbackDays: 90, threshold: 3, reason: 'Wider window review' } });
    expect(d.p.proposedChanges.join(' ')).toMatch(/Impact on current records/);
    const ref = d.commit().resultRef;
    expect(createPreview(u('U-MM'), { actionType: 'intel_rule', target: { kind: 'intelRule', id: ref }, params: { op: 'approve' } }, 'UI').checks.find((c) => c.label.startsWith('Approver'))!.ok).toBe(false);
    run('U-ADM', { actionType: 'intel_rule', target: { kind: 'intelRule', id: ref }, params: { op: 'approve' } }).commit();
    expect(db().intelRules.find((r) => r.id === 'IR-REPEAT' && r.version === 1)!.state).toBe('Superseded');
    run('U-MM', { actionType: 'intel_rule', target: { kind: 'intelRule', id: ref }, params: { op: 'revoke', reason: 'Parameters not validated' } }).commit();
    expect(db().intelSignals.filter((s) => s.ruleId === 'IR-REPEAT' && s.ruleVersion === 2).every((s) => s.status === 'Historical (rule revoked)')).toBe(true);
  });
  it('technicians see only assets on their assigned jobs; customers see nothing', () => {
    const tec = u('U-TEC');
    const mine = new Set(db().workOrders.filter((w) => w.assignedTechnicianId === tec.technicianId && !['Closed', 'Cancelled'].includes(w.status)).map((w) => w.assetId));
    for (const s of db().intelSignals) expect(signalVisible(db(), tec, s)).toBe(mine.has(s.assetId) && s.siteId === 'S-A');
    expect(signalVisible(db(), u('U-CUS'), sig('GPU-024', 'IR-REPEAT'))).toBe(false);
  });
});

describe('M15 forecasting, evaluation and assistant', () => {
  it('refuses a forecast without a validated model and the evaluation is leakage-free with an insufficient-sample note', () => {
    expect(forecastFor(db(), asset('GPU-024')).available).toBe(false);
    const e = evaluateBaseline(db(), db().clockMs - 30 * 86400e3);
    expect(e.leakageFree).toBe(true);
    expect(e.sufficient).toBe(false);
  });
  it('routes signal and prediction questions to the intelligence agent', () => {
    const a = askAssistant(u('U-MM'), 'Why is GPU-024 flagged?', ALL, { persist: false }).answer;
    expect(a.agent).toBe('equipment_intel');
    expect(a.summary).toMatch(/SIG-\d+/);
    const p = askAssistant(u('U-MM'), 'Predict the next failure date for GPU-024', ALL, { persist: false }).answer;
    expect(p.status).toBe('limited');
    expect(p.summary).toMatch(/no trustworthy failure estimate/i);
  });
});
