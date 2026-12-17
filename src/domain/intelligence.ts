/**
 * M15 equipment intelligence (pure, deterministic). Versioned demo rules run over accepted shared
 * records (incidents, meter readings, downtime, PM occurrences, jobs, holds) and return matched,
 * unmatched, unknown or not applicable with the exact factors and source records. Rule results are
 * advisory signals: they never change asset status, PM due dates, jobs, rental readiness or release,
 * and are never turned into a probability or health score. Thresholds are invented demo parameters.
 */
import { DAY, HOUR, ms, nowMs } from './clock';
import { isPassive, isTelemetryStale, lastAccepted, modelOf, primaryMeter } from './equipment';
import { incCategory } from './incidents';
import { mergeIntervals, pmState } from './metrics';
import { can, inScope } from './rbac';
import { isOpen } from './workflow';
import type { Asset, DB, IntelFactor, IntelRule, IntelSignal, RecordRef, User } from './types';

export type RuleResult = { result: 'matched' | 'unmatched' | 'unknown' | 'not applicable'; summary: string; factors: IntelFactor[]; evidence: RecordRef[]; unknowns: string[]; windowKey: string; from: number; to: number };
const iso = (t: number) => new Date(t).toISOString();
const day = (t: string) => t.slice(0, 10);
const r = (result: RuleResult['result'], summary: string, extra: Partial<RuleResult> = {}): RuleResult => ({ result, summary, factors: [], evidence: [], unknowns: [], windowKey: '', from: 0, to: 0, ...extra });

export const ruleApplies = (rule: IntelRule, a: Asset) => rule.appliesTo === 'ALL' || rule.appliesTo.includes(a.typeId);
export const activeRules = (db: DB) => db.intelRules.filter((x) => x.state === 'Active');
export const ruleOf = (db: DB, id: string, version?: number) => db.intelRules.find((x) => x.id === id && (version === undefined ? x.state === 'Active' : x.version === version));

/** Unplanned unavailable hours for one asset in [a, b), overlapping intervals merged (no double counting). */
export function unionDowntimeHours(db: DB, assetId: string, a: number, b: number) {
  const iv = mergeIntervals(db.downtime.filter((d) => d.assetId === assetId && !d.planned).map((d) => [Math.max(ms(d.start), a), Math.min(d.end ? ms(d.end) : b, b)] as [number, number]).filter(([x, y]) => y > x));
  return { hours: iv.reduce((n, [x, y]) => n + (y - x) / HOUR, 0), open: db.downtime.some((d) => d.assetId === assetId && !d.planned && !d.end && ms(d.start) < b), intervals: iv.length };
}

/** Raw telemetry measurement quality (M17 owns ingestion; M15 only classifies, never writes accepted readings). */
export type TelemetryQuality = 'Valid (pending acceptance)' | 'Duplicate' | 'Invalid unit' | 'Late (historical only)' | 'Out of order' | 'Future clock' | 'Unmapped';
export function telemetryQuality(db: DB, at = nowMs()) {
  const seen = new Set<string>();
  const lastSeq = new Map<string, number>();
  const out: { id: string; assetId: string; quality: TelemetryQuality; detail: string }[] = [];
  for (const e of [...db.telemetry].filter((x) => x.kind === 'meter' && x.value !== undefined).sort((x, y) => x.receivedAt.localeCompare(y.receivedAt) || x.id.localeCompare(y.id))) {
    const key = `${e.source}|${e.externalId}`;
    const a = db.assets.find((x) => x.id === e.assetId);
    const meter = a ? primaryMeter(db, a) : undefined;
    const last = a && meter ? lastAccepted(db, a.id, meter.id) : undefined;
    let q: TelemetryQuality = 'Valid (pending acceptance)', detail = `${e.value} ${e.unit ?? ''}`.trim();
    if (!a) { q = 'Unmapped'; detail = `External ref ${e.externalAssetRef} has no confirmed mapping`; }
    else if (seen.has(key)) { q = 'Duplicate'; detail = `Same source event ${e.externalId} already received; ignored`; }
    else if (ms(e.occurredAt) > Math.max(ms(e.receivedAt), at) + 5 * 60_000) { q = 'Future clock'; detail = `Event time ${e.occurredAt} is after receipt`; }
    else if (!meter?.unit || e.unit !== meter.unit) { q = 'Invalid unit'; detail = `Unit "${e.unit ?? 'none'}" does not match ${meter?.label ?? 'meter'} (${meter?.unit ?? 'no reading'}); no value inferred`; }
    else if (e.sequence !== undefined && (lastSeq.get(key.split('|')[0] + a.id) ?? -1) > e.sequence) { q = 'Out of order'; detail = `Sequence ${e.sequence} arrived after a later sequence`; }
    else if (last && ms(e.occurredAt) < ms(last.measuredAt)) { q = 'Late (historical only)'; detail = `Measured ${e.occurredAt}, older than accepted ${last.id} (${last.measuredAt}); current value not overwritten`; }
    seen.add(key);
    if (a && e.sequence !== undefined) lastSeq.set(e.source + a.id, Math.max(lastSeq.get(e.source + a.id) ?? -1, e.sequence));
    out.push({ id: e.id, assetId: e.assetId, quality: q, detail });
  }
  return out;
}

