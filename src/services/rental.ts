/**
 * M12 governed rental actions (preview → confirm through operations.ts). Every commit re-runs the
 * deterministic evaluator inside the store transaction, so a stale preview, a new hold or a
 * concurrent booking on the same asset is rejected and at most one overlapping reservation wins.
 * Asset state changes only through the same rules M08 uses (handover In Use; return → held for
 * review; authorized review → release record). No prices, contracts or external bookings.
 */
import { fmtDateTime, ms, nowISO, nowMs } from '../domain/clock';
import { normalizeCode, openFaults } from '../domain/equipment';
import { membershipOf } from '../domain/portal';
import { ACTIVE_JOB, authorityOf } from '../domain/quality';
import { can, inScope, type Permission } from '../domain/rbac';
import { CHECKLIST_ITEMS, CHECKLIST_REF, RENTAL_POLICY, affected, demandProgress, evaluateCandidate, type Candidate } from '../domain/rental';
import type { ActionPreviewRecord, ActionType, Asset, AuditEntry, DB, EquipmentTypeId, ID, Notification, Rental, RentalDemand, User, WorkOrder } from '../domain/types';
import { nextId, store } from '../data/store';
import { ActionError } from './errors';
import type { Receipt } from './operations';

export const RENTAL_ACTIONS = ['rnt_demand_submit', 'rnt_demand_review', 'rnt_reserve', 'rnt_cancel', 'rnt_handover', 'rnt_return', 'rnt_return_review', 'rnt_extend', 'rnt_replace'] as const;
export const isRentalAction = (a: string): boolean => (RENTAL_ACTIONS as readonly string[]).includes(a);
/** Only demand intake may be confirmed outside the UI; every booking, change and attestation is a human decision. */
export const RNT_HUMAN_ONLY: ActionType[] = ['rnt_demand_review', 'rnt_reserve', 'rnt_cancel', 'rnt_handover', 'rnt_return', 'rnt_return_review', 'rnt_extend', 'rnt_replace'];
export const RENTAL_ACTION_LABEL: Record<string, string> = {
  rnt_demand_submit: 'Submit rental demand', rnt_demand_review: 'Review rental demand', rnt_reserve: 'Confirm rental reservation', rnt_cancel: 'Cancel unused reservation',
  rnt_handover: 'Record rental handover', rnt_return: 'Record rental return', rnt_return_review: 'Review returned rental', rnt_extend: 'Extend rental', rnt_replace: 'Confirm replacement unit',
};
const PERM: Record<string, Permission> = {
  rnt_demand_submit: 'rental.demand', rnt_demand_review: 'rental.allocate', rnt_reserve: 'rental.allocate', rnt_cancel: 'rental.allocate',
  rnt_handover: 'rental.field', rnt_return: 'rental.field', rnt_return_review: 'rental.review', rnt_extend: 'rental.allocate', rnt_replace: 'rental.allocate',
};
type Check = ActionPreviewRecord['checks'][number];
type EvalInput = { actionType: ActionType; target: ActionPreviewRecord['target']; params?: Record<string, unknown> };
const str = (v: unknown) => String(v ?? '').trim();
const isoOk = (v: string) => !!v && !Number.isNaN(Date.parse(v));
const ids = (v: unknown): ID[] => (Array.isArray(v) ? v.map(str) : str(v).split(/[\s,]+/)).map((x) => x.toUpperCase()).filter(Boolean);
const rentalOf = (db: DB, id: ID) => db.rentals.find((r) => r.id === id);
const demandOf = (db: DB, id: ID) => db.rentalDemands.find((d) => d.id === id);
const failing = (c: Candidate) => c.gates.filter((g) => g.state !== 'Pass').map((g) => `${g.label}: ${g.detail}`).join('; ');
const checklistOf = (v: unknown) => (Array.isArray(v) ? v : []).map((x) => ({ item: str(x?.item), result: str(x?.result) })).filter((x) => x.item);

export function rentalTargetVersion(db: DB, t: ActionPreviewRecord['target']): string {
  if (t.kind === 'rentalDemand') { const d = demandOf(db, t.id); return d ? `rd:${d.version}|${demandProgress(db, d).allocated}` : 'missing'; }
  if (t.kind === 'rental') { const r = rentalOf(db, t.id); return r ? `rn:${r.version ?? 1}|${r.status}|${r.end}` : 'missing'; }
  return 'new';
}

function fieldChecks(db: DB, r: Rental, p: Record<string, unknown>, checks: Check[]) {
  const scanned = normalizeCode(str(p.scannedCode));
  checks.push({ label: 'Scanned or typed unit code matches the assignment', ok: scanned === r.assetId, detail: scanned ? (scanned === r.assetId ? r.assetId : `${scanned} is not ${r.assetId}; wrong unit`) : 'Scan the unit label or type its code' });
  const cl = checklistOf(p.checklist);
  const done = CHECKLIST_ITEMS.every((it) => ['OK', 'Observation'].includes(cl.find((x) => x.item === it)?.result ?? ''));
  checks.push({ label: `Every checklist item observed (${CHECKLIST_REF})`, ok: done, detail: done ? cl.map((x) => `${x.result}`).join(' · ') : 'Mark each item OK or Observation; nothing is pre-filled' });
  checks.push({ label: 'Observed condition recorded', ok: str(p.condition).length >= 10, detail: str(p.condition) || '10+ characters' });
  const ev = Array.isArray(p.evidence) ? p.evidence.filter(Boolean) : [];
  checks.push({ label: 'At least one photo attached', ok: ev.length > 0, detail: ev.length ? `${ev.length} file(s)` : 'Attach a photo (camera or file)' });
  if (p.meterHours !== undefined && str(p.meterHours) !== '') checks.push({ label: 'Meter reading is a number', ok: Number(p.meterHours) >= 0, detail: `${str(p.meterHours)} h (as read)` });
  checks.push({ label: 'Online server validation (no offline handover or return)', ok: p.offline !== true, detail: p.offline === true ? 'Saved as a draft on the device only; confirm when online' : 'Online' });
  void db;
}

