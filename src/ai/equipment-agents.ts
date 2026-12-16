/**
 * M02 specialized agents (simulated, deterministic). Every output is tied to
 * record IDs and approved document revisions, separates facts from
 * recommendations, states limitations and never predicts failure, remaining
 * useful life or technical readiness. "Insufficient data" is a valid result.
 */
import { DAY, HOUR, fmtDateTime, fmtDuration, ms, nowISO, nowMs } from '../domain/clock';
import {
  acceptedReadings, applicableDocIds, dataGaps, dueState, isPassive, lastService, modelOf, nextPm, openFaults, openJobs, primaryMeter, telemetryStatus,
} from '../domain/equipment';
import { ROLES } from '../domain/rbac';
import type { Asset, DB, ID, RecordRef, User } from '../domain/types';
import { REGISTRATION_DOCS } from '../data/seed-equipment';
import { activeProvider } from './llm';

export interface Indicator {
  id: string;
  kind: 'Repeat fault' | 'Watch' | 'Service due' | 'Usage anomaly' | 'Data quality' | 'Open work' | 'Downtime' | 'Warranty';
  level: 'High' | 'Medium' | 'Low' | 'Info';
  fact: string;
  evidence: RecordRef[];
  recommendation?: string;
  rule: string;
}
export interface AssetIntelligence {
  assetId: ID;
  generatedAt: string;
  mode: string;
  status: 'Indicators found' | 'No indicators' | 'Insufficient data';
  indicators: Indicator[];
  dataQuality: string[];
  limitations: string[];
}

/** Equipment Intelligence Agent: transparent rules only (M15 owns validated prediction). */
export function assetIntelligence(db: DB, a: Asset, at = nowMs()): AssetIntelligence {
  const out: Indicator[] = [];
  const since = at - 60 * DAY;
  const inc = db.faults.filter((f) => f.assetId === a.id && !['Duplicate', 'Cancelled'].includes(f.status) && ms(f.reportedAt) >= since).sort((x, y) => x.reportedAt.localeCompare(y.reportedAt));
  if (inc.length >= 3) out.push({ id: 'repeat', kind: 'Repeat fault', level: 'High', fact: `${inc.length} similar incidents in 60 days: ${inc.map((f) => `${f.id} (${fmtDateTime(f.reportedAt)})`).join(', ')}.`, evidence: inc.map((f) => ({ kind: 'fault', id: f.id })), recommendation: 'Request a supervisor-led review of linked incidents and prior repairs.', rule: 'KB-MNT-010 rev 1: three or more similar incidents in 60 days' });
  else if (inc.length === 2) out.push({ id: 'watch', kind: 'Watch', level: 'Medium', fact: `Two incidents in 60 days: ${inc.map((f) => f.id).join(', ')}.`, evidence: inc.map((f) => ({ kind: 'fault', id: f.id })), recommendation: 'Keep on watch; a third similar incident triggers review.', rule: 'KB-MNT-010 rev 1: two incidents place the asset on watch' });
  const pm = nextPm(db, a.id);
  const ds = dueState(db, a.id);
  if (pm && ds === 'Overdue') out.push({ id: 'pm', kind: 'Service due', level: 'High', fact: `Preventive service ${pm.id} was due ${fmtDateTime(pm.dueAt)} and is not complete.`, evidence: [{ kind: 'pmInstance', id: pm.id }], recommendation: pm.workOrderId ? `Progress ${pm.workOrderId}.` : 'Draft the PM job from the Command Center queue.', rule: 'KB-PM-004 rev 1: overdue when due before the current local day' });
  else if (pm && ds === 'Due ≤ 7 days') out.push({ id: 'pm', kind: 'Service due', level: 'Low', fact: `Preventive service ${pm.id} due ${fmtDateTime(pm.dueAt)}.`, evidence: [{ kind: 'pmInstance', id: pm.id }], rule: 'KB-PM-004 rev 1' });
  const meter = primaryMeter(db, a);
  const readings = meter ? acceptedReadings(db, a.id, meter.id) : [];
  if (readings.length >= 4) {
    const rates = readings.slice(1).map((r, i) => (r.value - readings[i].value) / Math.max(1, (ms(r.measuredAt) - ms(readings[i].measuredAt)) / HOUR));
    const last = rates.at(-1)!;
    const avg = rates.slice(0, -1).reduce((s, x) => s + x, 0) / Math.max(1, rates.length - 1);
    if (avg > 0 && (last > avg * 1.8 || last < avg * 0.3)) out.push({ id: 'usage', kind: 'Usage anomaly', level: 'Low', fact: `Latest usage ${(last * 24).toFixed(1)} ${meter!.unit}/day vs ${(avg * 24).toFixed(1)} ${meter!.unit}/day average over ${rates.length - 1} intervals.`, evidence: [{ kind: 'meterObs', id: readings.at(-1)!.id }], recommendation: 'Check whether utilization changed or the reading needs review.', rule: 'Demo rule: latest interval rate outside 0.3–1.8× the prior average' });
  }
  const jobs = openJobs(db, a.id);
  for (const w of jobs.filter((w) => w.status === 'On Hold')) out.push({ id: `hold-${w.id}`, kind: 'Open work', level: 'Medium', fact: `${w.id} on hold (${w.holdReason}) since ${fmtDateTime([...w.history].reverse().find((h) => h.to === 'On Hold')?.at)}.`, evidence: [{ kind: 'workOrder', id: w.id }], rule: 'Open job blocker' });
  const dt = db.downtime.filter((d) => d.assetId === a.id && ms(d.end ?? nowISO()) >= since);
  const hours = dt.reduce((s, d) => s + (Math.min(ms(d.end ?? nowISO()), at) - Math.max(ms(d.start), since)) / HOUR, 0);
  if (hours > 0) out.push({ id: 'dt', kind: 'Downtime', level: hours > 72 ? 'Medium' : 'Info', fact: `${fmtDuration(hours)} recorded downtime in 60 days across ${dt.length} interval(s).`, evidence: dt.slice(0, 6).map((d) => ({ kind: 'downtime', id: d.id })), rule: 'Merged downtime intervals (KB-MET-005)' });
  if (a.warrantyEnd && ms(a.warrantyEnd) > at && ms(a.warrantyEnd) - at < 30 * DAY) out.push({ id: 'warranty', kind: 'Warranty', level: 'Info', fact: `Warranty ends ${fmtDateTime(a.warrantyEnd)} (${Math.round((ms(a.warrantyEnd) - at) / DAY)} days).`, evidence: [{ kind: 'asset', id: a.id }], recommendation: 'Owner notified; no replacement is assumed.', rule: 'AR-14: approved expiry within 30 days' });
  const gaps = dataGaps(db, a);
  if (gaps.length) out.push({ id: 'dq', kind: 'Data quality', level: 'Low', fact: gaps.join('; ') + '.', evidence: [{ kind: 'asset', id: a.id }], recommendation: 'Resolve in Data Exceptions; nothing is overwritten automatically.', rule: 'Asset Data Quality Agent checks' });
  const sparse = !isPassive(db, a) && readings.length < 3 && !inc.length && !lastService(db, a.id);
  return {
    assetId: a.id, generatedAt: nowISO(), mode: `${activeProvider().label} · rule-based demo indicators`,
    status: sparse ? 'Insufficient data' : out.length ? 'Indicators found' : 'No indicators',
    indicators: out, dataQuality: gaps,
    limitations: ['Rule-based demonstration indicators, not a validated predictive health score. No failure probability or remaining useful life is estimated (M15 with validated data).', 'Similar incidents are not a confirmed root cause.', ...(telemetryStatus(db, a) === 'Stale' ? ['Fleet data is stale; usage indicators may be understated.'] : [])],
  };
}