/** Run one rule on one asset as of `at`, using only records at or before `at`. */
export function evaluateRule(db: DB, rule: IntelRule, a: Asset, at = nowMs()): RuleResult {
  if (!ruleApplies(rule, a)) return r('not applicable', `Rule applies to ${(rule.appliesTo as string[]).join(', ')} only`);
  const from = at - rule.params.lookbackDays * DAY;
  const win = { from, to: at };
  switch (rule.kind) {
    case 'repeat_fault': {
      const groups = new Map<string, typeof db.faults>();
      for (const f of db.faults) if (f.assetId === a.id && !['Duplicate', 'Cancelled'].includes(f.status) && ms(f.reportedAt) >= from && ms(f.reportedAt) <= at) groups.set(incCategory(f), [...(groups.get(incCategory(f)) ?? []), f]);
      const [cat, inc] = [...groups.entries()].sort((x, y) => y[1].length - x[1].length)[0] ?? ['', []];
      const n = inc.length;
      const sorted = [...inc].sort((x, y) => x.reportedAt.localeCompare(y.reportedAt));
      const factors = [{ key: 'Recorded incidents in category', value: n, unit: 'incidents' }, { key: 'Category (as recorded)', value: cat || 'none' }, { key: 'Lookback', value: rule.params.lookbackDays, unit: 'days' }, { key: 'Criterion', value: `≥ ${rule.params.threshold}` }, { key: 'Dates', value: sorted.map((f) => day(f.reportedAt)).join(', ') || '—' }];
      return r(n >= rule.params.threshold ? 'matched' : 'unmatched', `Observed ${n} recorded "${cat || 'any'}" incident(s) in ${rule.params.lookbackDays} days (criterion ≥ ${rule.params.threshold}). No root cause is inferred.`,
        { ...win, factors, evidence: sorted.map((f) => ({ kind: 'fault' as const, id: f.id })), windowKey: `${cat}:${sorted[0]?.id ?? ''}`, unknowns: ['Unreported faults are not visible to this rule.'] });
    }
    case 'meter_gap': {
      if (isPassive(db, a)) return r('not applicable', 'Non-powered equipment has no operating-hour meter; not applicable is not zero.');
      if (!a.telemetrySourceId) return r('not applicable', 'No confirmed fleet mapping; manual readings only.');
      if (db.integrations.find((i) => i.id === 'INT-FLEET')?.health === 'Down') return r('unknown', 'Fleet integration is down; data freshness cannot be judged.', { unknowns: ['Fleet integration unavailable'] });
      const age = a.meterReadAt ? (at - ms(a.meterReadAt)) / HOUR : null;
      const stale = isTelemetryStale(db, a, at);
      return r(stale ? 'matched' : 'unmatched', stale ? `No accepted fleet reading for ${age === null ? 'an unknown period' : `${Math.round(age)} h`} (expected within ${rule.params.threshold} h). Data is stale or unknown; this is not an equipment fault.` : 'Fleet data is current.',
        { ...win, factors: [{ key: 'Last accepted reading', value: a.meterReadAt ?? 'none' }, { key: 'Age', value: age === null ? null : Math.round(age), unit: 'h' }, { key: 'Expected cadence', value: rule.params.threshold, unit: 'h' }], evidence: [{ kind: 'asset', id: a.id }], windowKey: `stale:${a.meterReadAt ?? 'never'}`, unknowns: ['Operating hours since the last reading are unknown.'] });
    }
    case 'meter_plausibility': {
      const meter = primaryMeter(db, a);
      if (!meter?.unit) return r('not applicable', 'No reading meter on this model (calendar-only).');
      const held = db.meterObs.filter((o) => o.assetId === a.id && o.quality === 'Held for review' && ms(o.receivedAt) <= at);
      const bad = telemetryQuality(db, at).filter((t) => t.assetId === a.id && t.quality === 'Invalid unit');
      const ev: RecordRef[] = [...held.map((o) => ({ kind: 'meterObs' as const, id: o.id })), ...bad.map((t) => ({ kind: 'telemetry' as const, id: t.id }))];
      return r(ev.length ? 'matched' : 'unmatched', ev.length ? `${held.length} reading(s) held for review${held[0]?.reason ? ` (${held[0].reason})` : ''}${bad.length ? `; ${bad.length} event(s) with an invalid unit` : ''}. Route to reconciliation; no corrected value is assumed.` : 'No held or invalid readings.',
        { ...win, factors: [{ key: 'Held readings', value: held.length }, { key: 'Invalid-unit events', value: bad.length }, { key: 'Meter', value: `${meter.label} (${meter.unit})` }], evidence: ev, windowKey: ev.map((x) => x.id).join('+') });
    }
    case 'downtime_change': {
      const cur = unionDowntimeHours(db, a.id, from, at);
      const prev = unionDowntimeHours(db, a.id, from - rule.params.lookbackDays * DAY, from);
      const matched = cur.hours >= rule.params.threshold && cur.hours > prev.hours;
      return r(matched ? 'matched' : 'unmatched', `Unplanned unavailable ${cur.hours.toFixed(1)} h in the last ${rule.params.lookbackDays} days vs ${prev.hours.toFixed(1)} h in the previous ${rule.params.lookbackDays} days (overlaps merged). No cause is implied.`,
        { ...win, factors: [{ key: 'Current window', value: Number(cur.hours.toFixed(1)), unit: 'h' }, { key: 'Previous window', value: Number(prev.hours.toFixed(1)), unit: 'h' }, { key: 'Criterion', value: `≥ ${rule.params.threshold} h and higher than previous` }], evidence: db.downtime.filter((d) => d.assetId === a.id && !d.planned && (d.end ? ms(d.end) : at) >= from).map((d) => ({ kind: 'downtime' as const, id: d.id })), windowKey: `dt:${day(iso(from))}`, unknowns: cur.open ? ['An interval is still open; counted up to now.'] : [] });
    }
    case 'pm_risk': {
      const due = db.pmInstances.filter((i) => i.assetId === a.id && i.status === 'Scheduled' && ['Overdue', 'Due today'].includes(pmState(i, at)));
      const risky = due.filter((i) => pmState(i, at) === 'Overdue' || !i.workOrderId);
      return r(risky.length ? 'matched' : 'unmatched', risky.length ? risky.map((i) => `${i.id} ${pmState(i, at).toLowerCase()} (approved due ${day(i.dueAt)}${i.workOrderId ? `, job ${i.workOrderId}` : ', no job'})`).join('; ') + '. The approved interval and due date are unchanged.' : 'No overdue or unplanned due PM.',
        { ...win, factors: risky.map((i) => ({ key: i.id, value: `${pmState(i, at)} · due ${day(i.dueAt)}` })), evidence: risky.map((i) => ({ kind: 'pmInstance' as const, id: i.id })), windowKey: risky.map((i) => i.id).join('+') });
    }
    case 'repeat_corrective': {
      const jobs = db.workOrders.filter((w) => w.assetId === a.id && w.type === 'Corrective' && w.status !== 'Cancelled' && ms(w.createdAt) >= from && ms(w.createdAt) <= at).sort((x, y) => x.createdAt.localeCompare(y.createdAt));
      const active = jobs.filter((w) => isOpen(w.status));
      return r(jobs.length >= rule.params.threshold ? 'matched' : 'unmatched', `${jobs.length} corrective job(s) in ${rule.params.lookbackDays} days (criterion ≥ ${rule.params.threshold}).${active.length ? ` ${active.map((w) => w.id).join(', ')} still open, so a new job would duplicate it.` : ' Candidate for one follow-up review, not a duplicate order.'}`,
        { ...win, factors: [{ key: 'Corrective jobs', value: jobs.length }, { key: 'Open now', value: active.map((w) => w.id).join(', ') || 'none' }], evidence: jobs.map((w) => ({ kind: 'workOrder' as const, id: w.id })), windowKey: jobs[0]?.id ?? '' });
    }
    case 'release_dependency': {
      const holds = db.holds.filter((h) => h.assetId === a.id && h.state === 'Active');
      const awaiting = a.availability === 'Awaiting Authorized Release';
      return r(holds.length || awaiting ? 'matched' : 'unmatched', `${awaiting ? 'Awaiting authorized release in M08. ' : ''}${holds.length ? `${holds.length} active equipment hold(s). ` : ''}Shown as a blocker only; release eligibility is never predicted.`,
        { ...win, factors: [{ key: 'Availability (recorded)', value: a.availability }, { key: 'Active holds', value: holds.map((h) => h.id).join(', ') || 'none' }], evidence: [{ kind: 'asset', id: a.id }, ...holds.map((h) => ({ kind: 'hold' as const, id: h.id }))], windowKey: `${a.availability}:${holds.map((h) => h.id).join('+')}` });
    }
  }
}

