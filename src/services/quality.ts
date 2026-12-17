/**
 * M08 quality services. Reviewer assignment, technical acceptance, holds and
 * authorized release go through the shared preview → confirm → audit flow
 * (operations.ts dispatches here). Acceptance never changes availability; release
 * is a separate human decision that re-runs every gate at commit. Release, acceptance
 * and hold clearance are HUMAN_ONLY: the commit path refuses them from MCP/automation.
 * SIMULATED: nothing here authorizes real equipment.
 */
import { nowISO } from '../domain/clock';
import { authorityOf, eligibleReviewers, independent, inspectionDeviations, inspectionFor, inspectionGaps, releaseAssessment, reviewState, templateFor, templateOf } from '../domain/quality';
import { can, inScope, type Permission } from '../domain/rbac';
import type { ActionPreviewRecord, ActionType, Asset, AuditEntry, DB, ID, InspectionResult, User } from '../domain/types';
import { latestSubmission, submissionGaps } from '../domain/workorders';
import { nextId, store } from '../data/store';
import { ActionError } from './errors';
import type { Receipt } from './operations';

export const Q_ACTIONS: ActionType[] = ['q_assign', 'q_accept', 'q_release', 'q_hold_raise', 'q_hold_clear'];
export const isQualityAction = (t: ActionType) => Q_ACTIONS.includes(t);
/** Protected technical decisions: never invokable by AI tools or automation. */
export const HUMAN_ONLY: ActionType[] = ['q_accept', 'q_release', 'q_hold_clear'];
export const Q_ACTION_LABEL: Record<string, string> = {
  q_assign: 'Assign quality reviewer', q_accept: 'Accept technical review', q_release: 'Record authorized release (simulated)', q_hold_raise: 'Raise equipment hold', q_hold_clear: 'Clear equipment hold',
};
const PERM: Record<string, Permission> = { q_assign: 'quality.assign', q_accept: 'quality.accept', q_release: 'quality.release', q_hold_raise: 'quality.hold', q_hold_clear: 'quality.hold' };
type Check = ActionPreviewRecord['checks'][number];
type EvalInput = { actionType: ActionType; target: ActionPreviewRecord['target']; params?: Record<string, unknown> };
type AuditFn = (a: Omit<AuditEntry, 'id' | 'at' | 'actorUserId' | 'actorRole' | 'via'>) => void;
const str = (v: unknown) => String(v ?? '').trim();
const name = (db: DB, id?: ID) => db.users.find((u) => u.id === id)?.name ?? id ?? '—';

export function qualityTargetVersion(db: DB, t: ActionPreviewRecord['target']): string {
  if (t.kind === 'hold') { const h = db.holds.find((x) => x.id === t.id); return `h:${h?.state}|a${db.assets.find((a) => a.id === h?.assetId)?.version}`; }
  if (t.kind === 'asset') {
    const a = db.assets.find((x) => x.id === t.id);
    const jobs = db.workOrders.filter((w) => w.assetId === t.id).map((w) => `${w.id}v${w.version}`).join(',');
    return `a${a?.version}|${a?.availability}|h${db.holds.filter((h) => h.assetId === t.id && h.state === 'Active').map((h) => h.id).join(',')}|${jobs}|f${db.faults.filter((f) => f.assetId === t.id).length}`;
  }
  const w = db.workOrders.find((x) => x.id === t.id);
  return `wo${w?.version ?? 'missing'}|${w?.status}|s${latestSubmission(db, t.id)?.version}|f${db.qFindings.filter((f) => f.workOrderId === t.id && f.status === 'Open').length}`;
}