/** Equipment History Agent: factual summary with record IDs. */
export function historySummary(db: DB, user: User, a: Asset) {
  const own = (wId?: ID) => user.role !== 'technician' || db.workOrders.find((w) => w.id === wId)?.assignedTechnicianId === user.technicianId;
  const jobs = db.workOrders.filter((w) => w.assetId === a.id && own(w.id));
  const closed = jobs.filter((w) => w.status === 'Closed');
  const recs = db.serviceRecords.filter((r) => r.assetId === a.id);
  const faults = db.faults.filter((f) => f.assetId === a.id);
  const open = openFaults(db, a.id);
  const facts: { text: string; refs: RecordRef[] }[] = [];
  facts.push({ text: `${a.id} is ${a.availability} at ${db.sites.find((s) => s.id === a.siteId)?.name}${a.customerId ? ` for ${db.customers.find((c) => c.id === a.customerId)?.name}` : ''}.`, refs: [{ kind: 'asset', id: a.id }] });
  if (open.length) facts.push({ text: `Open incident(s): ${open.map((f) => `${f.id} ${f.symptom} (${f.workOrderId ? `linked to ${f.workOrderId}` : 'no work order yet'})`).join('; ')}.`, refs: open.map((f) => ({ kind: 'fault' as const, id: f.id })) });
  if (faults.length > open.length) facts.push({ text: `${faults.length - open.length} resolved incident(s) on record: ${faults.filter((f) => !open.includes(f)).map((f) => `${f.id} (${fmtDateTime(f.reportedAt)})`).join(', ')}.`, refs: faults.filter((f) => !open.includes(f)).map((f) => ({ kind: 'fault' as const, id: f.id })) });
  if (closed.length || recs.length) facts.push({ text: `Completed work: ${[...closed.map((w) => `${w.id} ${w.title}`), ...recs.map((r) => `${r.id} ${r.summary}`)].join('; ')}`, refs: [...closed.map((w) => ({ kind: 'workOrder' as const, id: w.id })), ...recs.map((r) => ({ kind: 'serviceRecord' as const, id: r.id }))] });
  const oj = jobs.filter((w) => !['Closed', 'Cancelled'].includes(w.status));
  if (oj.length) facts.push({ text: `Open job(s): ${oj.map((w) => `${w.id} ${w.status}${w.holdReason ? ` (${w.holdReason})` : ''}`).join(', ')}.`, refs: oj.map((w) => ({ kind: 'workOrder' as const, id: w.id })) });
  const ls = lastService(db, a.id);
  if (ls) facts.push({ text: `Last completed service ${ls.ref} on ${fmtDateTime(ls.at)}.`, refs: [{ kind: ls.ref.startsWith('WO') ? 'workOrder' : 'serviceRecord', id: ls.ref }] });
  if (!faults.length && !jobs.length && !recs.length) facts.push({ text: 'No maintenance history is recorded for this asset.', refs: [] });
  return { facts, limitations: [...(user.role === 'technician' ? ['Technician view: only your own work orders are listed.'] : []), 'Similar reports are listed as recorded; they are not a confirmed root cause.'] };
}

