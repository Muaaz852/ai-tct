/**
 * M12 fleet MCP tools (typed, server-side, site-scoped). Reads and drafts only for internal roles;
 * previews can be created here but every booking, extension, replacement, handover, return and
 * review is confirmed by a person in the UI (RNT_HUMAN_ONLY). Customers get one projection tool
 * (own account, granted sites) plus demand intake. Simulated adapter, synthetic data.
 */
import { DAY, fmtDateTime, ms, nowISO, nowMs } from '../domain/clock';
import { membershipOf } from '../domain/portal';
import { inScope, siteScope } from '../domain/rbac';
import { affected, blocksFor, candidatesFor, customerRentalView, demandProgress, demandVisible, evaluateCandidate, fleetConflicts, fleetForecast, rentalState, rentalVisible } from '../domain/rental';
import type { DB, EquipmentTypeId, User } from '../domain/types';
import { ActionError } from '../services/errors';
import { commitPreview, createPreview } from '../services/operations';
import type { ToolDef } from './mcp';
import { draftDemand, explainCandidates, fleetBrief, policyHits } from './rental-agent';

const src = { source: 'M12 fleet records via shared M02/M04/M05/M06/M08/M10 services (synthetic demo data)' };
const NF = (id: string) => new ActionError('not_found', `${id || 'Record'} not found in your scope.`);
export const rentalGuard = (db: DB, user: User, id: string) => { const r = db.rentals.find((x) => x.id === String(id ?? '').toUpperCase()); if (!r || !rentalVisible(db, user, r)) throw NF(id); return r; };
export const demandGuard = (db: DB, user: User, id: string) => { const d = db.rentalDemands.find((x) => x.id === String(id ?? '').toUpperCase()); if (!d || !demandVisible(db, user, d)) throw NF(id); return d; };
const assetGuard = (db: DB, user: User, id: string) => { const a = db.assets.find((x) => x.id === String(id ?? '').toUpperCase()); if (!a || !inScope(user, db, a.siteId)) throw NF(id); return a; };
const iv = (b: ReturnType<typeof blocksFor>[number]) => ({ type: b.type, start: new Date(b.start).toISOString(), end: b.end === null ? null : new Date(b.end).toISOString(), hard: b.hard, label: b.label, ref: b.ref });
const demandRow = (db: DB, d: DB['rentalDemands'][number]) => { const p = demandProgress(db, d); return { id: d.id, customerId: d.customerId, siteId: d.siteId, typeId: d.typeId, quantity: d.quantity, start: d.start, end: d.end, state: p.state, allocated: p.allocated, handedOver: p.handedOver, remaining: p.remaining, source: d.source, version: d.version }; };

/** Replacement options for an affected assignment (pure; shared by the tool and the rental screen). */
export function replacementPlan(db: DB, user: User, rentalId: string) {
  const r = rentalGuard(db, user, rentalId);
  const a = db.assets.find((x) => x.id === r.assetId)!;
  const w = db.workOrders.find((x) => x.assetId === a.id && x.type === 'Corrective' && !['Closed', 'Cancelled'].includes(x.status));
  const start = new Date(Math.max(nowMs(), ms(r.start))).toISOString();
  const c = candidatesFor(db, { customerId: r.customerId, siteId: r.siteId ?? a.siteId, typeId: a.typeId, start, end: r.end, excludeRentalIds: [r.id] }, siteScope(user, db));
  c.eligible = c.eligible.filter((x) => x.assetId !== a.id); c.blocked = c.blocked.filter((x) => x.assetId !== a.id); c.conditional = c.conditional.filter((x) => x.assetId !== a.id);
  const ex = explainCandidates(c, 1);
  return { rentalId: r.id, affected: affected(db, a.id), original: { assetId: a.id, availability: a.availability, source: w ? `${w.id} ${w.status}: ${w.title}` : null }, window: { start, end: r.end }, options: c.eligible.map((x) => ({ assetId: x.assetId, score: x.score })),
    summary: !affected(db, a.id) ? `${a.id} has no validated fault or hold; a replacement is not justified.` : c.eligible.length ? `Eligible replacement: ${c.eligible[0].assetId}. Confirm a separate reservation, then its handover; ${a.id} stays on ${r.id} until its own return.` : `No eligible replacement for ${fmtDateTime(start)} – ${fmtDateTime(r.end)}. Escalate the shortage to the fleet coordinator; do not promise a time to the customer.`,
    lines: ex.lines, sourceRefs: w ? [w.id] : [], limitations: ['Same category is not assumed interchangeable; only the evaluator decides eligibility.', 'Nothing is moved, released or ended by this plan.'] };
}

