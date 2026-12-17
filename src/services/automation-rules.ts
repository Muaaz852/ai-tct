/**
 * M16 rule governance (governed action auto_rule): draft (inactive), submit with validation,
 * independent approval (never the drafter), pause, resume, disable. Kept apart from the engine so
 * services/operations.ts can import it without an import cycle.
 */
import { nowISO } from '../domain/clock';
import { ACTION_CATALOG, EVENT_CATALOG, PROHIBITED, validateRule } from '../domain/automation';
import { can, type Permission } from '../domain/rbac';
import type { ActionPreviewRecord, ActionType, AuditEntry, AutoRuleVersion, DB, User } from '../domain/types';
import { store } from '../data/store';
import { ActionError } from './errors';
import type { Receipt } from './operations';

const nowIso = () => nowISO();
export const ruleByKey = (db: DB, key: string) => { const [id, v] = key.split('@'); return db.autoRules.find((r) => r.id === id && r.version === Number(v)); };
// ---------------- rule governance (governed action auto_rule) ----------------
export const AUTO_ACTIONS: ActionType[] = ['auto_rule'];
export const isAutoAction = (a: string) => a === 'auto_rule';
export const AUTO_HUMAN_ONLY: ActionType[] = ['auto_rule'];
export const AUTO_ACTION_LABEL: Record<string, string> = { auto_rule: 'Change automation rule' };
type Check = ActionPreviewRecord['checks'][number];
const DEFAULTS = { cooldownMinutes: 60, maxAttempts: 3, match: 'all', conditions: [], scope: 'ALL', module: 'M16', steps: [] } as const;
type Spec = Pick<AutoRuleVersion, 'name' | 'module' | 'trigger' | 'scope' | 'match' | 'conditions' | 'unknownBranch' | 'steps' | 'owner' | 'cooldownMinutes' | 'maxAttempts' | 'schedule'>;

export function autoTargetVersion(db: DB, t: ActionPreviewRecord['target']) {
  if (t.kind === 'new') return `rules:${db.autoRules.length}`;
  const r = ruleByKey(db, t.id);
  return `rule:${r?.state ?? 'missing'}:${db.autoRules.filter((x) => x.id === t.id.split('@')[0]).length}`;
}

export function evaluateAuto(db: DB, user: User, input: { actionType: ActionType; target: ActionPreviewRecord['target']; params?: Record<string, unknown> }) {
  const p = input.params ?? {};
  const op = String(p.op ?? '');
  const checks: Check[] = [], warnings: string[] = [], changes: string[] = [];
  let notFound: string | undefined, perm: Permission = 'auto.admin';
  const r = input.target.kind === 'new' ? undefined : ruleByKey(db, input.target.id);
  if (input.target.kind !== 'new' && !r) notFound = `Rule ${input.target.id} not found.`;
  checks.push({ label: 'Operation is supported', ok: ['draft', 'submit', 'approve', 'pause', 'resume', 'disable'].includes(op), detail: op });
  if (op === 'draft') {
    const spec = { ...DEFAULTS, ...(r ?? {}), ...(p.spec as Partial<Spec>) } as Spec;
    const bad = spec.steps?.filter((s) => PROHIBITED[s.type] || !ACTION_CATALOG[s.type]) ?? [];
    checks.push({ label: 'Actions are supported and not prohibited', ok: !bad.length, detail: bad.map((s) => PROHIBITED[s.type] ? `${s.type}: ${PROHIBITED[s.type]}` : `${s.type}: unsupported`).join('; ') || 'ok' });
    checks.push({ label: 'Trigger is in the event catalog', ok: !!EVENT_CATALOG[spec.trigger], detail: spec.trigger });
    if (r) checks.push({ label: 'No other draft or review is pending for this rule', ok: !db.autoRules.some((x) => x.id === r.id && ['Draft', 'In Review'].includes(x.state)) });
    const errs = EVENT_CATALOG[spec.trigger] ? validateRule(spec) : [];
    if (errs.length) warnings.push(`Saved as an inactive draft. Before review: ${errs.join(' ')}`);
    changes.push(`${r ? `New version of ${r.id}` : 'New rule'} saved as Draft (inactive)`, ...(spec.steps ?? []).map((s) => `Action: ${ACTION_CATALOG[s.type]?.label ?? s.type}${s.toRole ? ` → ${s.toRole}` : ''}`));
  } else if (r) {
    if (op === 'submit') { const errs = validateRule(r); checks.push({ label: 'Version is a draft', ok: r.state === 'Draft', detail: r.state }); checks.push({ label: 'Validation passes (owner, scope, unknown branch, actions, fields)', ok: !errs.length, detail: errs.join(' ') || 'ok' }); changes.push(`${r.id} v${r.version} → In Review`); }
    if (op === 'approve') {
      perm = 'auto.approve';
      checks.push({ label: 'Version is in review', ok: r.state === 'In Review', detail: r.state });
      checks.push({ label: 'Approver did not draft it', ok: r.draftedBy !== user.id, detail: `Drafted by ${r.draftedBy}` });
      checks.push({ label: 'Validation still passes', ok: !validateRule(r).length, detail: validateRule(r).join(' ') || 'ok' });
      changes.push(`${r.id} v${r.version} → Active from now`, 'Earlier active or paused version → Superseded; its run history stays bound to it', 'Prospective only: past events are not replayed');
    }
    if (['pause', 'resume', 'disable'].includes(op)) {
      checks.push({ label: 'State allows this', ok: op === 'pause' ? r.state === 'Active' : op === 'resume' ? r.state === 'Paused' : ['Active', 'Paused', 'Draft', 'In Review'].includes(r.state), detail: r.state });
      checks.push({ label: 'Reason recorded', ok: String(p.reason ?? '').trim().length >= 5 });
      changes.push(`${r.id} v${r.version} → ${op === 'pause' ? 'Paused (queued events are cancelled, committed actions stay)' : op === 'resume' ? 'Active' : 'Disabled'}`);
    }
  }
  if (notFound) checks.push({ label: 'Record exists', ok: false, detail: notFound });
  checks.unshift({ label: 'Your role permits this action', ok: can(user.role, perm), detail: user.role });
  return { checks, warnings, changes, perm, siteId: undefined as string | undefined, notFound, ok: !notFound && checks.every((c) => c.ok) };
}