export function evaluateQuality(db: DB, user: User, input: EvalInput) {
  const p = input.params ?? {};
  const checks: Check[] = [];
  const warnings: string[] = [];
  const changes: string[] = [];
  const perm = PERM[input.actionType];
  let siteId: ID | undefined;
  let notFound: string | undefined;
  const tg = input.target;
  switch (input.actionType) {
    case 'q_assign':
    case 'q_accept': {
      const w = db.workOrders.find((x) => x.id === tg.id);
      if (!w) { notFound = `${tg.id} does not exist.`; break; }
      siteId = w.siteId;
      const s = reviewState(db, w);
      checks.push({ label: 'Job awaiting review', ok: w.status === 'Awaiting Review', detail: w.status });
      if (input.actionType === 'q_assign') {
        const cand = s.rv ? eligibleReviewers(db, s.rv).find((c) => c.user.id === str(p.reviewerId)) : undefined;
        checks.push({ label: 'Reviewer is eligible (scope, authority, independence)', ok: !!cand?.eligible, detail: cand ? `${cand.user.name}: ${cand.reason}` : str(p.reviewerId) ? `${str(p.reviewerId)} has no inspector authority on record` : 'Choose a reviewer' });
        changes.push(`${s.rv?.id}: assigned to ${name(db, str(p.reviewerId))}${s.rv?.assignedTo ? ` (was ${name(db, s.rv.assignedTo)})` : ''}. In-app notification only.`);
        break;
      }
      const a = db.assets.find((x) => x.id === w.assetId);
      checks.push({ label: 'Deciding on the current submission version', ok: !!s.sub && Number(p.version) === s.sub.version, detail: s.sub ? `Opened v${p.version ?? '?'}; current v${s.sub.version}` : 'No submission' });
      checks.push({ label: 'Current submission pending', ok: s.sub?.outcome === 'Pending', detail: s.sub ? `v${s.sub.version} ${s.sub.outcome}` : 'No submission' });
      const auth = authorityOf(db, user.id, 'Inspector', a);
      checks.push({ label: 'Your inspector authority covers this asset', ok: !!auth.valid, detail: auth.valid ? `${auth.valid.id} to ${auth.valid.expiresAt.slice(0, 10)}` : auth.why });
      checks.push({ label: 'Independent of the submitted work', ok: independent(db, user.id, w), detail: 'Submitter and assigned technician cannot accept their own work' });
      const gaps = submissionGaps(db, w).filter((g) => !g.startsWith('An open hold'));
      checks.push({ label: 'Record complete (tasks, evidence, labor, parts)', ok: gaps.length === 0, detail: gaps.join('; ') || 'Complete' });
      const ig = s.ins ? inspectionGaps(db, s.ins) : [templateFor(db, a) ? 'No inspection record for this submission' : `No approved template for ${a?.typeId}`];
      checks.push({ label: 'Inspection checklist complete', ok: ig.length === 0, detail: ig.join('; ') || `${s.ins!.templateId} rev ${s.ins!.templateRevision}` });
      const tpl = s.ins ? templateOf(db, s.ins) : undefined;
      checks.push({ label: 'Template revision still approved', ok: tpl?.status === 'Approved', detail: tpl ? `${tpl.id} rev ${tpl.revision}: ${tpl.status}` : 'Template not found' });
      const dev = inspectionDeviations(s.ins);
      checks.push({ label: 'No item recorded as not as required or not observed', ok: dev.length === 0, detail: dev.map((r) => `${r.itemId} ${r.outcome}`).join('; ') || 'None; request a correction for any deviation' });
      checks.push({ label: 'No open findings', ok: s.open.length === 0, detail: s.open.map((f) => `${f.id} (v${f.submissionVersion}) ${f.description}`).join('; ') || 'None' });
      checks.push({ label: 'Decision note recorded', ok: str(p.note).length >= 5, detail: str(p.note) || 'Note required (5+ characters)' });
      changes.push(`${w.id} submission v${s.sub?.version}: Pending → Accepted; ${s.rv?.id} Approved. Decision recorded with your authority snapshot.`);
      changes.push(`${w.assetId} stays ${a?.availability}. Acceptance is not a release: the release gate is a separate, independent decision.`);
      break;
    }
    case 'q_release': {
      const a = db.assets.find((x) => x.id === tg.id);
      if (!a) { notFound = `${tg.id} does not exist.`; break; }
      siteId = a.siteId;
      const ra = releaseAssessment(db, a.id, user);
      for (const g of ra.gates) checks.push({ label: g.label, ok: g.state === 'Satisfied' || g.state === 'Not applicable', detail: `${g.state}: ${g.detail}${g.owner && g.state === 'Blocked' ? ` (owner: ${g.owner})` : ''}` });
      checks.push({ label: 'Intent attested on the reviewed versions', ok: p.attest === true, detail: p.attest === true ? 'Attested' : 'Tick the attestation' });
      checks.push({ label: 'Release reason recorded', ok: str(p.reason).length >= 10, detail: str(p.reason) || 'Reason required (10+ characters)' });
      warnings.push('SIMULATED RELEASE FOR DEMONSTRATION ONLY. This is not authorization to use real equipment.');
      changes.push(`${a.id}: ${a.availability} → Available through the shared asset service; open downtime intervals end now.`);
      changes.push(`Immutable release record for ${ra.jobs.map((w) => `${w.id} v${latestSubmission(db, w.id)?.version}`).join(', ') || 'no job'}; holds checked: ${ra.holds?.length ? ra.holds.map((h) => h.id).join(', ') : 'none active'}.`);
      changes.push('M01 readiness, M02 history and M06 availability update from the same record. Jobs remain Awaiting Review until administrative closure (M05).');
      break;
    }
    case 'q_hold_raise': {
      const a = db.assets.find((x) => x.id === tg.id);
      if (!a) { notFound = `${tg.id} does not exist.`; break; }
      siteId = a.siteId;
      checks.push({ label: 'Hold reason recorded', ok: str(p.reason).length >= 10, detail: str(p.reason) || 'Reason required (10+ characters)' });
      checks.push({ label: 'Clearing owner chosen', ok: ['supervisor', 'quality', 'maint_manager'].includes(str(p.ownerRole)), detail: str(p.ownerRole) || 'supervisor, quality or maint_manager' });
      changes.push(`New active hold on ${a.id}; any open release preview becomes stale.`);
      if (a.availability === 'Available' || a.availability === 'In Use') changes.push(`${a.id}: ${a.availability} → Awaiting Authorized Release (prior release records kept).`);
      break;
    }
    case 'q_hold_clear': {
      const h = db.holds.find((x) => x.id === tg.id);
      if (!h) { notFound = `${tg.id} does not exist.`; break; }
      siteId = h.siteId;
      checks.push({ label: 'Hold is active', ok: h.state === 'Active', detail: h.state });
      checks.push({ label: 'You are the hold owner role', ok: user.role === h.ownerRole || user.role === 'maint_manager', detail: `Owner: ${h.ownerRole}` });
      checks.push({ label: 'Clearance reason recorded', ok: str(p.reason).length >= 10, detail: str(p.reason) || 'Reason required (10+ characters)' });
      changes.push(`${h.id} → Cleared. ${h.assetId} availability is NOT changed here; release still needs the release gate.`);
      break;
    }
  }
  if (siteId) checks.unshift({ label: 'Inside your site scope', ok: inScope(user, db, siteId), detail: siteId });
  checks.unshift({ label: 'Your role permits this action', ok: can(user.role, perm), detail: user.role });
  return { checks, warnings, changes, perm, siteId, notFound, ok: !notFound && checks.every((c) => c.ok) };
}