export function evaluateRental(db: DB, user: User, input: EvalInput) {
  const p = input.params ?? {};
  const checks: Check[] = [];
  const warnings: string[] = [];
  const changes: string[] = [];
  const perm = PERM[input.actionType];
  let siteId: ID | undefined;
  let notFound: string | undefined;
  const now = nowMs();
  const rentalT = () => { const r = rentalOf(db, input.target.id); if (!r) notFound = `${input.target.id} does not exist.`; else siteId = r.siteId; return r; };
  const demandT = () => { const d = demandOf(db, input.target.id); if (!d) notFound = `${input.target.id} does not exist.`; else siteId = d.siteId; return d; };
  switch (input.actionType) {
    case 'rnt_demand_submit': {
      const m = membershipOf(db, user);
      const cust = user.role === 'customer' ? m?.customerId ?? '' : str(p.customerId);
      const site = str(p.siteId);
      if (user.role === 'customer') {
        checks.push({ label: 'Your portal access is active', ok: !!m, detail: m ? `${m.id} · ${m.role}` : 'No active membership' });
        checks.push({ label: 'Site is one you are authorized for', ok: !!m && m.siteIds.includes(site), detail: site || 'Choose a site' });
      } else {
        siteId = site || undefined;
        const rel = db.customerSites.find((x) => x.customerId === cust && x.siteId === site && x.status === 'Active');
        checks.push({ label: 'Customer has an active relationship at this site (M10)', ok: !!rel, detail: rel ? rel.id : `${cust || 'no customer'} @ ${site || 'no site'}` });
      }
      const typeOk = db.equipmentTypes.some((t) => t.id === str(p.typeId));
      checks.push({ label: 'Equipment class chosen', ok: typeOk, detail: str(p.typeId) || 'Choose a class' });
      const q = Number(p.quantity);
      checks.push({ label: 'Quantity 1 to 10', ok: Number.isInteger(q) && q >= 1 && q <= 10, detail: str(p.quantity) || 'Missing' });
      const s0 = str(p.start), s1 = str(p.end);
      const okIv = isoOk(s0) && isoOk(s1) && ms(s0) < ms(s1);
      checks.push({ label: 'Interval has a start before its end', ok: okIv, detail: okIv ? `${fmtDateTime(s0)} – ${fmtDateTime(s1)} (Riyadh)` : 'Enter a valid start and end' });
      checks.push({ label: `Start allows the ${RENTAL_POLICY.leadMin} min lead time (demo policy)`, ok: okIv && ms(s0) >= now + RENTAL_POLICY.leadMin * 60_000 - 60_000, detail: okIv ? fmtDateTime(s0) : '—' });
      checks.push({ label: 'Purpose described', ok: str(p.purpose).length >= 5, detail: str(p.purpose) || '5+ characters' });
      checks.push({ label: 'Submit key present (prevents duplicates)', ok: str(p.submitKey).length >= 6, detail: str(p.submitKey) || 'Missing' });
      if (db.rentalDemands.some((d) => d.idempotencyKey === str(p.submitKey))) warnings.push('Already received. Confirming returns the same reference; nothing new is created.');
      const dup = okIv ? db.rentalDemands.find((d) => d.customerId === cust && d.siteId === site && d.typeId === str(p.typeId) && ['Submitted', 'Reviewed'].includes(d.status) && ms(d.start) < ms(s1) && ms(s0) < ms(d.end)) : undefined;
      if (dup) warnings.push(`Possible duplicate: ${dup.id} already asks for ${dup.quantity} ${dup.typeId} at ${dup.siteId} in an overlapping window. Confirm only if this is a separate need.`);
      if (p.aiDrafted) warnings.push('Fields were suggested by the simulated assistant. The original text is kept with the demand; a coordinator reviews requirements before allocation.');
      changes.push(`Record a rental demand for ${q || '?'} × ${str(p.typeId) || '?'} at ${site || '?'}${user.role === 'customer' ? '' : ` for ${cust}`}`, 'Route to a fleet coordinator for review', 'No unit is booked and no price or commitment is made');
      break;
    }
    case 'rnt_demand_review': {
      const d = demandT(); if (!d) break;
      const dec = str(p.decision);
      checks.push({ label: 'Demand is awaiting review', ok: d.status === 'Submitted', detail: d.status });
      checks.push({ label: 'Decision chosen', ok: ['approve', 'reject'].includes(dec), detail: dec || 'Approve or reject' });
      if (dec === 'reject') checks.push({ label: 'Rejection reason recorded', ok: str(p.reason).length >= 5, detail: str(p.reason) || 'Reason required' });
      if (dec === 'approve') {
        const q = p.quantity === undefined || str(p.quantity) === '' ? d.quantity : Number(p.quantity);
        checks.push({ label: 'Approved quantity 1 to 10', ok: Number.isInteger(q) && q >= 1 && q <= 10, detail: String(q) });
        if (q !== d.requested.quantity) warnings.push(`Approved quantity ${q} differs from requested ${d.requested.quantity}; both are kept.`);
        changes.push(`${d.id} → Reviewed (${q} × ${d.typeId}${ids(p.modelIds).length ? `, models ${ids(p.modelIds).join(', ')}` : ''}); ready for allocation`);
      } else changes.push(`${d.id} → Rejected with reason; history kept`);
      break;
    }
    case 'rnt_reserve': {
      const d = demandT(); if (!d) break;
      const pr = demandProgress(db, d);
      const list = ids(p.assetIds);
      const done = db.rentals.filter((r) => str(p.key) && r.idempotencyKey?.startsWith(`rsv:${str(p.key)}:`));
      if (done.length) { warnings.push(`Already confirmed with this key (${done.map((r) => r.id).join(', ')}). Confirming returns the original receipt; nothing is booked twice.`); break; }
      checks.push({ label: 'Demand reviewed and still open', ok: d.status === 'Reviewed' && ms(d.end) > now, detail: `${d.status}; ends ${fmtDateTime(d.end)}` });
      checks.push({ label: `Units chosen within the remaining quantity (${pr.remaining} of ${d.quantity})`, ok: list.length >= 1 && list.length <= pr.remaining && new Set(list).size === list.length, detail: list.join(', ') || 'Choose at least one eligible unit' });
      for (const id of list) {
        const ua = db.assets.find((x) => x.id === id);
        if (!ua || !inScope(user, db, ua.siteId)) { checks.push({ label: `${id}: unit inside your site scope`, ok: false, detail: 'Not found in your scope' }); continue; }
        const c = evaluateCandidate(db, id, { customerId: d.customerId, siteId: d.siteId, typeId: d.typeId, modelIds: d.modelIds, start: d.start, end: d.end });
        checks.push({ label: `${id}: deterministic constraints Eligible`, ok: c.result === 'Eligible', detail: c.result === 'Eligible' ? `Eligible (score ${c.score})` : `${c.result}: ${failing(c)}` });
      }
      checks.push({ label: 'Reservation key present (prevents double booking on retry)', ok: str(p.key).length >= 6, detail: str(p.key) || 'Missing' });
      if (pr.remaining - list.length > 0) warnings.push(`${pr.remaining - list.length} unit(s) stay unallocated; the demand shows as partially allocated.`);
      changes.push(...list.map((id) => `Confirm one reservation: ${id} for ${d.customerId} at ${d.siteId}, ${fmtDateTime(d.start)} – ${fmtDateTime(d.end)}`), 'Asset operational state is not changed (it changes only at handover)', 'Calendars, free pool and future capacity refresh from the new interval');
      break;
    }
    case 'rnt_cancel': {
      const r = rentalT(); if (!r) break;
      checks.push({ label: 'Reservation not yet handed over', ok: r.status === 'Booked', detail: r.status });
      checks.push({ label: 'Cancellation reason recorded', ok: str(p.reason).length >= 5, detail: str(p.reason) || 'Reason required' });
      changes.push(`${r.id} → Cancelled; its interval is released for other demand. History kept; no financial consequence is recorded.`);
      break;
    }
    case 'rnt_handover': {
      const r = rentalT(); if (!r) break;
      const a = db.assets.find((x) => x.id === r.assetId)!;
      checks.push({ label: 'Confirmed reservation awaiting handover', ok: r.status === 'Booked', detail: r.status });
      const inWin = now >= ms(r.start) - RENTAL_POLICY.handoverWindowMin * 60_000 && now < ms(r.end);
      checks.push({ label: `Within the handover window (from ${RENTAL_POLICY.handoverWindowMin} min before start)`, ok: inWin, detail: `${fmtDateTime(r.start)} – ${fmtDateTime(r.end)}` });
      checks.push({ label: 'Asset is Available (not In Use, under maintenance or awaiting release)', ok: a.availability === 'Available', detail: a.availability });
      const c = evaluateCandidate(db, a.id, { customerId: r.customerId, siteId: r.siteId ?? a.siteId, typeId: a.typeId, start: new Date(now).toISOString(), end: r.end, excludeRentalIds: [r.id] });
      for (const gt of c.gates.filter((x) => x.state === 'Blocked' || (x.state === 'Conditional' && x.label === 'Location and custody'))) checks.push({ label: gt.label, ok: false, detail: gt.detail });
      for (const gt of c.gates.filter((x) => x.state === 'Conditional' && x.label !== 'Location and custody')) warnings.push(`${gt.label}: ${gt.detail}`);
      fieldChecks(db, r, p, checks);
      checks.push({ label: 'Acknowledged by the person receiving the unit', ok: str(p.acknowledgedBy).length >= 3, detail: str(p.acknowledgedBy) || 'Name of the person present (not a legal signature)' });
      if (r.replaces) warnings.push(`Replacement for ${r.replaces}. The original assignment stays open until its own return is recorded.`);
      warnings.push('Simulated handover for demonstration. Real site access authorization is separate.');
      changes.push(`${r.id} → Active assignment (custody with ${r.customerId})`, `${a.id}: Available → In Use through the shared asset service (readiness unchanged)`, 'Immutable handover receipt with checklist, evidence and acknowledgment');
      break;
    }
    case 'rnt_return': {
      const r = rentalT(); if (!r) break;
      const a = db.assets.find((x) => x.id === r.assetId)!;
      checks.push({ label: 'Assignment is on hire', ok: r.status === 'On hire', detail: r.status });
      fieldChecks(db, r, p, checks);
      if (ms(r.end) <= now) warnings.push(`Returned after the confirmed end (${fmtDateTime(r.end)}). The late period is recorded; no charge or penalty is calculated.`);
      if (str(p.discrepancy)) warnings.push('Discrepancy recorded. The reviewer decides the next step; no damage responsibility is assigned here.');
      changes.push(`${r.id} → Returned, awaiting review`, `New return-review hold on ${a.id}${a.availability === 'In Use' || a.availability === 'Available' ? `; ${a.availability} → Awaiting Authorized Release` : ` (stays ${a.availability})`}`, 'The unit is NOT made available by this return; an authorized reviewer decides');
      break;
    }
    case 'rnt_return_review': {
      const r = rentalT(); if (!r) break;
      const a = db.assets.find((x) => x.id === r.assetId)!;
      const dec = str(p.decision);
      const ret = db.handovers.find((h) => h.id === r.returnId);
      checks.push({ label: 'Return recorded and awaiting review', ok: r.status === 'Returned', detail: r.status });
      checks.push({ label: 'Decision chosen', ok: ['accept', 'maintenance'].includes(dec), detail: dec || 'Return to pool or route to maintenance' });
      checks.push({ label: 'Reviewer is not the person who recorded the return', ok: !ret || ret.by !== user.id, detail: ret ? `Return by ${ret.by}` : 'No return record' });
      checks.push({ label: 'Review note recorded', ok: str(p.note).length >= 10, detail: str(p.note) || '10+ characters' });
      const others = otherRestrictions(db, a, r.returnHoldId);
      if (dec === 'accept') {
        const auth = authorityOf(db, user.id, 'Release', a);
        checks.push({ label: 'Your release authority covers this asset (M08)', ok: !!auth.valid, detail: auth.valid ? `${auth.valid.id}, valid to ${auth.valid.expiresAt.slice(0, 10)}` : auth.why! });
        changes.push(`Clear ${r.returnHoldId ?? 'the return-review hold'}; close ${r.id}`);
        if (others.length) { warnings.push(`Other restrictions remain, so ${a.id} stays ${a.availability}: ${others.join('; ')}`); changes.push(`${a.id} stays ${a.availability}`); }
        else changes.push(`${a.id}: ${a.availability} → Available with a release record (simulated, M08)`);
      } else if (dec === 'maintenance') changes.push(`Keep ${r.returnHoldId ?? 'existing holds'}; draft an inspection job for ${a.id}; close ${r.id}`, `${a.id} stays ${a.availability}`);
      break;
    }
    case 'rnt_extend': {
      const r = rentalT(); if (!r) break;
      const a = db.assets.find((x) => x.id === r.assetId)!;
      const ne = str(p.newEnd);
      checks.push({ label: 'Reservation or assignment is live', ok: r.status === 'Booked' || r.status === 'On hire', detail: r.status });
      const okEnd = isoOk(ne) && ms(ne) > ms(r.end) && ms(ne) > now;
      checks.push({ label: 'New end is after the current end and in the future', ok: okEnd, detail: okEnd ? `${fmtDateTime(r.end)} → ${fmtDateTime(ne)}` : 'Choose a later end' });
      checks.push({ label: 'Reason recorded', ok: str(p.reason).length >= 5, detail: str(p.reason) || 'Reason required' });
      if (okEnd) {
        const c = evaluateCandidate(db, a.id, { customerId: r.customerId, siteId: r.siteId ?? a.siteId, typeId: a.typeId, start: r.end, end: ne, excludeRentalIds: [r.id] });
        for (const gt of c.gates.filter((x) => x.state === 'Blocked' || (x.state === 'Conditional' && x.label === 'PM obligation'))) checks.push({ label: `Extension window: ${gt.label}`, ok: false, detail: gt.detail });
        for (const gt of c.gates.filter((x) => x.state === 'Conditional' && x.label !== 'PM obligation')) warnings.push(`${gt.label}: ${gt.detail}`);
      }
      changes.push(`${r.id}: end ${fmtDateTime(r.end)} → ${okEnd ? fmtDateTime(ne) : '?'}; the original end ${fmtDateTime(r.originalEnd ?? r.end)} is kept in history`, 'No charge, penalty or PM due date change');
      break;
    }
    case 'rnt_replace': {
      const r = rentalT(); if (!r) break;
      const a = db.assets.find((x) => x.id === r.assetId)!;
      const done = str(p.key) ? db.rentals.find((x) => x.idempotencyKey === `rpl:${str(p.key)}`) : undefined;
      if (done) { warnings.push(`Already arranged as ${done.id}. Confirming returns the original receipt.`); break; }
      const live = r.replacedBy ? rentalOf(db, r.replacedBy) : undefined;
      checks.push({ label: 'Assignment is on hire', ok: r.status === 'On hire', detail: r.status });
      checks.push({ label: 'Original unit has a validated fault, hold or restriction', ok: affected(db, a.id), detail: affected(db, a.id) ? `${a.id} ${a.availability}; open corrective work or hold recorded` : 'No validated fault or hold: a replacement is not justified' });
      checks.push({ label: 'No replacement already arranged', ok: !live || live.status === 'Cancelled', detail: live ? `${live.id} ${live.status}` : 'None' });
      const rep = str(p.assetId).toUpperCase();
      const start = new Date(Math.max(now, ms(r.start))).toISOString();
      const repA = rep ? db.assets.find((x) => x.id === rep) : undefined;
      if (rep && (!repA || !inScope(user, db, repA.siteId))) { checks.push({ label: 'Replacement unit inside your site scope', ok: false, detail: 'Not found in your scope' }); break; }
      const c = rep ? evaluateCandidate(db, rep, { customerId: r.customerId, siteId: r.siteId ?? a.siteId, typeId: a.typeId, start, end: r.end }) : undefined;
      checks.push({ label: 'Replacement unit is Eligible for the remaining interval', ok: !!c && rep !== a.id && c.result === 'Eligible', detail: !rep ? 'Choose a unit' : rep === a.id ? 'Same unit' : c!.result === 'Eligible' ? `${rep} Eligible (score ${c!.score})` : `${c!.result}: ${failing(c!)}` });
      checks.push({ label: 'Replacement key present', ok: str(p.key).length >= 6, detail: str(p.key) || 'Missing' });
      warnings.push('The original fault, hold and assignment stay linked and unchanged. The replacement needs its own handover; the original needs its own return.');
      changes.push(`Confirm reservation for ${rep || '?'} (${fmtDateTime(start)} – ${fmtDateTime(r.end)}) linked to ${r.id}`, `${r.id} marked replacement pending; ${a.id} state unchanged`);
      break;
    }
  }
  if (notFound) checks.push({ label: 'Record exists', ok: false, detail: notFound });
  if (siteId && user.role !== 'customer') checks.unshift({ label: 'Inside your site scope', ok: inScope(user, db, siteId), detail: siteId });
  checks.unshift({ label: 'Your role permits this action', ok: can(user.role, perm), detail: user.role });
  return { checks, warnings, changes, perm, siteId: user.role === 'customer' ? undefined : siteId, notFound, ok: !notFound && checks.every((c) => c.ok) };
}