/** Upsert signals from active rules. Deduped by asset + rule@version + window; notifications respect cooldown. Idempotent. */
export function syncSignals(d: DB, at = d.clockMs) {
  if (!d.intelRules) return;
  const matched = new Set<string>();
  const now = iso(at);
  for (const rule of activeRules(d)) for (const a of d.assets.filter((x) => x.lifecycle === 'Active')) {
    const res = evaluateRule(d, rule, a, at);
    if (res.result !== 'matched') continue;
    const key = `${a.id}|${rule.id}@${rule.version}|${res.windowKey}`;
    matched.add(key);
    const ex = d.intelSignals.find((s) => s.dedupeKey === key);
    if (ex) {
      const grew = res.evidence.some((e) => !ex.evidence.some((x) => x.kind === e.kind && x.id === e.id));
      if (grew) { ex.evidence = res.evidence; ex.factors = res.factors; ex.summary = res.summary; ex.occurrences++; ex.lastEvaluatedAt = now; ex.version++; }
      if (ex.status === 'No longer matched') { ex.status = 'Open'; ex.version++; ex.history.push({ at: now, by: 'SYSTEM', action: 'Matched again' }); }
      continue;
    }
    const n = d.intelSignals.length + 1;
    const s: IntelSignal = { id: `SIG-${String(n).padStart(3, '0')}`, dedupeKey: key, assetId: a.id, siteId: a.siteId, customerId: a.customerId, ruleId: rule.id, ruleVersion: rule.version, kind: rule.kind, priority: rule.priority,
      summary: res.summary, factors: res.factors, evidence: res.evidence, unknowns: res.unknowns, windowFrom: iso(res.from), windowTo: iso(res.to), firstAt: now, lastEvaluatedAt: now, occurrences: 1, status: 'Open', version: 1, history: [{ at: now, by: 'SYSTEM', action: `Created by ${rule.id} v${rule.version}` }] };
    // Cooldown: one notification per asset+rule within the window, however many signals recur.
    const nk = `intel:${a.id}:${rule.id}`;
    const recent = d.notifications.find((x) => x.dedupeKey.startsWith(`${nk}:`) && at - ms(x.at) < rule.cooldownHours * HOUR);
    if (!recent && ['High', 'Medium'].includes(rule.priority)) {
      d.notifications.push({ id: `N-${String((d.counters.N = (d.counters.N ?? d.notifications.length) + 1)).padStart(3, '0')}`, at: now, toRole: 'supervisor', toSiteId: a.siteId, ruleId: 'AR-100', title: `Intelligence signal on ${a.id}: ${rule.name}`, body: `${res.summary} Advisory only; review in Equipment Intelligence.`, severity: rule.priority === 'High' ? 'warning' : 'info', link: { kind: 'asset', id: a.id }, read: false, dedupeKey: `${nk}:${s.id}` });
      s.lastNotifiedAt = now;
    }
    d.intelSignals.push(s);
  }
  for (const s of d.intelSignals) {
    const rule = ruleOf(d, s.ruleId, s.ruleVersion);
    if (rule?.state === 'Revoked' && s.status !== 'Historical (rule revoked)') { s.status = 'Historical (rule revoked)'; s.version++; s.history.push({ at: now, by: 'SYSTEM', action: 'Rule version revoked; kept as history' }); continue; }
    if (rule?.state === 'Active' && ['Open', 'Acknowledged'].includes(s.status) && !matched.has(s.dedupeKey)) { s.status = 'No longer matched'; s.version++; s.history.push({ at: now, by: 'SYSTEM', action: 'Criterion no longer met by current records' }); }
  }
}

