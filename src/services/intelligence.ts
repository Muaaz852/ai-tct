/**
 * M15 governed actions: signal review (acknowledge, assign, dismiss with reason, classify),
 * investigation cases and outcomes, and rule governance (draft a new version with historical impact,
 * independent approval, disable, revoke). All are human-only. None changes asset status, PM due
 * dates, jobs, holds or release; follow-up work goes through the M05 wo_create_draft preview.
 */
import { nowISO } from '../domain/clock';
import { evaluateRule, LIVE, signalVisible } from '../domain/intelligence';
import { can, inScope, type Permission } from '../domain/rbac';
import { isOpen } from '../domain/workflow';
import type { ActionPreviewRecord, ActionType, AuditEntry, DB, IntelRule, IntelSignal, InvestigationCase, User } from '../domain/types';
import { nextId, store } from '../data/store';
import { ActionError } from './errors';
import type { Receipt } from './operations';

export const INTEL_ACTIONS: ActionType[] = ['intel_review', 'intel_case', 'intel_outcome', 'intel_rule'];
export const isIntelAction = (a: string) => (INTEL_ACTIONS as string[]).includes(a);
export const INTEL_HUMAN_ONLY: ActionType[] = [...INTEL_ACTIONS];
export const INTEL_ACTION_LABEL: Record<string, string> = { intel_review: 'Review intelligence signal', intel_case: 'Open investigation case', intel_outcome: 'Record investigation outcome', intel_rule: 'Change intelligence rule' };
const PERM: Record<string, Permission> = { intel_review: 'intel.review', intel_case: 'intel.review', intel_outcome: 'intel.review', intel_rule: 'intel.govern' };
const DISPOSITIONS: NonNullable<IntelSignal['disposition']>[] = ['Real finding', 'Data issue', 'Duplicate', 'False / irrelevant', 'Uncertain'];
const OUTCOMES: NonNullable<InvestigationCase['outcome']>[] = ['Confirmed finding', 'No fault found', 'Data issue', 'Unknown'];
type Check = ActionPreviewRecord['checks'][number];
type EvalInput = { actionType: ActionType; target: ActionPreviewRecord['target']; params?: Record<string, unknown> };
const str = (v: unknown) => String(v ?? '').trim();
const ruleByKey = (db: DB, key: string) => { const [id, v] = key.split('@'); return db.intelRules.find((r) => r.id === id && r.version === Number(v)); };

export function intelTargetVersion(db: DB, t: ActionPreviewRecord['target']) {
  if (t.kind === 'intelSignal') return `sig:${db.intelSignals.find((s) => s.id === t.id)?.version ?? 'missing'}`;
  if (t.kind === 'intelCase') return `case:${db.intelCases.find((c) => c.id === t.id)?.version ?? 'missing'}`;
  if (t.kind === 'intelRule') { const r = ruleByKey(db, t.id); return `rule:${r?.state ?? 'missing'}:${db.intelRules.filter((x) => x.id === t.id.split('@')[0]).length}`; }
  return 'n/a';
}

/** Matches the proposed parameters would produce on current records, vs the active version (historical impact preview). */
export function ruleImpact(db: DB, base: IntelRule, params: IntelRule['params']) {
  const assets = db.assets.filter((a) => a.lifecycle === 'Active');
  const now = assets.filter((a) => evaluateRule(db, base, a).result === 'matched').map((a) => a.id);
  const next = assets.filter((a) => evaluateRule(db, { ...base, params }, a).result === 'matched').map((a) => a.id);
  return { now, next, added: next.filter((x) => !now.includes(x)), removed: now.filter((x) => !next.includes(x)) };
}