export function executeAuto(user: User, pv: ActionPreviewRecord, via: AuditEntry['via']): Receipt {
  return store.transact(user, via, (d, audit): Receipt => {
    const ev = evaluateAuto(d, user, pv);
    const bad = ev.checks.find((c) => !c.ok);
    if (bad) throw new ActionError('validation', `${bad.label}: ${bad.detail ?? 'check failed'}. Nothing was changed.`);
    const p = pv.params; const op = String(p.op); const at = nowIso();
    let ref = pv.target.id, message = '';
    if (op === 'draft') {
      const base = pv.target.kind === 'new' ? undefined : ruleByKey(d, pv.target.id);
      const id = base?.id ?? `AU-${String(d.autoRules.filter((x) => x.version === 1).length + 1).padStart(2, '0')}`;
      const version = base ? Math.max(...d.autoRules.filter((x) => x.id === base.id).map((x) => x.version)) + 1 : 1;
      const spec = { ...(base ? structuredClone(base) : {}), ...(p.spec as Partial<Spec>) } as Spec;
      d.autoRules.push({ ...DEFAULTS, ...spec, id, version, state: 'Draft', draftedBy: user.id, approvedBy: undefined, effectiveFrom: undefined, history: [{ at, by: user.id, note: base ? `Drafted from v${base.version}` : 'Drafted' }] } as AutoRuleVersion);
      ref = `${id}@${version}`; message = `${id} v${version} saved as an inactive draft.`;
    } else {
      const r = ruleByKey(d, pv.target.id)!;
      if (op === 'submit') r.state = 'In Review';
      if (op === 'approve') { for (const x of d.autoRules.filter((y) => y.id === r.id && ['Active', 'Paused'].includes(y.state))) { x.state = 'Superseded'; x.history.push({ at, by: user.id, note: `Superseded by v${r.version}` }); } Object.assign(r, { state: 'Active', approvedBy: user.id, effectiveFrom: at }); }
      if (op === 'pause') r.state = 'Paused';
      if (op === 'resume') r.state = 'Active';
      if (op === 'disable') r.state = 'Disabled';
      r.history.push({ at, by: user.id, note: `${op}${p.reason ? `: ${p.reason}` : ''}` });
      message = `${r.id} v${r.version} is ${r.state.toLowerCase()}.`;
    }
    audit({ action: `Automation rule ${op}`, entity: 'autoRule', entityId: ref, detail: String(p.reason ?? op), outcome: 'success' });
    return { previewId: pv.id, actionType: pv.actionType, resultRef: ref, message, auditIds: [], replayed: false };
  });
}