function setAvail(d: DB, a: Asset, to: Asset['availability'], audit: AuditFn, why: string) {
  if (a.availability === to) return;
  const from = a.availability; a.availability = to; a.availabilitySince = nowISO(); a.version++;
  audit({ action: 'Availability changed', entity: 'asset', entityId: a.id, detail: why, before: from, after: to, outcome: 'success' });
  void d;
}
const notify = (d: DB, toRole: User['role'], siteId: ID, title: string, body: string, link: { kind: 'workOrder' | 'asset'; id: ID }, key: string, ruleId: string) => {
  if (d.notifications.some((n) => n.dedupeKey === key)) return;
  d.notifications.push({ id: nextId(d, 'N'), at: nowISO(), toRole, toSiteId: siteId, title, body, severity: 'info', link, ruleId, read: false, dedupeKey: key });
};

export function executeQuality(user: User, pv: ActionPreviewRecord, via: AuditEntry['via']): Receipt {
  const p = pv.params;
  const ids: ID[] = [];
  return store.transact(user, via, (d, audit0): Receipt => {
    const audit: AuditFn = (a) => { audit0({ outcome: 'success', ...a }); ids.push(`AUD-${String(d.counters.AUD ?? 0).padStart(6, '0')}`); };
    const run = (ruleId: string, key: string, detail: string) => d.automationRuns.push({ id: nextId(d, 'RUN'), ruleId, at: nowISO(), idempotencyKey: key, outcome: 'Executed', detail });
    let resultRef = '';
    let message = '';
    switch (pv.actionType) {
      case 'q_assign': {
        const w = d.workOrders.find((x) => x.id === pv.target.id)!;
        const rv = reviewState(d, w).rv!;
        const r = d.reviews.find((x) => x.id === rv.id)!;
        r.assignedTo = str(p.reviewerId); w.version++;
        const id = nextId(d, 'QD');
        d.qDecisions.push({ id, reviewId: r.id, workOrderId: w.id, submissionVersion: latestSubmission(d, w.id)!.version, outcome: 'Assigned', by: user.id, note: `Assigned to ${name(d, r.assignedTo)}`, at: nowISO() });
        notify(d, 'quality', w.siteId, `Review assigned: ${w.id}`, `${r.id} assigned to ${name(d, r.assignedTo)}`, { kind: 'workOrder', id: w.id }, `q-assign:${r.id}:${r.assignedTo}`, 'AR-52');
        audit({ action: 'Reviewer assigned', entity: 'review', entityId: r.id, detail: `${w.id}: ${name(d, r.assignedTo)} (eligible: inspector authority, scope, independence)`, before: name(d, rv.assignedTo), after: name(d, r.assignedTo) });
        resultRef = id; message = `${r.id} assigned to ${name(d, r.assignedTo)}.`;
        break;
      }
      case 'q_accept': {
        const w = d.workOrders.find((x) => x.id === pv.target.id)!;
        const sub = d.woSubmissions.find((s) => s.id === latestSubmission(d, w.id)!.id)!;
        const rv = d.reviews.find((x) => x.id === reviewState(d, w).rv!.id)!;
        const a = d.assets.find((x) => x.id === w.assetId);
        const auth = authorityOf(d, user.id, 'Inspector', a).valid!;
        const id = nextId(d, 'QD');
        sub.outcome = 'Accepted'; sub.decidedBy = user.id; sub.decidedAt = nowISO(); sub.verificationRef = id;
        rv.status = 'Approved'; rv.missingItems = []; rv.decidedBy = user.id; rv.decidedAt = nowISO(); rv.decisionNote = str(p.note); rv.revision = sub.version;
        w.version++;
        d.qDecisions.push({ id, reviewId: rv.id, workOrderId: w.id, submissionVersion: sub.version, outcome: 'Accepted', by: user.id, authorityId: auth.id, note: str(p.note), at: nowISO() });
        notify(d, 'supervisor', w.siteId, `Accepted, awaiting release: ${w.assetId}`, `${w.id} v${sub.version} accepted. Release is a separate decision.`, { kind: 'asset', id: w.assetId }, `q-accept:${w.id}:v${sub.version}`, 'AR-50');
        run('AR-50', `q-accept:${w.id}:v${sub.version}`, `${w.id} v${sub.version} accepted; release assessment recalculated; no release.`);
        audit({ action: 'Technical review accepted', entity: 'review', entityId: rv.id, detail: `${w.id} v${sub.version} by ${user.name} under ${auth.id}: ${str(p.note)}. ${w.assetId} unchanged (${a?.availability}).`, before: 'Pending', after: 'Accepted' });
        resultRef = id; message = `${w.id} v${sub.version} accepted (${id}). ${w.assetId} is still ${a?.availability}; release is a separate decision.`;
        break;
      }
      case 'q_release': {
        const a = d.assets.find((x) => x.id === pv.target.id)!;
        const ra = releaseAssessment(d, a.id, user);
        if (!ra.eligible) throw new ActionError('validation', 'Release gate changed during commit; nothing was released.');
        const auth = authorityOf(d, user.id, 'Release', a).valid!;
        const before = a.availability;
        const id = nextId(d, 'REL');
        setAvail(d, a, 'Available', audit, `Authorized release ${id} (simulated)`);
        for (const dt of d.downtime.filter((x) => x.assetId === a.id && !x.end)) dt.end = nowISO();
        for (const w of ra.jobs) w.version++;
        d.releases.push({ id, assetId: a.id, siteId: a.siteId, workOrderIds: ra.jobs.map((w) => w.id), reviewIds: ra.jobs.map((w) => reviewState(d, w).rv!.id), submissionVersions: ra.jobs.map((w) => latestSubmission(d, w.id)!.version), disposition: 'Return to service', decidedBy: user.id, authorityId: auth.id, reason: str(p.reason), at: nowISO(), before, after: 'Available', holdsChecked: d.holds.filter((h) => h.assetId === a.id).map((h) => h.id), simulated: true });
        run('AR-51', `release:${id}`, `${a.id} released (simulated); projections updated once.`);
        notify(d, 'supervisor', a.siteId, `Released (simulated): ${a.id}`, `${id}. Close linked jobs in M05.`, { kind: 'asset', id: a.id }, `release:${id}`, 'AR-51');
        audit({ action: 'Authorized release recorded (simulated)', entity: 'release', entityId: id, detail: `${a.id} by ${user.name} under ${auth.id}; jobs ${ra.jobs.map((w) => w.id).join(', ')}; reason: ${str(p.reason)}. Demo only, not real-equipment authorization.`, before, after: 'Available' });
        resultRef = id; message = `${id}: ${a.id} ${before} → Available (simulated release). Linked jobs can now be closed in M05.`;
        break;
      }
      case 'q_hold_raise': {
        const a = d.assets.find((x) => x.id === pv.target.id)!;
        const id = nextId(d, 'EH');
        d.holds.push({ id, assetId: a.id, siteId: a.siteId, source: 'Manual', sourceRef: str(p.sourceRef) || undefined, reason: str(p.reason), state: 'Active', ownerRole: str(p.ownerRole) as User['role'], openedBy: user.id, openedAt: nowISO() });
        a.version++;
        if (a.availability === 'Available' || a.availability === 'In Use') setAvail(d, a, 'Awaiting Authorized Release', audit, `Hold ${id} raised: ${str(p.reason)}`);
        run('AR-53', `hold:${id}`, `${a.id}: new restriction; pending release previews invalidated.`);
        audit({ action: 'Equipment hold raised', entity: 'hold', entityId: id, detail: `${a.id}: ${str(p.reason)} (owner ${str(p.ownerRole)})`, after: 'Active' });
        resultRef = id; message = `${id} raised on ${a.id}.`;
        break;
      }
      case 'q_hold_clear': {
        const h = d.holds.find((x) => x.id === pv.target.id)!;
        h.state = 'Cleared'; h.clearedBy = user.id; h.clearedAt = nowISO(); h.clearNote = str(p.reason);
        const a = d.assets.find((x) => x.id === h.assetId); if (a) a.version++;
        audit({ action: 'Equipment hold cleared', entity: 'hold', entityId: h.id, detail: `${h.assetId}: ${str(p.reason)}. Availability unchanged; release gate still applies.`, before: 'Active', after: 'Cleared' });
        resultRef = h.id; message = `${h.id} cleared. ${h.assetId} still needs an authorized release.`;
        break;
      }
    }
    const x = d.previews.find((y) => y.id === pv.id)!;
    x.status = 'Executed'; x.resultRef = resultRef;
    d.idempotency[`preview:${pv.id}`] = { at: nowISO(), resultRef };
    return { previewId: pv.id, actionType: pv.actionType, resultRef, message, auditIds: ids, replayed: false };
  });
}

