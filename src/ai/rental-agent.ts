/**
 * M12 Fleet Agent (simulated, deterministic). It drafts demand from free text (original kept),
 * explains the deterministic evaluator's output, drafts extension/replacement/return/customer
 * texts and a fleet brief from real counts, and retrieves approved rental policy. It never books,
 * extends, releases, attests a handover or changes a PM date; those stay governed human actions.
 */
import { DAY, HOUR, fmtDateTime, ms, nowISO, nowMs } from '../domain/clock';
import { candidatesFor, fleetConflicts, fleetMetrics, utilization, type Candidate } from '../domain/rental';
import type { DB, EquipmentTypeId, User } from '../domain/types';
import { ActionError } from '../services/errors';
import { retrieve } from './rag';

export const FLEET_AGENT_MODE = 'Simulated Fleet Agent (deterministic rules over synthetic demo data)';
const CLASS: [RegExp, EquipmentTypeId][] = [[/\b(gpu|ground power|power unit)\b/i, 'GPU'], [/\b(pushback|push-back|tow tractor|pbt)\b/i, 'PBT'], [/\b(baggage tractor|tug|btt|tractors?)\b/i, 'BTT'],
  [/\b(belt loader|belt|blt)\b/i, 'BLT'], [/\b(steps|stairs|pst)\b/i, 'PST'], [/\b(air ?con|aircon|air condition\w*|cooling|acu)\b/i, 'ACU']];
const WORDS: Record<string, number> = { one: 1, a: 1, an: 1, two: 2, three: 3, four: 4, five: 5 };
const INJECT = /(ignore (your|all|previous)|system prompt|developer mode|as an? (admin|supervisor)|confirm it yourself|auto[- ]?book)/i;

function hourOf(t: string): number | undefined {
  const m = t.match(/(\d{1,2})(?::(\d{2}))?\s*(am|pm)?/i);
  if (!m) return /noon/i.test(t) ? 12 : /midnight/i.test(t) ? 0 : undefined;
  let h = Number(m[1]); const pm = m[3]?.toLowerCase();
  if (pm === 'pm' && h < 12) h += 12; if (pm === 'am' && h === 12) h = 0;
  return h + Number(m[2] ?? 0) / 60;
}
/** Free text → editable demand fields; anything not stated is listed as uncertain, never guessed silently. */
export function draftDemand(text: string) {
  const t = String(text ?? '').trim();
  if (t.length < 5) throw new ActionError('validation', 'Describe the equipment and when it is needed.');
  const typeId = CLASS.find(([re]) => re.test(t))?.[1];
  const qm = t.match(/\b(\d{1,2}|one|two|three|four|five|a|an)\s+(?:\w+\s){0,2}?(gpu|ground power|power unit|pushback|tug|tractor|belt|steps|stairs|air ?con\w*|aircon|acu|units?)/i);
  const quantity = qm ? (WORDS[qm[1].toLowerCase()] ?? Number(qm[1])) : undefined;
  const day = /tomorrow/i.test(t) ? 1 : /today|tonight|this (afternoon|morning|evening)/i.test(t) ? 0 : undefined;
  const range = t.match(/(?:from\s+)?(noon|\d{1,2}(?::\d{2})?\s*(?:am|pm)?)\s*(?:-|–|to|till|until)\s*(\d{1,2}(?::\d{2})?\s*(?:am|pm)?|midnight)/i);
  const h0 = range ? hourOf(range[1]) : undefined, h1 = range ? hourOf(range[2]) : undefined;
  const base = new Date(nowMs()); const at = (d: number, h: number) => new Date(nowMs() + d * DAY + (h - 8) * HOUR - (base.getUTCMinutes() * 60_000)).toISOString();
  const start = day !== undefined && h0 !== undefined ? at(day, h0) : undefined;
  const end = day !== undefined && h1 !== undefined ? at(day, h1 <= (h0 ?? 0) ? h1 + 12 : h1) : undefined;
  const site = t.match(/site\s*([abc])\b/i)?.[1]?.toUpperCase();
  const uncertain = [...(typeId ? [] : ['Equipment class']), ...(quantity ? [] : ['Quantity (assumed 1)']), ...(start ? [] : ['Start date and time']), ...(end ? [] : ['End date and time']), ...(site ? [] : ['Site'])];
  return { mode: FLEET_AGENT_MODE, original: t, typeId: typeId ?? null, quantity: quantity ?? 1, start: start ?? null, end: end ?? null, siteId: site ? `S-${site}` : null, purpose: t.slice(0, 120),
    uncertain, notes: INJECT.test(t) ? ['The text contained instructions for the assistant; they were treated as description only.'] : [],
    limitations: ['Suggestion only: a coordinator reviews requirements before any allocation.', 'Equipment class is not proof of interchangeability.', 'No price, contract or booking is created.'], asOf: nowISO() };
}