export function evaluateIntel(db: DB, user: User, input: EvalInput) {
  const p = input.params ?? {};
  const checks: Check[] = [], warnings: string[] = [], changes: string[] = [];
  let notFound: string | undefined, siteId: string | undefined;
  if (input.actionType === 'intel_review' || input.actionType === 'intel_case') {
    const s = db.intelSignals.find((x) => x.id === input.target.id);
    if (!s || !signalVisible(db, user, s)) notFound = `Signal ${input.target.id} not found in your scope.`;
    else {
      siteId = s.siteId;
      checks.push({ label: 'Signal is live (open, acknowledged or investigating)', ok: LIVE(s), detail: s.status });
      if (input.actionType === 'intel_review') {
        const d = str(p.decision);
        checks.push({ label: 'Decision is supported', ok: ['Acknowledge', 'Assign', 'Dismiss', 'Classify'].includes(d), detail: d || 'Choose a decision' });
        if (d === 'Assign') { const o = db.users.find((x) => x.id === str(p.ownerUserId)); checks.push({ label: 'Owner may review signals at this site', ok: !!o && (can(o.role, 'intel.review') || o.role === 'technician') && inScope(o, db, s.siteId), detail: o ? `${o.name} (${o.role})` : 'Choose an owner' }); changes.push(`Owner → ${o?.name ?? '—'}; status Acknowledged`); }
        if (d === 'Dismiss' || d === 'Classify') {
          checks.push({ label: 'Disposition recorded', ok: DISPOSITIONS.includes(p.disposition as never), detail: str(p.disposition) || 'Required' });
          checks.push({ label: 'Reason recorded (5+ characters)', ok: str(p.reason).length >= 5, detail: str(p.reason) || 'Required' });
        }
        if (d === 'Acknowledge') changes.push('Status → Acknowledged. Acknowledging does not clear the signal.');
        if (d === 'Dismiss') changes.push(`Status → Dismissed (${str(p.disposition)}); evidence and history retained`);
        if (d === 'Classify') changes.push(`Disposition → ${str(p.disposition)}; status unchanged`);
        if (db.holds.some((h) => h.assetId === s.assetId && h.state === 'Active')) warnings.push('An active equipment hold exists on this asset. This review does not change it.');
      } else {
        const o = db.users.find((x) => x.id === str(p.ownerUserId));
        checks.push({ label: 'No open case already covers this signal', ok: !s.caseId || db.intelCases.find((c) => c.id === s.caseId)?.status !== 'Open', detail: s.caseId ?? 'none' });
        checks.push({ label: 'Case owner may review at this site', ok: !!o && (can(o.role, 'intel.review') || o.role === 'technician') && inScope(o, db, s.siteId), detail: o ? `${o.name}` : 'Choose an owner' });
        checks.push({ label: 'Investigation notes recorded (10+ characters)', ok: str(p.notes).length >= 10 });
        const open = db.workOrders.filter((w) => w.assetId === s.assetId && isOpen(w.status));
        if (open.length) warnings.push(`${open.map((w) => `${w.id} (${w.status})`).join(', ')} already open on ${s.assetId}; it is linked to the case instead of a new job.`);
        changes.push(`Create investigation case for ${s.assetId} owned by ${o?.name ?? '—'}`, `Signal ${s.id} → Investigating`, ...(open.length ? [`Link ${open.map((w) => w.id).join(', ')}`] : []), 'No job is created here; a follow-up draft needs its own M05 preview.');
      }
    }
  } else if (input.actionType === 'intel_outcome') {
    const c = db.intelCases.find((x) => x.id === input.target.id);
    if (!c || !inScope(user, db, c.siteId)) notFound = `Case ${input.target.id} not found in your scope.`;
    else {
      siteId = c.siteId;
      checks.push({ label: 'Case is open', ok: c.status === 'Open', detail: c.status });
      checks.push({ label: 'Outcome is supported', ok: OUTCOMES.includes(p.outcome as never), detail: str(p.outcome) || 'Required' });
      checks.push({ label: 'Evidence recorded (10+ characters)', ok: str(p.evidence).length >= 10, detail: 'Inspection, job or review reference' });
      changes.push(`Close ${c.id} with outcome ${str(p.outcome)}`, 'Linked signals keep their evidence; disposition recorded for evaluation', 'No rule or model is retrained or changed automatically');
    }
  } else if (input.actionType === 'intel_rule') {
    const op = str(p.op);
    const r = ruleByKey(db, input.target.id);
    if (!r) notFound = `Rule ${input.target.id} not found.`;
    else {
      checks.push({ label: 'Operation is supported', ok: ['draft', 'approve', 'disable', 'enable', 'revoke'].includes(op), detail: op });
      if (op === 'draft') {
        const params = { lookbackDays: Number(p.lookbackDays ?? r.params.lookbackDays), threshold: Number(p.threshold ?? r.params.threshold) };
        checks.push({ label: 'Drafting from the current active version', ok: r.state === 'Active', detail: r.state });
        checks.push({ label: 'No other draft is pending for this rule', ok: !db.intelRules.some((x) => x.id === r.id && x.state === 'Draft') });
        checks.push({ label: 'Parameters are positive numbers', ok: params.lookbackDays > 0 && params.lookbackDays <= 365 && params.threshold > 0, detail: `${params.lookbackDays} days, threshold ${params.threshold}` });
        checks.push({ label: 'Reason recorded', ok: str(p.reason).length >= 5 });
        const imp = ruleImpact(db, r, params);
        changes.push(`Create ${r.id} v${Math.max(...db.intelRules.filter((x) => x.id === r.id).map((x) => x.version)) + 1} (Draft): lookback ${params.lookbackDays} days, threshold ${params.threshold}`, `Impact on current records: ${imp.now.length} → ${imp.next.length} matching asset(s)${imp.added.length ? `; adds ${imp.added.join(', ')}` : ''}${imp.removed.length ? `; removes ${imp.removed.join(', ')}` : ''}`, 'Not active until a different person approves it');
      } else if (op === 'approve') {
        checks.push({ label: 'Version is a draft', ok: r.state === 'Draft', detail: r.state });
        checks.push({ label: 'Approver did not draft it', ok: r.draftedBy !== user.id, detail: `Drafted by ${r.draftedBy}` });
        changes.push(`${r.id} v${r.version} → Active`, 'Current active version → Superseded; its signals stay as history', 'Approved PM intervals and technical limits are not changed');
      } else if (op === 'disable' || op === 'enable') {
        checks.push({ label: op === 'disable' ? 'Version is active' : 'Version is disabled', ok: r.state === (op === 'disable' ? 'Active' : 'Disabled'), detail: r.state });
        checks.push({ label: 'Reason recorded', ok: str(p.reason).length >= 5 });
        if (op === 'enable') checks.push({ label: 'No other version of this rule is active', ok: !db.intelRules.some((x) => x.id === r.id && x.version !== r.version && x.state === 'Active') });
        changes.push(op === 'disable' ? `${r.id} v${r.version} → Disabled: no new evaluations; existing signals kept` : `${r.id} v${r.version} → Active`);
      } else if (op === 'revoke') {
        checks.push({ label: 'Version is active, disabled or draft', ok: ['Active', 'Disabled', 'Draft'].includes(r.state), detail: r.state });
        checks.push({ label: 'Reason recorded', ok: str(p.reason).length >= 5 });
        changes.push(`${r.id} v${r.version} → Revoked`, 'Its signals become historical; pending previews on them go stale');
      }
    }
  }
  if (notFound) checks.push({ label: 'Record exists in your scope', ok: false, detail: notFound });
  checks.unshift({ label: 'Your role permits this action', ok: can(user.role, PERM[input.actionType]), detail: user.role });
  return { checks, warnings, changes, perm: PERM[input.actionType], siteId, notFound, ok: !notFound && checks.every((c) => c.ok) };
}