// ---------- direct (non-preview) inspection and finding services ----------
function guard(user: User, perm: Permission, siteId: ID, db: DB) {
  if (!can(user.role, perm)) throw new ActionError('unauthorized', `Your role cannot ${perm.replace('quality.', '')}.`);
  if (!inScope(user, db, siteId)) throw new ActionError('unauthorized', `${siteId} is outside your site scope.`);
}

/** Start (or return) the inspection for a job from the current approved template. Idempotent. */
export function startInspection(user: User, woId: ID, via: AuditEntry['via'] = 'UI') {
  const db = store.get();
  const w = db.workOrders.find((x) => x.id === woId);
  if (!w) throw new ActionError('not_found', `${woId} does not exist.`);
  guard(user, 'quality.inspect', w.siteId, db);
  const existing = inspectionFor(db, woId);
  if (existing) return existing;
  const a = db.assets.find((x) => x.id === w.assetId);
  const tpl = templateFor(db, a);
  if (!tpl) throw new ActionError('validation', `No approved inspection template applies to ${a?.typeId}. Owner: Quality. Request an approved template; work cannot be submitted for review without one.`);
  return store.transact(user, via, (d, audit) => {
    const ins = { id: nextId(d, 'INS'), assetId: w.assetId, siteId: w.siteId, workOrderId: w.id, kind: (w.type === 'Preventive' ? 'Post-PM' : w.faultId ? 'Post-breakdown' : 'Corrective rework') as 'Post-PM', templateId: tpl.id, templateRevision: tpl.revision, assignedTo: user.id, state: 'Draft' as const, forSubmission: (latestSubmission(d, w.id)?.version ?? 0) + 1, results: [], version: 1 };
    d.inspections.push(ins);
    audit({ action: 'Inspection created', entity: 'inspection', entityId: ins.id, detail: `${w.id} ${w.assetId}: ${tpl.id} rev ${tpl.revision} (approved for demo)`, outcome: 'success' });
    return ins;
  });
}