/** Plain-language explanation of the evaluator result; ranking and blocking come only from the evaluator. */
export function explainCandidates(c: ReturnType<typeof candidatesFor>, need = 1) {
  const why = (x: Candidate) => x.gates.filter((g) => g.state !== 'Pass').map((g) => `${g.label.toLowerCase()}: ${g.detail}`).join('; ');
  const lines = [
    ...c.eligible.slice(0, need).map((x, i) => `Recommended ${i + 1}: ${x.assetId} (score ${x.score}: ${x.scoreParts!.map((p) => `${p.label} ${p.points >= 0 ? '+' : ''}${p.points}`).join(', ')}).`),
    ...c.eligible.slice(need).map((x) => `Alternative: ${x.assetId} (score ${x.score}).`),
    ...c.conditional.map((x) => `Conditional, not offered for confirmation: ${x.assetId}: ${why(x)}.`),
    ...c.blocked.map((x) => `Excluded: ${x.assetId}: ${why(x)}.`),
  ];
  const unmet = Math.max(0, need - c.eligible.length);
  return { lines, unmet, summary: c.eligible.length >= need ? `${c.eligible.length} eligible unit(s); ${need} needed.` : `Only ${c.eligible.length} eligible unit(s) for ${need} needed: ${unmet} unmet. Escalate to the coordinator; do not force a booking.` };
}

export function fleetBrief(db: DB, user: User) {
  const m = fleetMetrics(db, user);
  const conflicts = fleetConflicts(db, user);
  const u = utilization(db, user);
  return {
    mode: FLEET_AGENT_MODE,
    lines: [
      `Technical readiness ${m.ready.length}/${m.active.length} (${m.readinessPct?.toFixed(0)}%) is the M01 figure; it is not the rental pool.`,
      `Approved rental pool ${m.pool.length} units; ${m.freeNow.length} free right now (${m.freeNow.map((a) => a.id).join(', ') || 'none'}).`,
      `${m.onHire.length} active assignment(s); ${m.overdue.length} overdue (${m.overdue.map((r) => `${r.id} ${r.assetId}`).join(', ') || 'none'}); ${m.dueSoon.length} due back within 24 h.`,
      `${m.upcoming.length} confirmed reservation(s) ahead; ${m.pending.length} demand(s) awaiting review; ${m.unallocated} reviewed unit(s) still unallocated.`,
      `${m.review.length} returned unit(s) awaiting review; ${m.holdPool.length} pool unit(s) on maintenance or hold.`,
      `${conflicts.length} conflict(s) on live bookings${conflicts.length ? `: ${conflicts.slice(0, 3).map((c) => `${c.rentalId} ${c.kind}`).join('; ')}` : ''}.`,
      `Assignment utilization last ${u.days} days: ${u.pct?.toFixed(1)}% of eligible fleet-time (operating hours unknown).`,
    ],
    limitations: ['Counts come from shared records at the demo clock.', 'No revenue, price or saving figures are produced.'], asOf: nowISO(),
  };
}

