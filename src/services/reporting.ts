/**
 * M13 report runs, exports and governed report actions. Runs are immutable snapshots of a validated
 * query; rerunning creates a new run. Narratives are separate revisions whose every number must
 * appear in the run. Approval, publication, revocation and schedule changes are human decisions;
 * delivery is in-app only (no email/SMS provider is configured, so nothing is "sent").
 */
import { DAY, HOUR, fmtDateTime, nowISO, nowMs } from '../domain/clock';
import { can, inScope, rolesWith, siteScope, type Permission } from '../domain/rbac';
import {
  customerReports, dayIso, executeQuery, fmtMetric, metricOf, runVisible, templateOf, unsupportedNumbers, validateQuery,
} from '../domain/reporting';
import { membershipOf } from '../domain/portal';
import type { ActionPreviewRecord, ActionType, AuditEntry, DB, ID, ReportGroupBy, ReportQuerySpec, ReportRun, ReportSchedule, RoleId, User } from '../domain/types';
import { nextId, store } from '../data/store';
import { ActionError } from './errors';
import type { Receipt } from './operations';
import { buildPdf } from './pdf';

export const REPORT_ACTIONS = ['rpt_template', 'rpt_revision', 'rpt_approve', 'rpt_publish', 'rpt_revoke', 'rpt_schedule', 'rpt_schedule_run'] as const;
export const isReportAction = (a: string): boolean => (REPORT_ACTIONS as readonly string[]).includes(a);
export const RPT_HUMAN_ONLY: ActionType[] = ['rpt_approve', 'rpt_publish', 'rpt_revoke', 'rpt_schedule'];
export const REPORT_ACTION_LABEL: Record<string, string> = {
  rpt_template: 'Save report template', rpt_revision: 'Save report narrative draft', rpt_approve: 'Approve report revision', rpt_publish: 'Publish report to customer',
  rpt_revoke: 'Revoke report publication', rpt_schedule: 'Change report schedule', rpt_schedule_run: 'Generate scheduled report',
};
const PERM: Record<string, Permission> = { rpt_template: 'report.build', rpt_revision: 'report.build', rpt_approve: 'report.approve', rpt_publish: 'report.publish', rpt_revoke: 'report.publish', rpt_schedule: 'report.schedule', rpt_schedule_run: 'report.view' };
type Check = ActionPreviewRecord['checks'][number];
type EvalInput = { actionType: ActionType; target: ActionPreviewRecord['target']; params?: Record<string, unknown> };
const str = (v: unknown) => String(v ?? '').trim();
const list = (v: unknown) => (Array.isArray(v) ? v.map(str) : str(v).split(/[\s,]+/)).filter(Boolean);

// ---------- runs ----------
export function createReportRun(user: User, raw: Partial<ReportQuerySpec>, via: ReportRun['via'], opts: { title?: string; rerunOf?: ID; scheduleId?: ID; periodKey?: string } = {}): ReportRun {
  if (!can(user.role, 'report.view')) throw new ActionError('unauthorized', 'Your role cannot run reports.');
  const at = nowMs();
  const v = validateQuery(store.get(), user, raw, at);
  if (!v.ok) throw new ActionError('validation', v.errors.join(' '));
  return store.transact(user, via === 'Automation' ? 'Automation' : via, (d, audit) => {
    const res = executeQuery(d, user, v.spec, at);
    const tpl = templateOf(d, v.spec.templateId);
    const run: ReportRun = {
      id: nextId(d, 'RR', 4), title: opts.title ?? tpl?.name ?? 'Custom operational report', templateId: v.spec.templateId, spec: v.spec, calc: res.calc, requestedBy: user.id, via,
      generatedAt: nowISO(), asOf: new Date(at).toISOString(), periodLabel: res.periodLabel, rows: res.rows, warnings: [...v.warnings, ...res.warnings], status: res.status, checksum: res.checksum,
      freshness: res.freshness, customerSafe: tpl?.audience === 'Customer-safe', rerunOf: opts.rerunOf, scheduleId: opts.scheduleId, periodKey: opts.periodKey,
    };
    d.reportRuns.push(run);
    audit({ action: 'Report generated', entity: 'reportRun', entityId: run.id, detail: `${run.title} · ${run.periodLabel} · ${run.spec.metricIds.length} metric(s) · ${run.status}`, outcome: 'success' });
    return run;
  });
}
export const rerun = (user: User, id: ID) => { const r = store.get().reportRuns.find((x) => x.id === id); if (!r || !runVisible(store.get(), user, r)) throw new ActionError('not_found', `${id} not found in your scope.`); return createReportRun(user, r.spec, 'UI', { title: r.title, rerunOf: r.id }); };