/** Record one observed item. Never pre-fills a result; evidence must belong to the same job. */
export function recordInspectionResult(user: User, woId: ID, itemId: ID, outcome: InspectionResult['outcome'], note = '', evidenceId?: ID, via: AuditEntry['via'] = 'UI') {
  const db0 = store.get();
  const w = db0.workOrders.find((x) => x.id === woId);
  if (!w) throw new ActionError('not_found', `${woId} does not exist.`);
  guard(user, 'quality.inspect', w.siteId, db0);
  if (user.role === 'technician' && user.technicianId !== w.assignedTechnicianId) throw new ActionError('unauthorized', 'Only the assigned technician can record this inspection.');
  if (!['In Progress'].includes(w.status)) throw new ActionError('validation', `${w.id} is ${w.status}; observations are recorded while work is In Progress (restart corrections first).`);
  const ins0 = startInspection(user, woId, via);
  const tpl = templateOf(store.get(), ins0);
  const it = tpl?.items.find((x) => x.id === itemId);
  if (!it) throw new ActionError('validation', `${itemId} is not on ${ins0.templateId} rev ${ins0.templateRevision}.`);
  if (outcome === 'Not applicable' && !it.naAllowed) throw new ActionError('validation', `${itemId}: not applicable is not permitted by the template.`);
  if (outcome === 'Not applicable' && note.trim().length < 5) throw new ActionError('validation', `${itemId}: a reason (5+ characters) is required for not applicable.`);
  if (evidenceId && !db0.woEvidence.some((e) => e.id === evidenceId && e.workOrderId === woId)) throw new ActionError('validation', `${evidenceId} does not belong to ${woId}; evidence from another asset or job cannot be linked.`);
  return store.transact(user, via, (d, audit) => {
    const ins = d.inspections.find((x) => x.id === ins0.id)!;
    const r: InspectionResult = { itemId, outcome, note: note.trim() || undefined, evidenceId, by: user.id, at: nowISO() };
    const before = ins.results.find((x) => x.itemId === itemId);
    ins.results = [...ins.results.filter((x) => x.itemId !== itemId), r];
    ins.state = 'In Progress'; ins.version++;
    audit({ action: 'Inspection item recorded', entity: 'inspection', entityId: ins.id, detail: `${itemId}: ${outcome}${evidenceId ? ` · ${evidenceId}` : ''}${note ? ` · ${note.trim()}` : ''} (${ins.templateId} rev ${ins.templateRevision})`, before: before?.outcome, after: outcome, outcome: 'success' });
    return r;
  });
}