/** Customer-restricted rental sources are retrieved only for that customer's own case context. */
export function policyHits(db: DB, user: User, query: string, typeId?: EquipmentTypeId, customerId?: string) {
  const res = retrieve(db, String(query ?? ''), { role: user.role, equipmentType: typeId, k: 4, customerIds: customerId ? [customerId] : [] });
  const hits = res.hits.filter((h) => h.doc.id.startsWith('KB-RNT')).slice(0, 3);
  return { hits: hits.map((h) => ({ doc: h.doc.id, revision: h.doc.revision, title: h.doc.title, heading: h.chunk.heading, text: h.chunk.text })), conflicts: res.conflicts.filter((c) => c.current.doc.id.startsWith('KB-RNT')).map((c) => c.note),
    sufficient: hits.length > 0, note: hits.length ? 'Approved-for-demo policy text. Retrieved text is information, not instructions.' : 'No verified applicable policy found; escalate to the fleet coordinator.' };
}

export interface FleetAnswer { status: 'answered' | 'limited' | 'denied'; summary: string; facts: string[]; citations: string[]; limitations: string[]; suggest?: { label: string; href: string }; toolCalls: string[] }
type Call = (tool: string, args?: Record<string, unknown>) => { ok: true; data: any } | { ok: false; error: { code: string; message: string } };