/** Technicians see signals only on assets of their own assigned jobs; others by site scope. Customers never. */
export function signalVisible(db: DB, user: User, s: Pick<IntelSignal, 'assetId' | 'siteId'>) {
  if (!can(user.role, 'intel.view') || !inScope(user, db, s.siteId)) return false;
  if (user.role === 'technician') return db.workOrders.some((w) => w.assetId === s.assetId && w.assignedTechnicianId === user.technicianId && isOpen(w.status));
  return true;
}
export const LIVE = (s: IntelSignal) => ['Open', 'Acknowledged', 'Investigating'].includes(s.status);

/** Assets each rule can actually evaluate (denominator), not the whole fleet. */
export function coverage(db: DB, assets: Asset[], at = nowMs()) {
  return activeRules(db).map((rule) => {
    const res = assets.map((a) => evaluateRule(db, rule, a, at).result);
    return { rule, eligible: res.filter((x) => x !== 'not applicable').length, unknown: res.filter((x) => x === 'unknown').length, matched: res.filter((x) => x === 'matched').length, total: assets.length };
  });
}

/** Forecasts need a validated, deployed model. None exists in the demo, so the answer is always "unavailable" with known facts. */
export function forecastFor(db: DB, a: Asset, at = nowMs()) {
  const mv = db.modelVersions.find((m) => m.mode === 'Advisory pilot');
  const incidents = db.faults.filter((f) => f.assetId === a.id && ms(f.reportedAt) <= at && !['Duplicate', 'Cancelled'].includes(f.status)).length;
  return {
    available: false as const,
    reason: mv ? 'The advisory model has insufficient coverage for this asset.' : `No validated model is deployed; the only model (${db.modelVersions[0]?.id ?? 'none'}) runs in a synthetic shadow sandbox. No failure probability or date is given.`,
    known: [`${incidents} recorded incident(s) in history`, ...db.pmInstances.filter((i) => i.assetId === a.id && i.status === 'Scheduled').map((i) => `${i.id} approved due ${day(i.dueAt)} (${pmState(i, at)})`), `Model: ${modelOf(db, a)?.model ?? 'unknown'}`],
  };
}