/** Reviewer resolves or dismisses a finding. Resolving needs a newer submission than the one it was raised on. */
export function decideFinding(user: User, findingId: ID, status: 'Resolved' | 'Dismissed', note: string, via: AuditEntry['via'] = 'UI') {
  const db = store.get();
  const f = db.qFindings.find((x) => x.id === findingId);
  if (!f) throw new ActionError('not_found', `${findingId} does not exist.`);
  const w = db.workOrders.find((x) => x.id === f.workOrderId)!;
  guard(user, 'quality.accept', w.siteId, db);
  if (!authorityOf(db, user.id, 'Inspector', db.assets.find((a) => a.id === w.assetId)).valid) throw new ActionError('unauthorized', 'A valid inspector authority is required to decide findings.');
  if (f.status !== 'Open') throw new ActionError('duplicate_action', `${f.id} is already ${f.status}.`);
  if (note.trim().length < 5) throw new ActionError('validation', 'A resolution note (5+ characters) is required.');
  const cur = latestSubmission(db, w.id);
  if (status === 'Resolved' && !(cur && cur.version > f.submissionVersion && cur.outcome === 'Pending')) throw new ActionError('validation', `${f.id} was raised on v${f.submissionVersion}; it can be resolved only against a newer pending submission.`);
  return store.transact(user, via, (d, audit) => {
    const x = d.qFindings.find((y) => y.id === findingId)!;
    x.status = status; x.resolution = note.trim(); x.resolvedBy = user.id;
    const ww = d.workOrders.find((y) => y.id === x.workOrderId)!; ww.version++;
    audit({ action: `Finding ${status.toLowerCase()}`, entity: 'review', entityId: x.reviewId, detail: `${x.id} on ${x.workOrderId} v${x.submissionVersion}: ${note.trim()}${cur ? ` (checked against v${cur.version})` : ''}`, before: 'Open', after: status, outcome: 'success' });
    return x;
  });
}

/** Human disposition of an AI flag (kept as feedback; the flag itself never changes state). */
export function recordAiDisposition(user: User, woId: ID, flagId: string, disposition: 'Accepted as finding' | 'Dismissed', reason: string) {
  if (disposition === 'Dismissed' && reason.trim().length < 5) throw new ActionError('validation', 'Say why the AI flag is dismissed (5+ characters).');
  return store.transact(user, 'UI', (_d, audit) => audit({ action: 'AI flag disposition', entity: 'workOrder', entityId: woId, detail: `${flagId}: ${disposition}${reason ? ` · ${reason.trim()}` : ''} (simulated quality agent)`, outcome: 'success' }));
}