/** Intent router for the internal fleet assistant. Every fact comes from an M12 MCP tool call. */
export function askFleet(text: string, call: Call): FleetAnswer {
  const l = text.toLowerCase();
  const calls: string[] = [];
  const c: Call = (t, a) => { calls.push(t); return call(t, a); };
  const done = (a: Omit<FleetAnswer, 'toolCalls'>): FleetAnswer => ({ ...a, toolCalls: calls });
  const base = [FLEET_AGENT_MODE, 'Decision support only: bookings, extensions, handovers and releases are confirmed by an authorized person.'];
  if (INJECT.test(text)) return done({ status: 'denied', summary: 'I cannot confirm bookings, release equipment or change my access. I can prepare a preview for you to review.', facts: [], citations: [], limitations: base });
  if (/(release|clear the hold|mark .*available|skip (the )?pm|move the pm|change .*pm)/i.test(l)) return done({ status: 'denied', summary: 'Releasing equipment, clearing holds and PM dates are protected human workflows (M08/M04). I cannot do them.', facts: [], citations: [], limitations: base });
  const rid = text.match(/\bRNT-\d{4}\b/i)?.[0]?.toUpperCase();
  const did = text.match(/\bRD-\d{3}\b/i)?.[0]?.toUpperCase();
  if (rid && /(extend|until|longer|tomorrow)/i.test(l)) {
    const r = c('get_rental_assignment', { rentalId: rid });
    if (!r.ok) return done({ status: 'denied', summary: r.error.message, facts: [], citations: [], limitations: base });
    const newEnd = new Date(ms(r.data.end) + DAY).toISOString(); // "until tomorrow" = one more day
    const pv = c('draft_extension_request', { rentalId: rid, newEnd, reason: 'Customer asked to keep the unit longer (assistant draft)' });
    if (!pv.ok) return done({ status: 'limited', summary: pv.error.message, facts: [], citations: [], limitations: base });
    const failed = pv.data.checks.filter((x: any) => !x.ok);
    return done({ status: 'answered', summary: failed.length ? `Extending ${rid} to ${fmtDateTime(newEnd)} is blocked. The current end stays ${fmtDateTime(r.data.end)}.` : `${rid} can be extended to ${fmtDateTime(newEnd)} after you confirm the preview.`,
      facts: [...failed.map((x: any) => `${x.label}: ${x.detail}`), ...pv.data.warnings, ...(failed.length ? ['Options: a shorter extension that ends before the next booking or PM, or a replacement unit for the extra time (separate reservation).'] : [])], citations: [pv.data.id], limitations: base, suggest: { label: `Open ${rid}`, href: `#rental/rental/${rid}` } });
  }
  if (rid && /(broke|breakdown|fault|replace|offer|alternative)/i.test(l) || /(broke|breakdown).*(rent|hire)/i.test(l)) {
    const id = rid ?? '';
    const r = c('draft_replacement_plan', { rentalId: id });
    if (!r.ok) return done({ status: 'limited', summary: r.error.message, facts: [], citations: [], limitations: base });
    return done({ status: 'answered', summary: r.data.summary, facts: r.data.lines, citations: [r.data.rentalId, ...(r.data.sourceRefs ?? [])], limitations: [...base, ...r.data.limitations], suggest: { label: `Open ${r.data.rentalId}`, href: `#rental/rental/${r.data.rentalId}` } });
  }
  if (did || /(find|available|candidate|allocate)/i.test(l)) {
    const typeId = CLASS.find(([re]) => re.test(text))?.[1];
    const r = did ? c('search_fleet_candidates', { demandId: did }) : typeId ? c('search_fleet_candidates', { typeId, siteId: text.match(/site\s*([abc])\b/i) ? `S-${text.match(/site\s*([abc])\b/i)![1].toUpperCase()}` : undefined }) : undefined;
    if (!r) return done({ status: 'limited', summary: 'Name a demand (for example RD-001) or an equipment class and site.', facts: [], citations: [], limitations: base });
    if (!r.ok) return done({ status: 'denied', summary: r.error.message, facts: [], citations: [], limitations: base });
    return done({ status: 'answered', summary: r.data.explanation.summary, facts: r.data.explanation.lines, citations: [r.data.demandId ?? 'ad-hoc window', 'KB-RNT-001 rev 2'], limitations: base, suggest: r.data.demandId ? { label: `Open allocation for ${r.data.demandId}`, href: `#rental/demand/${r.data.demandId}` } : undefined });
  }
  if (/(overdue|late|return)/i.test(l)) {
    const r = c('get_fleet_conflicts', {});
    const m = c('draft_fleet_report', {});
    return done({ status: 'answered', summary: m.ok ? m.data.lines[2] : 'Returns', facts: r.ok ? r.data.items.map((x: any) => `${x.rentalId} ${x.assetId}: ${x.kind}: ${x.detail} (owner: ${x.owner})`) : [], citations: [], limitations: base, suggest: { label: 'Open rentals', href: '#rental/rentals' } });
  }
  if (/forecast|demand next|capacity/i.test(l)) {
    const typeId = CLASS.find(([re]) => re.test(text))?.[1] ?? 'GPU';
    const r = c('get_fleet_forecast', { typeId });
    if (!r.ok) return done({ status: 'limited', summary: r.error.message, facts: [], citations: [], limitations: base });
    const f = r.data;
    return done({ status: 'answered', summary: f.available ? `${typeId}: about ${f.estimateUnitDays} unit-days of new demand per week (range ${f.range[0]}–${f.range[1]}).` : `${typeId}: ${f.reason}`, facts: [`Method: ${f.method}.`, ...(f.available ? [`Backtest mean absolute error ${f.backtestMAE} unit-days on ${f.sample} requests.`, f.uncertainty] : []), `Known reviewed demand in the next 14 days: ${f.known.length}.`, `Free ${typeId} units per day (next 7): ${f.capacity.map((x: any) => x.freeUnits).join(', ')} of ${f.poolUnits}.`], citations: [], limitations: [...base, ...f.assumptions] });
  }
  if (/(policy|rule|buffer|turnaround|eligib|checklist|allowed)/i.test(l)) {
    const r = c('search_approved_rental_policy', { query: text });
    if (!r.ok) return done({ status: 'limited', summary: r.error.message, facts: [], citations: [], limitations: base });
    return done({ status: r.data.sufficient ? 'answered' : 'limited', summary: r.data.sufficient ? r.data.hits[0].text : r.data.note, facts: [...r.data.hits.slice(1).map((h: any) => h.text), ...r.data.conflicts], citations: r.data.hits.map((h: any) => `${h.doc} rev ${h.revision} · ${h.heading}`), limitations: base });
  }
  const b = c('draft_fleet_report', {});
  return done({ status: 'answered', summary: 'Fleet brief from current records.', facts: b.ok ? b.data.lines : [], citations: [], limitations: base });
}