export const RENTAL_TOOLS: ToolDef[] = [
  { name: 'list_rental_demands', mode: 'read', permission: 'rental.view', input: 'status?', output: 'Scoped demands with requested, allocated, handed-over and remaining units', description: 'Site-scoped; partial allocation is explicit.',
    run: (db, user, a: { status?: string }) => ({ ...src, items: db.rentalDemands.filter((d) => demandVisible(db, user, d) && ms(d.end) > nowMs() - 30 * DAY).map((d) => demandRow(db, d)).filter((d) => !a.status || d.state === a.status), asOf: nowISO() }), summarize: (r) => `${r.items.length} demand(s)` },
  { name: 'get_rental_demand', mode: 'read', permission: 'rental.view', input: 'demand_id', output: 'Requested vs approved requirements, interval, source and history', description: 'Original customer text kept.',
    run: (db, user, a: { demandId: string }) => { const d = demandGuard(db, user, a.demandId); return { ...src, ...demandRow(db, d), modelIds: d.modelIds ?? null, purpose: d.purpose, requested: d.requested, original: d.original ?? null, history: d.history, rentals: demandProgress(db, d).rentals.map((r) => ({ id: r.id, assetId: r.assetId, status: r.status })) }; }, summarize: (r) => `${r.id} ${r.state}` },
  { name: 'search_fleet_candidates', mode: 'read', permission: 'rental.view', input: 'demand_id | (type_id, site_id?, customer_id?, start?, end?)', output: 'Eligible (ranked), conditional, blocked and no-rights candidates with gate reasons', description: 'Deterministic evaluator output; AI only explains it.',
    run: (db, user, a: { demandId?: string; typeId?: EquipmentTypeId; siteId?: string; customerId?: string; start?: string; end?: string }) => {
      const d = a.demandId ? demandGuard(db, user, a.demandId) : undefined;
      const q = d ? { customerId: d.customerId, siteId: d.siteId, typeId: d.typeId, modelIds: d.modelIds, start: d.start, end: d.end }
        : { customerId: a.customerId ?? '*', siteId: a.siteId ?? siteScope(user, db)[0], typeId: a.typeId as EquipmentTypeId, start: a.start ?? new Date(nowMs() + 3600_000).toISOString(), end: a.end ?? new Date(nowMs() + 5 * 3600_000).toISOString() };
      if (!q.typeId) throw new ActionError('validation', 'Give a demand id or an equipment class.');
      if (!inScope(user, db, q.siteId)) throw new ActionError('unauthorized', `Site ${q.siteId} is outside your scope.`);
      if (q.customerId !== '*' && !db.customerSites.some((cs) => cs.customerId === q.customerId && cs.siteId === q.siteId && cs.status === 'Active')) throw new ActionError('validation', `No active customer relationship for ${q.customerId} at ${q.siteId}.`);
      const c = candidatesFor(db, q, siteScope(user, db));
      const need = d ? demandProgress(db, d).remaining : 1;
      return { ...src, demandId: d?.id ?? null, window: { start: q.start, end: q.end }, need, eligible: c.eligible.map((x) => ({ assetId: x.assetId, score: x.score, scoreParts: x.scoreParts })), conditional: c.conditional.map((x) => ({ assetId: x.assetId, gates: x.gates.filter((g) => g.state !== 'Pass') })),
        blocked: c.blocked.map((x) => ({ assetId: x.assetId, gates: x.gates.filter((g) => g.state === 'Blocked') })), excludedNoRights: c.noRights.map((x) => x.assetId), explanation: explainCandidates(c, Math.max(1, need)), asOf: nowISO() };
    }, summarize: (r) => `${r.eligible.length} eligible, ${r.conditional.length} conditional, ${r.blocked.length} blocked` },
  { name: 'get_asset_availability_calendar', mode: 'read', permission: 'rental.view', input: 'asset_id, days? (default 14)', output: 'Scoped intervals by type with source links and freshness', description: 'Open-ended blocks have no end; never shown as free.',
    run: (db, user, a: { assetId: string; days?: number }) => { const x = assetGuard(db, user, a.assetId); const to = nowMs() + (a.days ?? 14) * DAY; return { ...src, assetId: x.id, availability: x.availability, since: x.availabilitySince ?? null, meterReadAt: x.meterReadAt ?? null, blocks: blocksFor(db, x.id).filter((b) => b.start < to).map(iv), asOf: nowISO() }; }, summarize: (r) => `${r.blocks.length} block(s)` },
  { name: 'get_allocation_constraints', mode: 'read', permission: 'rental.view', input: 'demand_id, asset_id', output: 'Deterministic gate results with owners and sources', description: 'The same evaluator runs again at commit.',
    run: (db, user, a: { demandId: string; assetId: string }) => { const d = demandGuard(db, user, a.demandId); assetGuard(db, user, a.assetId); return { ...src, demandId: d.id, ...evaluateCandidate(db, a.assetId.toUpperCase(), { customerId: d.customerId, siteId: d.siteId, typeId: d.typeId, modelIds: d.modelIds, start: d.start, end: d.end }) }; }, summarize: (r) => `${r.assetId} ${r.result}` },
  { name: 'get_rental_assignment', mode: 'read', permission: 'rental.view', input: 'rental_id', output: 'Scope, planned vs actual dates, status, custody and linked records', description: 'Original end kept across extensions.',
    run: (db, user, a: { rentalId: string }) => { const r = rentalGuard(db, user, a.rentalId); return { ...src, id: r.id, assetId: r.assetId, customerId: r.customerId, siteId: r.siteId, start: r.start, end: r.end, originalEnd: r.originalEnd ?? r.end, status: r.status, state: rentalState(db, r), handedOverAt: r.handedOverAt ?? null, returnedAt: r.returnedAt ?? null, replaces: r.replaces ?? null, replacedBy: r.replacedBy ?? null, demandId: r.demandId ?? null, review: r.review ?? null, history: r.history ?? [] }; }, summarize: (r) => `${r.id} ${r.state}` },
  { name: 'get_handover_return_history', mode: 'read', permission: 'rental.view', input: 'rental_id', output: 'Handover and return receipts with checklist, evidence and acknowledgment', description: 'Synthetic evidence names; acknowledgments are not legal signatures.',
    run: (db, user, a: { rentalId: string }) => { const r = rentalGuard(db, user, a.rentalId); return { ...src, rentalId: r.id, records: db.handovers.filter((h) => h.rentalId === r.id) }; }, summarize: (r) => `${r.records.length} record(s)` },
  { name: 'get_fleet_conflicts', mode: 'read', permission: 'rental.view', input: '—', output: 'Live bookings meeting maintenance, PM, hold, fault or overdue constraints', description: 'Deduplicated per rental and source.',
    run: (db, user) => ({ ...src, items: fleetConflicts(db, user), asOf: nowISO() }), summarize: (r) => `${r.items.length} conflict(s)` },
  { name: 'get_maintenance_constraints', mode: 'read', permission: 'rental.view', input: 'asset_id, start?, end?', output: 'Planned work, PM obligations and holds overlapping the window', description: 'Read-only; never changes PM due or plans.',
    run: (db, user, a: { assetId: string; start?: string; end?: string }) => { const x = assetGuard(db, user, a.assetId); const s0 = a.start ? ms(a.start) : nowMs(), s1 = a.end ? ms(a.end) : nowMs() + 14 * DAY;
      return { ...src, assetId: x.id, items: blocksFor(db, x.id).filter((b) => ['Maintenance', 'Hold', 'Planned PM'].includes(b.type) && b.start < s1 && (b.end === null || b.end > s0)).map(iv) }; }, summarize: (r) => `${r.items.length} constraint(s)` },
  { name: 'get_fleet_forecast', mode: 'read', permission: 'rental.view', input: 'type_id', output: 'Method, history, known demand, daily free capacity and (if enough data) an estimate with error range', description: 'Insufficient history returns known demand only.',
    run: (db, user, a: { typeId: EquipmentTypeId }) => ({ ...src, ...fleetForecast(db, user, a.typeId ?? 'GPU') }), summarize: (r) => `${r.typeId} ${r.available ? r.estimateUnitDays : 'insufficient'}` },
  { name: 'search_approved_rental_policy', mode: 'read', permission: 'rental.view', input: 'query, type_id?, rental_id?', output: 'Cited approved rental policy passages', description: 'Current revision only; customer-restricted sources only inside that customer case.',
    run: (db, user, a: { query: string; typeId?: EquipmentTypeId; rentalId?: string }) => policyHits(db, user, a.query, a.typeId, a.rentalId ? rentalGuard(db, user, a.rentalId).customerId : undefined), summarize: (r) => `${r.hits.length} passage(s)` },
  { name: 'get_customer_visible_rental_status', mode: 'read', permission: 'customer.portal', input: '—', output: 'Own confirmed rentals and rental requests (customer-safe)', description: 'Own account and granted sites only; no fleet calendar or other customers.',
    run: (db, user) => { const m = membershipOf(db, user); if (!m) throw new ActionError('unauthorized', 'Your portal access is not active.'); return { ...customerRentalView(db, m.customerId, m.siteIds), asOf: nowISO() }; }, summarize: (r) => `${r.rentals.length} rental(s)` },
  { name: 'draft_rental_demand', mode: 'read', permission: 'rental.demand', input: 'text', output: 'Editable demand fields; original text and uncertain fields listed', description: 'Suggestion only; nothing is submitted.',
    run: (_db, _user, a: { text: string }) => draftDemand(a.text), summarize: (r) => `${r.typeId ?? '?'} × ${r.quantity}` },
  { name: 'preview_rental_demand', mode: 'preview', permission: 'rental.demand', input: 'customer_id (internal), site_id, type_id, quantity, start, end, purpose, submit_key, original?', output: 'Demand preview with checks', description: 'Shows exactly what will be recorded.',
    run: (_db, user, a: Record<string, unknown>) => createPreview(user, { actionType: 'rnt_demand_submit', target: { kind: 'new', id: 'rental-demand' }, params: { ...a, aiDrafted: true } }, 'MCP'), summarize: (r) => `${r.id} ${r.checks.every((c: any) => c.ok) ? 'ready' : 'blocked'}` },
  { name: 'confirm_rental_demand', mode: 'commit', permission: 'rental.demand', input: 'preview_id (rnt_demand_submit)', output: 'Receipt with demand reference', description: 'Records the demand once; no booking.', commitAction: ['rnt_demand_submit'],
    run: (db, user, a: { previewId: string }) => { const pv = db.previews.find((x) => x.id === a.previewId); if (!pv) throw new ActionError('not_found', `Preview ${a.previewId} not found.`); if (pv.actionType !== 'rnt_demand_submit') throw new ActionError('unauthorized', `confirm_rental_demand cannot execute ${pv.actionType}.`); return commitPreview(user, a.previewId, 'MCP'); }, summarize: (r) => r.resultRef },
  { name: 'preview_allocation', mode: 'preview', permission: 'rental.allocate', input: 'demand_id, asset_ids, key', output: 'Reservation preview with per-asset checks and impact', description: 'A person confirms it in the UI; MCP cannot confirm a booking.',
    run: (_db, user, a: { demandId: string; assetIds: string[] | string; key?: string }) => createPreview(user, { actionType: 'rnt_reserve', target: { kind: 'rentalDemand', id: String(a.demandId).toUpperCase() }, params: { assetIds: a.assetIds, key: a.key ?? `mcp-${Date.now()}` } }, 'MCP'), summarize: (r) => `${r.id} ${r.checks.every((c: any) => c.ok) ? 'ready for human confirmation' : 'blocked'}` },
  { name: 'draft_extension_request', mode: 'preview', permission: 'rental.allocate', input: 'rental_id, new_end, reason', output: 'Extension preview: conflicts with bookings, planned work and PM', description: 'Dates stay unchanged until a person confirms.',
    run: (_db, user, a: { rentalId: string; newEnd: string; reason: string }) => createPreview(user, { actionType: 'rnt_extend', target: { kind: 'rental', id: String(a.rentalId).toUpperCase() }, params: { newEnd: a.newEnd, reason: a.reason } }, 'MCP'), summarize: (r) => `${r.id} ${r.checks.every((c: any) => c.ok) ? 'conflict-free' : 'blocked'}` },
  { name: 'draft_replacement_plan', mode: 'read', permission: 'rental.view', input: 'rental_id', output: 'Affected assignment, source fault and eligible replacement options', description: 'Plan only; reservation and handover are separate human steps.',
    run: (db, user, a: { rentalId: string }) => replacementPlan(db, user, a.rentalId), summarize: (r) => r.summary },
  { name: 'draft_handover_note', mode: 'read', permission: 'rental.view', input: 'rental_id', output: 'Pre-filled context for the handover form (no observations pre-filled)', description: 'Observations are captured by the person at the unit.',
    run: (db, user, a: { rentalId: string }) => { const r = rentalGuard(db, user, a.rentalId); const x = db.assets.find((y) => y.id === r.assetId)!; return { rentalId: r.id, assetId: x.id, customerId: r.customerId, site: r.siteId, window: `${fmtDateTime(r.start)} – ${fmtDateTime(r.end)}`, lastReturn: db.handovers.filter((h) => h.assetId === x.id && h.kind === 'Return').at(-1)?.condition ?? 'No previous return record', reminder: 'Scan the unit, observe each item yourself, attach a photo and record who received it.' }; }, summarize: (r) => r.rentalId },
  { name: 'draft_return_summary', mode: 'read', permission: 'rental.view', input: 'rental_id', output: 'Advisory comparison of handover and return records', description: 'No damage responsibility, liability or safety verdict.',
    run: (db, user, a: { rentalId: string }) => { const r = rentalGuard(db, user, a.rentalId); const h = db.handovers.find((x) => x.id === r.handoverId); const ret = db.handovers.find((x) => x.id === r.returnId);
      const diffs = h && ret ? ret.checklist.filter((c) => h.checklist.find((y) => y.item === c.item)?.result !== c.result).map((c) => `${c.item}: ${h.checklist.find((y) => y.item === c.item)?.result ?? '—'} at handover, ${c.result} at return`) : [];
      return { rentalId: r.id, handover: h ? { at: h.at, condition: h.condition, evidence: h.evidence } : null, return: ret ? { at: ret.at, condition: ret.condition, evidence: ret.evidence, discrepancy: ret.discrepancy ?? null } : null, differences: diffs,
        draft: !ret ? 'No return recorded yet.' : `Returned ${fmtDateTime(ret.at)}. ${diffs.length ? `Changed items: ${diffs.join('; ')}.` : 'No checklist item changed between handover and return.'}${ret.discrepancy ? ` Discrepancy noted: ${ret.discrepancy}.` : ''} Reviewer to decide the next step.`,
        limitations: ['Advisory text from recorded observations only.', 'Cannot detect hidden faults or assign responsibility.'] }; }, summarize: (r) => r.rentalId },
  { name: 'draft_fleet_report', mode: 'read', permission: 'rental.view', input: '—', output: 'Internal fleet brief from current counts', description: 'No revenue, price or saving figures.',
    run: (db, user) => fleetBrief(db, user), summarize: (r) => `${r.lines.length} line(s)` },
  { name: 'draft_rental_customer_update', mode: 'read', permission: 'rental.view', input: 'rental_id', output: 'Customer-safe update draft for M10/M11 review', description: 'Not sent; no ETA or commercial promise.',
    run: (db, user, a: { rentalId: string }) => { const r = rentalGuard(db, user, a.rentalId); const s = rentalState(db, r); const t = db.equipmentTypes.find((x) => x.id === db.assets.find((y) => y.id === r.assetId)?.typeId)?.name;
      const body = s === 'Affected by fault' || s === 'Replacement pending' ? `We have recorded a fault on the ${t} (${r.assetId}) on your rental ${r.id}. ${r.replacedBy ? `A replacement unit is reserved; we will confirm the handover with you.` : 'We are checking for an eligible replacement and will update you.'} No completion time is confirmed yet.`
        : s === 'Overdue return' ? `Your rental ${r.id} (${t} ${r.assetId}) passed its confirmed end on ${fmtDateTime(r.end)}. Please let us know where the unit is so we can arrange the return.`
          : `Your rental ${r.id} (${t} ${r.assetId}) is ${s.toLowerCase()} for ${fmtDateTime(r.start)} – ${fmtDateTime(r.end)}.`;
      return { rentalId: r.id, customerId: r.customerId, draft: body, review: 'Draft only: review and send through M10/M11. Nothing has been sent.' }; }, summarize: (r) => r.rentalId },
];