// ---------- exports ----------
const esc = (v: string) => { const t = v.replace(/"/g, '""'); return /^[=+\-@\t\r]/.test(t) ? `"'${t}"` : /[",\n]/.test(t) ? `"${t}"` : t; }; // formula-leading cells neutralized for spreadsheets
export function runCsv(db: DB, run: ReportRun, customer = false) {
  const meta = [`# ${run.title}`, `# Run ${run.id} · period ${run.periodLabel} · as of ${run.asOf} · generated ${run.generatedAt}`, `# Sites ${run.spec.siteIds.join(' ')}${run.spec.customerId ? ` · customer ${run.spec.customerId}` : ''} · status ${run.status}`, '# Synthetic demonstration data; not TCT performance.'];
  const head = ['metric_id', 'metric', 'version', 'basis', 'group', 'value', 'unit', 'numerator', 'denominator', 'sample', 'note', ...(customer ? [] : ['source_refs'])];
  const rows = run.rows.map((r) => { const m = metricOf(r.metricId); return [r.metricId, m?.label ?? r.metricId, String(r.version), m?.basis ?? '', r.groupLabel, r.value === null ? '' : String(Math.round(r.value * 1000) / 1000), r.unit, r.num ?? '', r.den ?? '', r.sample ?? '', r.note ?? '', ...(customer ? [] : [r.refs.join(' ')])].map((x) => esc(String(x))).join(','); });
  void db;
  return [...meta, head.join(','), ...rows].join('\n');
}
export function runPdf(db: DB, run: ReportRun, narrative?: { text: string; state: string; revision: number }, customer = false) {
  const lines: string[] = [];
  lines.push(`Run ${run.id} | Period ${run.periodLabel} | As of ${fmtDateTime(run.asOf)} (Riyadh)`, `Scope: ${run.spec.siteIds.map((s) => db.sites.find((x) => x.id === s)?.name ?? s).join(', ')}${run.spec.customerId ? ` | Customer ${db.customers.find((c) => c.id === run.spec.customerId)?.name}` : ''}`, `Status: ${run.status} | Generated ${fmtDateTime(run.generatedAt)}`, run.freshness, '');
  if (narrative) lines.push(`Summary (revision ${narrative.revision}, ${narrative.state})`, ...narrative.text.split('\n'), '');
  lines.push('Results');
  for (const r of run.rows) {
    const m = metricOf(r.metricId);
    lines.push(`${r.group === 'all' ? '' : '   '}${r.group === 'all' ? (m?.label ?? r.metricId) : r.groupLabel}: ${fmtMetric(r.value, r.unit)}${r.num !== undefined && r.den !== undefined ? ` (${r.num} of ${r.den})` : ''}${r.sample !== undefined ? ` | n=${r.sample}` : ''}${r.note && r.group === 'all' ? ` | ${r.note}` : ''}`);
  }
  if (run.warnings.length) lines.push('', 'Warnings', ...run.warnings);
  lines.push('', 'Definitions');
  for (const id of run.spec.metricIds) { const m = metricOf(id); if (m) lines.push(`${m.label} (v${run.calc[id]}, ${m.basis}, ${m.unit}): ${m.formula}. ${m.meaning}`); }
  if (!customer) lines.push('', `Sources: record ids are in the CSV export and the drilldown for run ${run.id}.`);
  return buildPdf(run.title, lines, `DEMO DATA - synthetic records, not TCT performance${narrative?.state === 'Draft' ? ' - DRAFT' : ''}`);
}
/** Scope is re-checked at download time, not only when the run was made. */
export function exportRun(user: User, runId: ID, format: 'csv' | 'pdf', revisionId?: ID) {
  const db = store.get();
  const run = db.reportRuns.find((r) => r.id === runId);
  let customer = false, narrative: { text: string; state: string; revision: number } | undefined;
  if (user.role === 'customer') {
    const m = membershipOf(db, user);
    const hit = m ? customerReports(db, m.customerId, m.siteIds).find((x) => x.run.id === runId && (!revisionId || x.v.id === revisionId)) : undefined;
    if (!run || !hit) throw new ActionError('not_found', 'This report is not available to your account.');
    customer = true; narrative = { text: hit.v.narrative, state: 'Approved', revision: hit.v.revision };
  } else {
    if (!run || !runVisible(db, user, run)) throw new ActionError('not_found', `${runId} not found in your scope.`);
    const v = revisionId ? db.reportRevisions.find((x) => x.id === revisionId && x.runId === runId) : undefined;
    if (revisionId && !v) throw new ActionError('not_found', `${revisionId} not found.`);
    if (v) narrative = { text: v.narrative, state: v.state, revision: v.revision };
  }
  const content = format === 'csv' ? runCsv(db, run!, customer) : runPdf(db, run!, narrative, customer);
  store.meta(user, 'UI', (_d, audit) => audit({ action: 'Report exported', entity: 'reportRun', entityId: runId, detail: `${format.toUpperCase()}${revisionId ? ` with ${revisionId}` : ''}`, outcome: 'success' }));
  return { filename: `${runId}${revisionId ? `-${revisionId}` : ''}.${format}`, mime: format === 'csv' ? 'text/csv' : 'application/pdf', content };
}

// ---------- schedules ----------
export function schedulePeriod(s: Pick<ReportSchedule, 'cadence'>, at = nowMs()) {
  if (s.cadence === 'Daily') { const d = dayIso(at - DAY); return { key: `D:${d}`, from: d, to: d }; }
  if (s.cadence === 'Weekly') { const from = dayIso(at - 7 * DAY), to = dayIso(at - DAY); return { key: `W:${from}`, from, to }; }
  const local = new Date(at + 3 * HOUR); const y = local.getUTCFullYear(), mth = local.getUTCMonth();
  const first = new Date(Date.UTC(mth === 0 ? y - 1 : y, mth === 0 ? 11 : mth - 1, 1)), last = new Date(Date.UTC(y, mth, 0));
  return { key: `M:${first.toISOString().slice(0, 7)}`, from: first.toISOString().slice(0, 10), to: last.toISOString().slice(0, 10) };
}

// ---------- governed actions ----------
export function reportTargetVersion(db: DB, t: ActionPreviewRecord['target']): string {
  if (t.kind === 'reportRevision') { const v = db.reportRevisions.find((x) => x.id === t.id); return v ? `rv:${v.version}|${v.state}` : 'missing'; }
  if (t.kind === 'reportSchedule') { const s = db.reportSchedules.find((x) => x.id === t.id); return s ? `rs:${s.version}|${s.state}|${s.runs.length}` : 'missing'; }
  if (t.kind === 'reportRun') { const r = db.reportRuns.find((x) => x.id === t.id); return r ? `rr:${r.status}` : 'missing'; }
  return 'new';
}

export function evaluateReport(db: DB, user: User, input: EvalInput) {
  const p = input.params ?? {};
  const checks: Check[] = [], warnings: string[] = [], changes: string[] = [];
  const perm = PERM[input.actionType];
  let siteId: ID | undefined, notFound: string | undefined;
  const runOf = (id: ID) => { const r = db.reportRuns.find((x) => x.id === id); if (!r || !runVisible(db, user, r)) notFound = `${id} not found in your scope.`; return r && runVisible(db, user, r) ? r : undefined; };
  const revOf = () => { const v = db.reportRevisions.find((x) => x.id === input.target.id); if (!v) { notFound = `${input.target.id} does not exist.`; return undefined; } const r = runOf(v.runId); return r ? { v, r } : undefined; };
  switch (input.actionType) {
    case 'rpt_template': {
      const metricIds = list(p.metricIds), groupBy = (str(p.groupBy) || 'none') as ReportGroupBy;
      const v = validateQuery(db, user, { templateId: 'CUSTOM', metricIds, groupBy, siteIds: siteScope(user, db), from: dayIso(nowMs()), to: dayIso(nowMs()) });
      const dup = db.reportTemplates.find((t) => str(p.key) && t.idempotencyKey === str(p.key));
      if (dup) { warnings.push(`Already saved as ${dup.id}; confirming returns it.`); break; }
      checks.push({ label: 'Template name given', ok: str(p.name).length >= 3, detail: str(p.name) || '3+ characters' });
      checks.push({ label: 'Approved metrics and compatible grouping only', ok: v.ok, detail: v.ok ? `${metricIds.length} metric(s), grouped by ${groupBy}` : v.errors.join(' ') });
      checks.push({ label: 'Period is a supported preset', ok: ['today', '7d', '30d'].includes(str(p.period)), detail: str(p.period) || 'today, 7d or 30d' });
      changes.push(`Save "${str(p.name)}" as your own draft template (internal audience). Saved templates keep the metric versions they reference.`);
      break;
    }
    case 'rpt_revision': {
      const r = runOf(input.target.id); if (!r) break;
      const text = str(p.narrative), aud = str(p.audience) === 'Customer' ? 'Customer' : 'Internal';
      const bad = unsupportedNumbers(text, r);
      checks.push({ label: 'Narrative written', ok: text.length >= 20, detail: `${text.length} characters` });
      checks.push({ label: 'Every number in the narrative appears in the run', ok: !bad.length, detail: bad.length ? `Not in run ${r.id}: ${bad.join(', ')}` : 'All numbers trace to the result' });
      if (aud === 'Customer') checks.push({ label: 'Customer audience only for a customer-safe run', ok: r.customerSafe && !!r.spec.customerId, detail: r.customerSafe ? `Customer ${r.spec.customerId}` : 'Internal report' });
      changes.push(`New ${aud.toLowerCase()} narrative revision for ${r.id} (draft; the run itself never changes)`);
      break;
    }
    case 'rpt_approve': {
      const x = revOf(); if (!x) break;
      checks.push({ label: 'Revision is a draft', ok: x.v.state === 'Draft', detail: x.v.state });
      checks.push({ label: 'Run passed reconciliation', ok: x.r.status === 'Complete', detail: x.r.status === 'Complete' ? 'No blocking warnings' : x.r.warnings.join(' ') });
      const bad = unsupportedNumbers(x.v.narrative, x.r);
      checks.push({ label: 'Every number in the narrative appears in the run', ok: !bad.length, detail: bad.length ? bad.join(', ') : 'Verified' });
      checks.push({ label: 'Approver is not the drafter', ok: x.v.draftedBy !== user.id, detail: x.v.draftedBy });
      changes.push(`${x.v.id} → Approved (exact text and run ${x.r.id}, audience ${x.v.audience}${x.v.customerId ? ` ${x.v.customerId}` : ''})`);
      break;
    }
    case 'rpt_publish': {
      const x = revOf(); if (!x) break;
      checks.push({ label: 'Revision approved', ok: x.v.state === 'Approved', detail: x.v.state });
      checks.push({ label: 'Customer-safe run for the same customer', ok: x.v.audience === 'Customer' && x.r.customerSafe && x.r.spec.customerId === x.v.customerId, detail: `${x.v.audience} · ${x.r.spec.customerId ?? 'no customer'}` });
      const rel = x.r.spec.siteIds.every((s) => db.customerSites.some((cs) => cs.customerId === x.v.customerId && cs.siteId === s && cs.status === 'Active'));
      checks.push({ label: 'Customer has an active relationship at every site in the report', ok: rel, detail: x.r.spec.siteIds.join(', ') });
      if (x.r.spec.siteIds.length) siteId = x.r.spec.siteIds[0];
      changes.push(`Publish ${x.v.id} to ${x.v.customerId} portal users with access to ${x.r.spec.siteIds.join(', ')}`, 'In-app portal notice only; no email or SMS provider is configured, so nothing is sent externally');
      break;
    }
    case 'rpt_revoke': {
      const x = revOf(); if (!x) break;
      checks.push({ label: 'Publication is live', ok: x.v.state === 'Published', detail: x.v.state });
      checks.push({ label: 'Reason recorded', ok: str(p.reason).length >= 5, detail: str(p.reason) || 'Reason required' });
      changes.push(`${x.v.id} → Revoked; future portal views and downloads blocked; history kept`);
      break;
    }
    case 'rpt_schedule': {
      const op = str(p.op) || 'create';
      if (op === 'create') {
        const tpl = templateOf(db, str(p.templateId));
        const sites = list(p.siteIds);
        checks.push({ label: 'Schedule name given', ok: str(p.name).length >= 3, detail: str(p.name) || '3+ characters' });
        checks.push({ label: 'Approved internal template', ok: !!tpl && tpl.audience === 'Internal', detail: tpl ? tpl.name : 'Choose a template' });
        checks.push({ label: 'Cadence supported', ok: ['Daily', 'Weekly', 'Monthly'].includes(str(p.cadence)), detail: str(p.cadence) || 'Daily, Weekly or Monthly' });
        checks.push({ label: 'Sites inside your scope', ok: sites.length > 0 && sites.every((s) => inScope(user, db, s)), detail: sites.join(', ') || 'Choose sites' });
        const role = str(p.reviewerRole) as RoleId;
        checks.push({ label: 'Reviewer role can read reports', ok: rolesWith('report.view').includes(role), detail: role || 'Choose a reviewer role' });
        changes.push(`Create "${str(p.name)}" (${str(p.cadence)}): each run generates an internal draft and notifies ${role}; no external delivery`);
      } else {
        const s = db.reportSchedules.find((x) => x.id === input.target.id);
        if (!s) { notFound = `${input.target.id} does not exist.`; break; }
        siteId = s.siteIds.find((x) => !inScope(user, db, x)) ?? s.siteIds[0];
        checks.push({ label: op === 'pause' ? 'Schedule is active' : 'Schedule is paused', ok: op === 'pause' ? s.state === 'Active' : s.state === 'Paused', detail: s.state });
        changes.push(`${s.id} → ${op === 'pause' ? 'Paused' : 'Active'} (prospective; past runs unchanged)`);
      }
      break;
    }
    case 'rpt_schedule_run': {
      const s = db.reportSchedules.find((x) => x.id === input.target.id);
      if (!s) { notFound = `${input.target.id} does not exist.`; break; }
      siteId = s.siteIds.find((x) => !inScope(user, db, x)) ?? s.siteIds[0];
      const per = schedulePeriod(s);
      const done = s.runs.find((r) => r.periodKey === per.key);
      if (done) { warnings.push(`Period ${per.key} already generated as ${done.runId}; confirming returns it without a duplicate run or notice.`); break; }
      checks.push({ label: 'Schedule active', ok: s.state === 'Active', detail: s.state });
      changes.push(`Generate one run for ${per.from} to ${per.to} (${per.key}); notify ${s.reviewerRole} in-app to review the draft`);
      break;
    }
  }
  if (notFound) checks.push({ label: 'Record exists', ok: false, detail: notFound });
  if (siteId) checks.unshift({ label: 'Inside your site scope', ok: inScope(user, db, siteId), detail: siteId });
  checks.unshift({ label: 'Your role permits this action', ok: can(user.role, perm), detail: user.role });
  return { checks, warnings, changes, perm, siteId, notFound, ok: !notFound && checks.every((c) => c.ok) };
}

export function executeReport(user: User, pv: ActionPreviewRecord, via: AuditEntry['via']): Receipt {
  const p = pv.params;
  if (pv.actionType === 'rpt_schedule_run') {
    // Runs reuse createReportRun (its own transaction) after an idempotent period claim.
    const db = store.get();
    const ev = evaluateReport(db, user, pv);
    const bad = ev.checks.find((c) => !c.ok);
    if (bad) throw new ActionError('validation', `${bad.label}: ${bad.detail ?? 'check failed'}. Nothing was changed.`);
    const s = db.reportSchedules.find((x) => x.id === pv.target.id)!;
    const per = schedulePeriod(s);
    const done = s.runs.find((r) => r.periodKey === per.key);
    if (done) return { previewId: pv.id, actionType: pv.actionType, resultRef: done.runId, message: `Already generated for ${per.key} as ${done.runId}. No duplicate.`, auditIds: [], replayed: true };
    const tpl = templateOf(db, s.templateId)!;
    const run = createReportRun(user, { templateId: tpl.id, metricIds: tpl.metricIds, groupBy: tpl.groupBy, siteIds: s.siteIds, from: per.from, to: per.to }, 'Automation', { title: `${s.name} · ${per.from} to ${per.to}`, scheduleId: s.id, periodKey: per.key });
    return store.transact(user, via, (d, audit) => {
      const x = d.reportSchedules.find((y) => y.id === s.id)!;
      x.runs.push({ periodKey: per.key, runId: run.id, at: nowISO() }); x.version++;
      x.history.push({ at: nowISO(), by: user.id, note: `Generated ${run.id} for ${per.key}` });
      d.notifications.push({ id: nextId(d, 'N'), at: nowISO(), toRole: x.reviewerRole, toSiteId: x.siteIds.length === 1 ? x.siteIds[0] : undefined, title: `Scheduled report ready for review: ${x.name}`, body: `${run.id} covers ${per.from} to ${per.to}. Draft only; not distributed.`, severity: 'info', link: { kind: 'reportRun', id: run.id }, ruleId: 'AR-96', read: false, dedupeKey: `rpt:${x.id}:${per.key}` });
      audit({ action: 'Scheduled report generated', entity: 'reportSchedule', entityId: x.id, detail: `${per.key} → ${run.id}`, outcome: 'success' });
      return { previewId: pv.id, actionType: pv.actionType, resultRef: run.id, message: `${run.id} generated for ${per.from} to ${per.to}; ${x.reviewerRole} notified in-app.`, auditIds: [], replayed: false };
    });
  }
  return store.transact(user, via, (d, audit): Receipt => {
    const ev = evaluateReport(d, user, pv);
    const bad = ev.checks.find((c) => !c.ok);
    if (bad) throw new ActionError('validation', `${bad.label}: ${bad.detail ?? 'check failed'}. Nothing was changed.`);
    const hist = (x: { history: { at: string; by: ID; note: string }[] }, n: string) => x.history.push({ at: nowISO(), by: user.id, note: n });
    let resultRef = '', message = '', replayed = false;
    switch (pv.actionType) {
      case 'rpt_template': {
        const dup = d.reportTemplates.find((t) => str(p.key) && t.idempotencyKey === str(p.key));
        if (dup) { resultRef = dup.id; message = `Already saved as ${dup.id}.`; replayed = true; break; }
        const t = { id: nextId(d, 'RT', 3), name: str(p.name), description: str(p.description) || 'Custom operational report', audience: 'Internal' as const, metricIds: list(p.metricIds), groupBy: (str(p.groupBy) || 'none') as ReportGroupBy,
          period: str(p.period) as 'today' | '7d' | '30d', ownerId: user.id, status: 'Draft' as const, version: 1, createdAt: nowISO(), idempotencyKey: str(p.key) || undefined };
        d.reportTemplates.push(t);
        audit({ action: 'Report template saved', entity: 'reportTemplate', entityId: t.id, detail: `${t.name}: ${t.metricIds.join(', ')}`, outcome: 'success' });
        resultRef = t.id; message = `${t.id} saved to your templates.`;
        break;
      }
      case 'rpt_revision': {
        const r = d.reportRuns.find((x) => x.id === pv.target.id)!;
        const n = d.reportRevisions.filter((x) => x.runId === r.id).length + 1;
        const aud = str(p.audience) === 'Customer' ? 'Customer' : 'Internal';
        const v = { id: nextId(d, 'RV', 4), runId: r.id, revision: n, narrative: str(p.narrative), aiDrafted: p.aiDrafted === true, audience: aud as 'Internal' | 'Customer', customerId: aud === 'Customer' ? r.spec.customerId : undefined,
          state: 'Draft' as const, draftedBy: user.id, draftedAt: nowISO(), version: 1, history: [] as { at: string; by: ID; note: string }[] };
        hist(v, `Draft revision ${n} saved${v.aiDrafted ? ' (AI-drafted, human-reviewed before approval)' : ''}`);
        d.reportRevisions.push(v);
        audit({ action: 'Report narrative drafted', entity: 'reportRevision', entityId: v.id, detail: `${r.id} rev ${n} (${aud})`, outcome: 'success' });
        resultRef = v.id; message = `${v.id} saved as draft revision ${n}. It needs approval by someone else.`;
        break;
      }
      case 'rpt_approve': case 'rpt_publish': case 'rpt_revoke': {
        const v = d.reportRevisions.find((x) => x.id === pv.target.id)!;
        const before = v.state;
        if (pv.actionType === 'rpt_approve') Object.assign(v, { state: 'Approved', approvedBy: user.id, approvedAt: nowISO() });
        if (pv.actionType === 'rpt_publish') {
          Object.assign(v, { state: 'Published', publishedBy: user.id, publishedAt: nowISO() });
          d.notifications.push({ id: nextId(d, 'N'), at: nowISO(), toRole: 'customer', title: 'New service report available', body: `Report ${v.id} is available in your portal.`, severity: 'info', link: { kind: 'reportRevision', id: v.id }, ruleId: 'AR-97', read: false, dedupeKey: `rpt-pub:${v.id}`, toCustomerId: v.customerId });
        }
        if (pv.actionType === 'rpt_revoke') Object.assign(v, { state: 'Revoked', revokedBy: user.id, revokedAt: nowISO(), revokeReason: str(p.reason) });
        v.version++; hist(v, `${before} → ${v.state}${pv.actionType === 'rpt_revoke' ? `: ${str(p.reason)}` : ''}`);
        audit({ action: REPORT_ACTION_LABEL[pv.actionType], entity: 'reportRevision', entityId: v.id, detail: `${v.runId} rev ${v.revision}`, before, after: v.state, outcome: 'success' });
        resultRef = v.id; message = `${v.id} is now ${v.state}.${pv.actionType === 'rpt_publish' ? ' Shown in the customer portal (in-app only).' : ''}`;
        break;
      }
      case 'rpt_schedule': {
        const op = str(p.op) || 'create';
        if (op === 'create') {
          const s: ReportSchedule = { id: nextId(d, 'RS', 2), name: str(p.name), templateId: str(p.templateId), cadence: str(p.cadence) as ReportSchedule['cadence'], siteIds: list(p.siteIds), reviewerRole: str(p.reviewerRole) as RoleId,
            state: 'Active', createdBy: user.id, createdAt: nowISO(), runs: [], version: 1, history: [] };
          hist(s, 'Created (internal drafts only)');
          d.reportSchedules.push(s);
          audit({ action: 'Report schedule created', entity: 'reportSchedule', entityId: s.id, detail: `${s.name} ${s.cadence} ${s.siteIds.join(',')}`, outcome: 'success' });
          resultRef = s.id; message = `${s.id} active. Next run covers ${schedulePeriod(s).from} to ${schedulePeriod(s).to}.`;
        } else {
          const s = d.reportSchedules.find((x) => x.id === pv.target.id)!;
          const before = s.state; s.state = op === 'pause' ? 'Paused' : 'Active'; s.version++; hist(s, `${before} → ${s.state}`);
          audit({ action: 'Report schedule changed', entity: 'reportSchedule', entityId: s.id, detail: op, before, after: s.state, outcome: 'success' });
          resultRef = s.id; message = `${s.id} is ${s.state}.`;
        }
        break;
      }
    }
    return { previewId: pv.id, actionType: pv.actionType, resultRef, message, auditIds: [], replayed };
  });
}