function otherRestrictions(db: DB, a: Asset, exceptHold?: ID) {
  const out: string[] = [];
  for (const h of db.holds.filter((x) => x.assetId === a.id && x.state === 'Active' && x.id !== exceptHold)) out.push(`${h.id} ${h.reason}`);
  for (const f of openFaults(db, a.id)) out.push(`${f.id} open incident`);
  for (const w of db.workOrders.filter((x) => x.assetId === a.id && (ACTIVE_JOB.includes(x.status) || x.status === 'Awaiting Review'))) out.push(`${w.id} ${w.status}`);
  if (a.availability === 'Breakdown' || a.availability === 'Maintenance') out.push(`asset ${a.availability}`);
  return out;
}

const note = (d: DB, toRole: User['role'], siteId: ID | undefined, title: string, body: string, link: Notification['link'], key: string, ruleId: string, toCustomerId?: ID) => {
  if (d.notifications.some((n) => n.dedupeKey === key)) return;
  d.notifications.push({ id: nextId(d, 'N'), at: nowISO(), toRole, toSiteId: siteId, title, body, severity: 'info', link, ruleId, read: false, dedupeKey: key, toCustomerId });
};

export function executeRental(user: User, pv: ActionPreviewRecord, via: AuditEntry['via']): Receipt {
  const p = pv.params;
  const auditIds: ID[] = [];
  return store.transact(user, via, (d, audit0): Receipt => {
    const audit = (a: Omit<AuditEntry, 'id' | 'at' | 'actorUserId' | 'actorRole' | 'via' | 'outcome'>) => { audit0({ outcome: 'success', ...a }); auditIds.push(`AUD-${String(d.counters.AUD ?? 0).padStart(6, '0')}`); };
    // Re-evaluate inside the transaction: concurrent bookings, new holds and changed state are caught here.
    const ev = evaluateRental(d, user, pv);
    const bad = ev.checks.find((c) => !c.ok);
    if (bad) throw new ActionError('validation', `${bad.label}: ${bad.detail ?? 'check failed'}. Nothing was changed.`);
    const hist = (r: { history?: { at: string; by: ID; note: string }[] }, n: string) => (r.history ??= []).push({ at: nowISO(), by: user.id, note: n });
    const setAvail = (a: Asset, to: Asset['availability'], why: string) => {
      if (a.availability === to) return;
      const from = a.availability; a.availability = to; a.availabilitySince = nowISO(); a.version++;
      audit({ action: 'Availability changed', entity: 'asset', entityId: a.id, detail: why, before: from, after: to });
    };
    let resultRef = ''; let message = ''; let replayed = false;
    switch (pv.actionType) {
      case 'rnt_demand_submit': {
        const prior = d.rentalDemands.find((x) => x.idempotencyKey === str(p.submitKey));
        if (prior) {
          if (prior.createdBy !== user.id) throw new ActionError('conflict', 'This submit key is already in use. Start a new request.');
          resultRef = prior.id; message = `Already received as ${prior.id}. Nothing new was created.`; replayed = true; break;
        }
        const cust = user.role === 'customer' ? membershipOf(d, user)!.customerId : str(p.customerId);
        const typeId = str(p.typeId) as EquipmentTypeId;
        const modelIds = ids(p.modelIds);
        const q = Number(p.quantity);
        const x: RentalDemand = { id: nextId(d, 'RD'), customerId: cust, siteId: str(p.siteId), typeId, modelIds: modelIds.length ? modelIds : undefined, quantity: q, start: new Date(str(p.start)).toISOString(), end: new Date(str(p.end)).toISOString(),
          purpose: str(p.purpose), source: user.role === 'customer' ? 'Customer portal' : 'Internal', original: str(p.original) || undefined, aiDrafted: p.aiDrafted === true || undefined,
          requested: { typeId, modelIds: modelIds.length ? modelIds : undefined, quantity: q, start: new Date(str(p.start)).toISOString(), end: new Date(str(p.end)).toISOString() },
          status: 'Submitted', createdBy: user.id, createdAt: nowISO(), version: 1, idempotencyKey: str(p.submitKey), history: [] };
        hist(x, `Submitted (${x.source})${x.aiDrafted ? '; AI-suggested fields reviewed by the submitter' : ''}`);
        d.rentalDemands.push(x);
        note(d, 'supervisor', x.siteId, `Rental demand ${x.id}`, `${q} × ${typeId} for ${cust}, ${fmtDateTime(x.start)} – ${fmtDateTime(x.end)}. Needs review.`, { kind: 'rentalDemand', id: x.id }, `rd:${x.id}`, 'AR-90');
        if (user.role === 'customer') note(d, 'customer', undefined, `Rental request ${x.id} received`, 'A coordinator will review it. Nothing is booked yet.', { kind: 'rentalDemand', id: x.id }, `rd-ack:${x.id}`, 'AR-90', cust);
        audit({ action: 'Rental demand submitted', entity: 'rentalDemand', entityId: x.id, detail: `${q} × ${typeId} at ${x.siteId} for ${cust}; no booking`, before: 'none', after: 'Submitted' });
        resultRef = x.id; message = `Demand ${x.id} received. Nothing is booked yet; a coordinator reviews it next.`;
        break;
      }
      case 'rnt_demand_review': {
        const x = demandOf(d, pv.target.id)!;
        if (str(p.decision) === 'approve') {
          const q = p.quantity === undefined || str(p.quantity) === '' ? x.quantity : Number(p.quantity);
          const models = ids(p.modelIds);
          Object.assign(x, { status: 'Reviewed', quantity: q, modelIds: models.length ? models : x.modelIds, reviewedBy: user.id, reviewedAt: nowISO() });
          hist(x, `Reviewed: ${q} × ${x.typeId}${str(p.reason) ? `; ${str(p.reason)}` : ''}`);
        } else {
          Object.assign(x, { status: 'Rejected', reason: str(p.reason), reviewedBy: user.id, reviewedAt: nowISO() });
          hist(x, `Rejected: ${str(p.reason)}`);
        }
        x.version++;
        audit({ action: 'Rental demand reviewed', entity: 'rentalDemand', entityId: x.id, detail: `${x.status}${x.reason ? `: ${x.reason}` : ''}`, before: 'Submitted', after: x.status });
        resultRef = x.id; message = `${x.id} ${x.status === 'Reviewed' ? 'approved for allocation' : 'rejected'}.`;
        break;
      }
      case 'rnt_reserve': {
        const x = demandOf(d, pv.target.id)!;
        const prior = d.rentals.filter((r) => r.idempotencyKey?.startsWith(`rsv:${str(p.key)}:`));
        if (prior.length) { resultRef = prior.map((r) => r.id).join(', '); message = `Already confirmed: ${resultRef}. No double booking.`; replayed = true; break; }
        const made: ID[] = [];
        for (const assetId of ids(p.assetIds)) {
          const r: Rental = { id: nextId(d, 'RNT'), assetId, customerId: x.customerId, siteId: x.siteId, start: x.start, end: x.end, originalEnd: x.end, status: 'Booked', demandId: x.id,
            confirmedBy: user.id, confirmedAt: nowISO(), idempotencyKey: `rsv:${str(p.key)}:${assetId}`, version: 1, history: [] };
          hist(r, `Reservation confirmed after deterministic evaluation (${RENTAL_POLICY.ref})`);
          d.rentals.push(r); made.push(r.id);
          audit({ action: 'Rental reservation confirmed', entity: 'rental', entityId: r.id, detail: `${assetId} for ${x.customerId} at ${x.siteId}, ${fmtDateTime(x.start)} – ${fmtDateTime(x.end)} (demand ${x.id})`, before: 'none', after: 'Booked' });
        }
        x.version++; hist(x, `Allocated ${made.join(', ')}`);
        const pr = demandProgress(d, x);
        resultRef = made.join(', '); message = `Confirmed ${made.join(', ')}. ${pr.remaining ? `${pr.remaining} unit(s) still unallocated.` : 'Demand fully allocated.'} Asset state is unchanged until handover.`;
        break;
      }
      case 'rnt_cancel': {
        const r = rentalOf(d, pv.target.id)!;
        r.status = 'Cancelled'; r.cancelReason = str(p.reason); r.version = (r.version ?? 1) + 1; hist(r, `Cancelled before handover: ${str(p.reason)}`);
        const orig = r.replaces ? rentalOf(d, r.replaces) : undefined;
        if (orig) hist(orig, `Replacement ${r.id} cancelled`);
        audit({ action: 'Rental reservation cancelled', entity: 'rental', entityId: r.id, detail: str(p.reason), before: 'Booked', after: 'Cancelled' });
        resultRef = r.id; message = `${r.id} cancelled; its interval is free again.`;
        break;
      }
      case 'rnt_handover': {
        const r = rentalOf(d, pv.target.id)!;
        const a = d.assets.find((x) => x.id === r.assetId)!;
        const id = nextId(d, 'HO');
        d.handovers.push({ id, rentalId: r.id, assetId: a.id, kind: 'Handover', at: nowISO(), by: user.id, scannedCode: normalizeCode(str(p.scannedCode)), meterHours: str(p.meterHours) ? Number(p.meterHours) : undefined,
          checklistRef: CHECKLIST_REF, checklist: checklistOf(p.checklist) as DB['handovers'][number]['checklist'], condition: str(p.condition), evidence: (p.evidence as string[]).map(String), acknowledgedBy: str(p.acknowledgedBy), synthetic: true });
        r.status = 'On hire'; r.handedOverAt = nowISO(); r.handoverId = id; r.version = (r.version ?? 1) + 1; hist(r, `Handover ${id} recorded`);
        a.rentalRef = r.id;
        setAvail(a, 'In Use', `Rental handover ${id} (${r.id}); simulated`);
        audit({ action: 'Rental handover recorded', entity: 'rental', entityId: r.id, detail: `${id}: ${a.id} to ${r.customerId}; acknowledged by ${str(p.acknowledgedBy)} (not a legal signature)`, before: 'Booked', after: 'On hire' });
        resultRef = id; message = `${id}: ${a.id} handed over; ${r.id} is active. Readiness is unchanged (In Use counts as operational).`;
        break;
      }
      case 'rnt_return': {
        const r = rentalOf(d, pv.target.id)!;
        const a = d.assets.find((x) => x.id === r.assetId)!;
        const id = nextId(d, 'HO');
        d.handovers.push({ id, rentalId: r.id, assetId: a.id, kind: 'Return', at: nowISO(), by: user.id, scannedCode: normalizeCode(str(p.scannedCode)), meterHours: str(p.meterHours) ? Number(p.meterHours) : undefined,
          checklistRef: CHECKLIST_REF, checklist: checklistOf(p.checklist) as DB['handovers'][number]['checklist'], condition: str(p.condition), evidence: (p.evidence as string[]).map(String), discrepancy: str(p.discrepancy) || undefined, synthetic: true });
        const hid = nextId(d, 'EH');
        d.holds.push({ id: hid, assetId: a.id, source: 'Manual', sourceRef: r.id, reason: `Rental return review pending (${r.id})`, state: 'Active', ownerRole: 'quality', siteId: a.siteId, openedBy: user.id, openedAt: nowISO() });
        r.status = 'Returned'; r.returnedAt = nowISO(); r.returnId = id; r.returnHoldId = hid; r.version = (r.version ?? 1) + 1; hist(r, `Return ${id} recorded; review hold ${hid}`);
        if (a.rentalRef === r.id) a.rentalRef = undefined;
        if (a.availability === 'In Use' || a.availability === 'Available') setAvail(a, 'Awaiting Authorized Release', `Rental return ${id}: held for review (${hid})`);
        note(d, 'quality', a.siteId, `Rental return to review: ${a.id}`, `${r.id} returned${str(p.discrepancy) ? ' with a discrepancy' : ''}. Review before the unit is used again.`, { kind: 'rental', id: r.id }, `ret:${r.id}`, 'AR-94');
        audit({ action: 'Rental return recorded', entity: 'rental', entityId: r.id, detail: `${id}: ${a.id} received; hold ${hid}${str(p.discrepancy) ? `; discrepancy: ${str(p.discrepancy)}` : ''}`, before: 'On hire', after: 'Returned' });
        resultRef = id; message = `${id}: return recorded. ${a.id} is held for review (${hid}); it is not available yet.`;
        break;
      }
      case 'rnt_return_review': {
        const r = rentalOf(d, pv.target.id)!;
        const a = d.assets.find((x) => x.id === r.assetId)!;
        const h = d.holds.find((x) => x.id === r.returnHoldId);
        let releaseId: ID | undefined; let woId: ID | undefined;
        if (str(p.decision) === 'accept') {
          if (h && h.state === 'Active') Object.assign(h, { state: 'Cleared', clearedBy: user.id, clearedAt: nowISO(), clearNote: `Rental return review: ${str(p.note)}` });
          if (!otherRestrictions(d, a, r.returnHoldId).length && a.availability === 'Awaiting Authorized Release') {
            const auth = authorityOf(d, user.id, 'Release', a).valid!;
            releaseId = nextId(d, 'REL');
            const before = a.availability;
            setAvail(a, 'Available', `Authorized release ${releaseId} after rental return review (simulated)`);
            d.releases.push({ id: releaseId, assetId: a.id, siteId: a.siteId, workOrderIds: [], reviewIds: [], submissionVersions: [], disposition: 'Return to service', decidedBy: user.id, authorityId: auth.id, reason: `Rental return review ${r.id}: ${str(p.note)}`, at: nowISO(), before, after: 'Available', holdsChecked: d.holds.filter((x) => x.assetId === a.id).map((x) => x.id), simulated: true });
          }
        } else {
          const w: WorkOrder = { id: nextId(d, 'WO'), title: `Post-rental condition check (${r.id})`, type: 'Inspection', assetId: a.id, siteId: a.siteId, customerId: a.customerId, priority: 'P3', status: 'Draft', createdAt: nowISO(), createdBy: user.id,
            dueAt: new Date(nowMs() + 72 * 3600_000).toISOString(), estimatedHours: 2, loggedHours: 0, description: str(p.note), scope: str(p.note), source: 'Inspection', version: 1, origin: 'Manual',
            history: [{ at: nowISO(), from: null, to: 'Draft', by: user.id, note: `From rental return review of ${r.id}` }] };
          d.workOrders.push(w); woId = w.id;
          note(d, 'supervisor', a.siteId, `New draft ${w.id}`, `Inspection on ${a.id} after rental return. Needs triage.`, { kind: 'workOrder', id: w.id }, `wo-draft:${w.id}`, 'AR-94');
        }
        r.status = 'Closed'; r.review = { by: user.id, at: nowISO(), decision: str(p.decision) === 'accept' ? 'Return to pool' : 'Route to maintenance', note: str(p.note), releaseId, workOrderId: woId };
        r.version = (r.version ?? 1) + 1; hist(r, `Review: ${r.review.decision}${releaseId ? ` (${releaseId})` : ''}${woId ? ` (${woId})` : ''}`);
        audit({ action: 'Rental return reviewed', entity: 'rental', entityId: r.id, detail: `${r.review.decision}; ${a.id} now ${a.availability}${releaseId ? `; release ${releaseId} (simulated)` : ''}${woId ? `; draft ${woId}` : ''}`, before: 'Returned', after: 'Closed' });
        resultRef = r.id; message = `${r.id} closed: ${r.review.decision}. ${a.id} is ${a.availability}${releaseId ? ` (release ${releaseId}, simulated)` : ''}${woId ? `; draft ${woId} created` : ''}.`;
        break;
      }
      case 'rnt_extend': {
        const r = rentalOf(d, pv.target.id)!;
        const before = r.end;
        r.originalEnd ??= r.end; r.end = new Date(str(p.newEnd)).toISOString(); r.version = (r.version ?? 1) + 1;
        hist(r, `Extended ${fmtDateTime(before)} → ${fmtDateTime(r.end)}: ${str(p.reason)}`);
        audit({ action: 'Rental extended', entity: 'rental', entityId: r.id, detail: `${str(p.reason)} (original end ${fmtDateTime(r.originalEnd)})`, before, after: r.end });
        resultRef = r.id; message = `${r.id} now ends ${fmtDateTime(r.end)}. The previous end is kept in history.`;
        break;
      }
      case 'rnt_replace': {
        const r = rentalOf(d, pv.target.id)!;
        const prior = d.rentals.find((x) => x.idempotencyKey === `rpl:${str(p.key)}`);
        if (prior) { resultRef = prior.id; message = `Already arranged as ${prior.id}.`; replayed = true; break; }
        const rep: Rental = { id: nextId(d, 'RNT'), assetId: str(p.assetId).toUpperCase(), customerId: r.customerId, siteId: r.siteId, start: new Date(Math.max(nowMs(), ms(r.start))).toISOString(), end: r.end, originalEnd: r.end,
          status: 'Booked', demandId: r.demandId, replaces: r.id, confirmedBy: user.id, confirmedAt: nowISO(), idempotencyKey: `rpl:${str(p.key)}`, version: 1, history: [] };
        hist(rep, `Replacement for ${r.id} (${r.assetId}) confirmed after deterministic evaluation`);
        d.rentals.push(rep);
        r.replacedBy = rep.id; r.version = (r.version ?? 1) + 1; hist(r, `Replacement ${rep.id} (${rep.assetId}) arranged; original fault and assignment unchanged`);
        audit({ action: 'Rental replacement confirmed', entity: 'rental', entityId: rep.id, detail: `${rep.assetId} replaces ${r.assetId} on ${r.id}`, before: 'none', after: 'Booked' });
        resultRef = rep.id; message = `${rep.id}: ${rep.assetId} reserved as the replacement. Record its handover, then the return of ${r.assetId}.`;
        break;
      }
    }
    return { previewId: pv.id, actionType: pv.actionType, resultRef, message, auditIds, replayed };
  });
}