/** Sandbox evaluation of the transparent baseline with a strict temporal split: features use only events before the cutoff. */
export function evaluateBaseline(db: DB, cutoff: number, horizonDays = 30, featureDays = 60) {
  const valid = db.faults.filter((f) => !['Duplicate', 'Cancelled'].includes(f.status));
  const rows = db.assets.filter((a) => a.lifecycle === 'Active').map((a) => {
    const prior = valid.filter((f) => f.assetId === a.id && ms(f.reportedAt) < cutoff && ms(f.reportedAt) >= cutoff - featureDays * DAY);
    const label = valid.some((f) => f.assetId === a.id && ms(f.reportedAt) >= cutoff && ms(f.reportedAt) < cutoff + horizonDays * DAY);
    return { assetId: a.id, feature: prior.length, featureMaxAt: prior.reduce((m, f) => Math.max(m, ms(f.reportedAt)), 0), predicted: prior.length >= 2, label };
  });
  const tp = rows.filter((x) => x.predicted && x.label).length, fp = rows.filter((x) => x.predicted && !x.label).length, fn = rows.filter((x) => !x.predicted && x.label).length;
  const positives = rows.filter((x) => x.label).length;
  return {
    cutoff: iso(cutoff), horizonDays, featureDays, n: rows.length, positives, tp, fp, fn, tn: rows.length - tp - fp - fn,
    precision: tp + fp ? tp / (tp + fp) : null, recall: positives ? tp / positives : null,
    leakageFree: rows.every((x) => x.featureMaxAt < cutoff),
    sufficient: positives >= 10 && rows.length >= 30,
    note: positives < 10 ? `Only ${positives} positive outcome(s): too few to judge predictive value. Shown for transparency, not for decisions.` : 'Sample meets the demo minimum; still synthetic.',
  };
}