/** Asset Registration Agent: field extraction from synthetic registration text with evidence and confidence. */
export interface ExtractedField { field: string; label: string; value: string; evidence: string; confidence: 'High' | 'Medium' | 'Low'; note?: string }
export function extractRegistration(db: DB, docId: string): { doc: (typeof REGISTRATION_DOCS)[number]; fields: ExtractedField[]; unresolved: string[]; mode: string } {
  const doc = REGISTRATION_DOCS.find((d) => d.id === docId) ?? REGISTRATION_DOCS[0];
  const line = (re: RegExp) => doc.lines.find((l) => re.test(l));
  const val = (l?: string) => (l ? l.split(':').slice(1).join(':').trim() : '');
  const fields: ExtractedField[] = [];
  const add = (field: string, label: string, re: RegExp, map: (v: string) => { value: string; confidence: ExtractedField['confidence']; note?: string }) => {
    const l = line(re);
    if (!l) return;
    const r = map(val(l));
    fields.push({ field, label, evidence: `“${l}”`, ...r });
  };
  add('code', 'Asset code', /^Fleet number/i, (v) => ({ value: v.toUpperCase(), confidence: 'High' }));
  add('modelId', 'Model', /^Model/i, (v) => { const m = db.assetModels.find((x) => x.model.toLowerCase().startsWith(v.toLowerCase())); return m ? { value: m.id, confidence: 'High', note: `${v} → ${m.model}` } : { value: '', confidence: 'Low', note: `No approved model matches “${v}”` }; });
  add('serial', 'Serial', /^Serial/i, (v) => ({ value: v.toUpperCase(), confidence: 'High' }));
  add('year', 'Year', /^Year/i, (v) => { const digits = v.replace(/[oO]/g, '0').match(/\d{4}/)?.[0] ?? ''; const ambiguous = /[oO]|handwritten/i.test(v); return { value: digits, confidence: ambiguous ? 'Low' : 'High', note: ambiguous ? `Read as ${digits}; the source shows “${v}”. Confirm.` : undefined }; });
  add('siteId', 'Site', /^Delivered to/i, (v) => { const s = db.sites.find((x) => v.toLowerCase().includes(x.name.toLowerCase())); return { value: s?.id ?? '', confidence: s ? 'High' : 'Low' }; });
  add('zone', 'Zone', /^Delivered to/i, (v) => { const z = v.split(',')[1]?.trim(); return z ? { value: z, confidence: 'Medium' } : { value: '', confidence: 'Low', note: 'Zone not stated' }; });
  add('externalId', 'Fleet gateway ID', /^Fleet gateway/i, (v) => ({ value: v.toUpperCase(), confidence: 'Medium', note: 'Will be recorded as Pending review, not a confirmed mapping.' }));
  add('ownerOrg', 'Owner', /^Owner/i, (v) => ({ value: v, confidence: 'High' }));
  const unresolved = ['Service customer (not on document)', 'Warranty end (not on document)', ...fields.filter((f) => f.confidence === 'Low').map((f) => f.label)];
  return { doc, fields, unresolved, mode: `${activeProvider().label} · extraction from a synthetic text record` };
}

export const roleName = (u: User) => ROLES[u.role].label;
export { applicableDocIds, modelOf };