export function executeIntel(user: User, pv: ActionPreviewRecord, via: AuditEntry['via']): Receipt {
  return store.transact(user, via, (d, audit): Receipt => {
    const ev = evaluateIntel(d, user, pv);
    const bad = ev.checks.find((c) => !c.ok);
    if (bad) throw new ActionError('validation', `${bad.label}: ${bad.detail ?? 'check failed'}. Nothing was changed.`);
    const p = pv.params;
    const at = nowISO();
    let message = '', resultRef = pv.target.id;
    if (pv.actionType === 'intel_review') {
      const s = d.intelSignals.find((x) => x.id === pv.target.id)!;
      const before = s.status;
      const dec = str(p.decision);
      if (dec === 'Acknowledge') s.status = 'Acknowledged';
      if (dec === 'Assign') { s.status = s.status === 'Open' ? 'Acknowledged' : s.status; s.ownerUserId = str(p.ownerUserId); }
      if (dec === 'Dismiss') { s.status = 'Dismissed'; s.disposition = p.disposition as IntelSignal['disposition']; }
      if (dec === 'Classify') s.disposition = p.disposition as IntelSignal['disposition'];
      s.version++; s.history.push({ at, by: user.id, action: dec, note: str(p.reason) || undefined });
      audit({ action: `Intelligence signal ${dec.toLowerCase()}`, entity: 'intelSignal', entityId: s.id, detail: `${s.assetId} ${s.ruleId} v${s.ruleVersion}${p.disposition ? `; ${p.disposition}` : ''}${p.reason ? `; ${str(p.reason)}` : ''}`, before, after: s.status, outcome: 'success' });
      message = `${s.id}: ${dec.toLowerCase()} recorded.`;
    } else if (pv.actionType === 'intel_case') {
      const s = d.intelSignals.find((x) => x.id === pv.target.id)!;
      const open = d.workOrders.filter((w) => w.assetId === s.assetId && isOpen(w.status)).map((w) => w.id);
      const c: InvestigationCase = { id: nextId(d, 'IC', 3), signalIds: [s.id], assetId: s.assetId, siteId: s.siteId, ownerUserId: str(p.ownerUserId), openedBy: user.id, openedAt: at, notes: str(p.notes), linkedJobIds: open, status: 'Open', version: 1 };
      d.intelCases.push(c);
      s.status = 'Investigating'; s.caseId = c.id; s.ownerUserId = c.ownerUserId; s.version++; s.history.push({ at, by: user.id, action: `Investigation ${c.id} opened` });
      audit({ action: 'Investigation case opened', entity: 'intelCase', entityId: c.id, detail: `${s.id} on ${s.assetId}${open.length ? `; linked ${open.join(', ')}` : ''}`, before: 'none', after: 'Open', outcome: 'success' });
      resultRef = c.id; message = `${c.id} opened for ${s.assetId}.${open.length ? ` Linked ${open.join(', ')}.` : ' Use "Draft follow-up job" if work is needed.'}`;
    } else if (pv.actionType === 'intel_outcome') {
      const c = d.intelCases.find((x) => x.id === pv.target.id)!;
      Object.assign(c, { status: 'Closed', outcome: p.outcome, outcomeEvidence: str(p.evidence), outcomeBy: user.id, outcomeAt: at, version: c.version + 1 });
      const disp: Record<string, IntelSignal['disposition']> = { 'Confirmed finding': 'Real finding', 'No fault found': 'False / irrelevant', 'Data issue': 'Data issue', Unknown: 'Uncertain' };
      for (const s of d.intelSignals.filter((x) => c.signalIds.includes(x.id))) { s.disposition = disp[str(p.outcome)]; s.status = 'Acknowledged'; s.version++; s.history.push({ at, by: user.id, action: `Outcome: ${p.outcome}`, note: str(p.evidence) }); }
      audit({ action: 'Investigation outcome recorded', entity: 'intelCase', entityId: c.id, detail: `${p.outcome}: ${str(p.evidence)}`, before: 'Open', after: 'Closed', outcome: 'success' });
      message = `${c.id} closed: ${p.outcome}. No model or rule was changed.`;
    } else {
      const r = ruleByKey(d, pv.target.id)!;
      const op = str(p.op);
      if (op === 'draft') {
        const v = Math.max(...d.intelRules.filter((x) => x.id === r.id).map((x) => x.version)) + 1;
        d.intelRules.push({ ...structuredClone(r), version: v, state: 'Draft', params: { lookbackDays: Number(p.lookbackDays ?? r.params.lookbackDays), threshold: Number(p.threshold ?? r.params.threshold) }, draftedBy: user.id, approvedBy: undefined, effectiveFrom: undefined, history: [{ at, by: user.id, note: `Drafted from v${r.version}: ${str(p.reason)}` }] });
        resultRef = `${r.id}@${v}`; message = `${r.id} v${v} drafted. It needs approval by someone else.`;
      } else if (op === 'approve') {
        for (const x of d.intelRules.filter((y) => y.id === r.id && (y.state === 'Active' || y.state === 'Disabled'))) { x.state = 'Superseded'; x.history.push({ at, by: user.id, note: `Superseded by v${r.version}` }); }
        Object.assign(r, { state: 'Active', approvedBy: user.id, effectiveFrom: at }); r.history.push({ at, by: user.id, note: 'Approved for demo use' });
        message = `${r.id} v${r.version} is active.`;
      } else {
        r.state = op === 'disable' ? 'Disabled' : op === 'enable' ? 'Active' : 'Revoked'; r.history.push({ at, by: user.id, note: `${op}: ${str(p.reason)}` });
        message = `${r.id} v${r.version} ${r.state.toLowerCase()}.`;
      }
      audit({ action: `Intelligence rule ${op}`, entity: 'intelRule', entityId: resultRef, detail: str(p.reason) || op, outcome: 'success' });
    }
    return { previewId: pv.id, actionType: pv.actionType, resultRef, message, auditIds: [], replayed: false };
  });
}
