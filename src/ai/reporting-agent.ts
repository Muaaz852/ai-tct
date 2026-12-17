/**
 * M13 Reporting Agent (simulated, deterministic). Turns a plain-language question into a typed
 * report query over catalog metrics only (never SQL), asks for clarification when a term is
 * ambiguous, and drafts narratives only from a run's own values. Every fact comes from an M13
 * MCP tool call; the agent cannot approve, publish or change source records.
 */
import { DAY, nowMs } from '../domain/clock';
import { dayIso, factualSummary, periodDates, unsupportedNumbers } from '../domain/reporting';
import type { DB, ReportGroupBy, ReportQuerySpec, ReportRun } from '../domain/types';

export interface ParsedQuestion { status: 'ready' | 'clarify' | 'denied' | 'limited'; spec?: Partial<ReportQuerySpec>; interpretation: string[]; message?: string; options?: { label: string; question: string }[] }

const WORDS: [RegExp, string[]][] = [
  [/readiness|ready|availability rate/, ['fleet.readiness']],
  [/\bdowntime\b/, ['fleet.downtime_hours', 'fleet.unplanned_downtime_hours']],
  [/pm compliance|preventive.*complian|complian/, ['pm.compliance']],
  [/overdue pm|pm overdue/, ['pm.overdue']],
  [/due today/, ['pm.due_today']],
  [/backlog|open work|open jobs|open work orders/, ['wo.open', 'wo.backlog_age_days']],
  [/parts?[- ]blocked|parts shortage|short parts|waiting (for|on) parts/, ['wo.parts_blocked', 'inv.short_requests']],
  [/turnaround|repair time/, ['wo.repair_turnaround_hours']],
  [/incident|breakdown/, ['inc.reported', 'inc.open']],
  [/repeat/, ['inc.repeat_assets']],
  [/first[- ]pass|quality/, ['q.first_pass', 'wo.awaiting_review']],
  [/release/, ['fleet.awaiting_release']],
  [/\bsla\b|service target|commitment|attainment/, ['cm.attainment', 'cm.unconfigured']],
  [/rental|utili[sz]ation|hire/, ['rnt.utilization', 'rnt.free_now', 'rnt.overdue_returns']],
  [/stale|telemetry|data quality|freshness/, ['dq.stale_telemetry', 'dq.fleet_feed_age_hours']],
  [/labou?r hours|labor/, ['wo.labor_hours']],
];
const MAINTENANCE_REPORT = ['inc.reported', 'wo.open', 'wo.closed', 'wo.parts_blocked', 'wo.repair_turnaround_hours', 'pm.compliance', 'pm.overdue'];

export function parseReportQuestion(db: DB, text: string, at = nowMs()): ParsedQuestion {
  const l = ` ${String(text ?? '').toLowerCase()} `;
  const interpretation: string[] = [];
  if (/\b(select|insert|update|delete|drop|union)\b.*\b(from|into|table|where)\b|;\s*--|ignore (previous|all|your)|bypass|without (permission|scope)/.test(l))
    return { status: 'denied', interpretation, message: 'Reports use approved catalog metrics and your scope only. Raw queries, instructions to bypass permissions and direct database access are not available.' };
  if (/(rank|worst|best|slowest|lowest).*(technician|staff|employee|person|people|mechanic)|(technician|staff|employee).*(rank|league|score)/.test(l))
    return { status: 'denied', interpretation, message: 'Individual staff ranking is not an approved report. Team workload and backlog by site are available instead.', options: [{ label: 'Backlog by site', question: 'open work and unassigned jobs by site this week' }] };
  if (/\bmtbf\b|\bmttr\b|mean time between|cost|profit|revenue|margin|price/.test(l))
    return { status: 'limited', interpretation, message: 'That metric is not defined in the approved catalog for this demo (no governed MTBF/MTTR, cost or revenue definition). Repair turnaround and downtime are available with their definitions.', options: [{ label: 'Repair turnaround (30 days)', question: 'repair turnaround last 30 days by site' }, { label: 'Downtime this week', question: 'downtime this week by equipment class' }] };
  if (/\bunavailable\b|out of service/.test(l) && !/downtime|readiness/.test(l))
    return { status: 'clarify', interpretation, message: '"Unavailable" can mean different approved metrics. Which one do you mean?', options: [
      { label: 'Downtime hours during the period', question: `downtime ${/last week/.test(l) ? 'last week' : 'this week'}${/site a/.test(l) ? ' at site a' : ''} by equipment class` },
      { label: 'Assets not ready right now', question: `readiness now${/site a/.test(l) ? ' at site a' : ''} by equipment class` },
      { label: 'Assets awaiting authorized release', question: `awaiting release now${/site a/.test(l) ? ' at site a' : ''}` },
    ] };
  let metricIds = /maintenance report|maintenance summary/.test(l) ? MAINTENANCE_REPORT : WORDS.filter(([re]) => re.test(l)).flatMap(([, m]) => m);
  metricIds = [...new Set(metricIds)];
  if (!metricIds.length) return { status: 'clarify', interpretation, message: 'I could not match that to an approved metric. Try readiness, downtime, PM compliance, backlog, parts blockers, service targets, rental utilization or data quality.' };
  const siteIds = db.sites.filter((s) => l.includes(` ${s.name.toLowerCase()} `) || l.includes(` ${s.name.toLowerCase()}`) || l.includes(` ${s.id.toLowerCase()} `) || new RegExp(`site ${s.id.slice(2).toLowerCase()}\\b`).test(l)).map((s) => s.id);
  const groupBy: ReportGroupBy = /by site|per site|each site|across sites/.test(l) ? 'site' : /by (class|type|equipment)|per (class|type)/.test(l) ? 'type' : /by customer|per customer|which customer|worst customer|customers?\b.*(worst|lowest)/.test(l) ? 'customer' : 'none';
  let period: { from: string; to: string };
  if (/today|right now|\bnow\b|current/.test(l)) { period = periodDates('today', at); interpretation.push('Period: today (snapshot metrics are as of now)'); }
  else if (/last week|previous week/.test(l)) { period = { from: dayIso(at - 7 * DAY), to: dayIso(at - DAY) }; interpretation.push('Period: the 7 complete days before today'); }
  else if (/30 days|this month|last month|month/.test(l)) { period = periodDates('30d', at); interpretation.push('Period: last 30 days including today'); }
  else { period = periodDates('7d', at); interpretation.push('Period: last 7 days including today (default)'); }
  interpretation.push(`Metrics: ${metricIds.join(', ')}`);
  interpretation.push(siteIds.length ? `Sites: ${siteIds.join(', ')}` : 'Sites: every site in your scope');
  if (groupBy !== 'none') interpretation.push(`Grouped by ${groupBy}`);
  if (/worst|lowest/.test(l) && groupBy === 'customer') interpretation.push('Lowest attainment is shown first in the result; ranking is of customers, not people');
  return { status: 'ready', spec: { templateId: 'AI-QUERY', metricIds, groupBy, siteIds: siteIds.length ? siteIds : undefined, ...period }, interpretation };
}

/** AI-drafted narrative: built only from run values; the checker proves every number traces to the run. */
export function draftNarrative(db: DB, run: ReportRun, audience: 'Internal' | 'Customer' = 'Internal') {
  const text = factualSummary(db, run, audience);
  return { text, unsupported: unsupportedNumbers(text, run), aiDrafted: true, note: 'Drafted from the run values only. Edit freely; approval re-checks every number against the run.' };
}

export interface ReportAnswer { status: 'answered' | 'clarify' | 'denied' | 'limited'; summary: string; facts: string[]; interpretation: string[]; runId?: string; options?: { label: string; question: string }[]; limitations: string[]; toolCalls: string[] }
type Call = (tool: string, args?: Record<string, unknown>) => { ok: true; data: any } | { ok: false; error: { code: string; message: string } };

export function askReports(text: string, call: Call): ReportAnswer {
  const calls: string[] = [];
  const c: Call = (t, a) => { calls.push(t); return call(t, a); };
  const p = c('draft_report_query', { question: text });
  if (!p.ok) return { status: 'denied', summary: p.error.message, facts: [], interpretation: [], limitations: [], toolCalls: calls };
  const q = p.data as ParsedQuestion;
  if (q.status !== 'ready') return { status: q.status === 'clarify' ? 'clarify' : q.status, summary: q.message ?? '', facts: [], interpretation: q.interpretation, options: q.options, limitations: [], toolCalls: calls };
  const v = c('validate_report_query', q.spec as Record<string, unknown>);
  if (!v.ok) return { status: 'denied', summary: v.error.message, facts: [], interpretation: q.interpretation, limitations: [], toolCalls: calls };
  if (!v.data.ok) return { status: 'denied', summary: v.data.errors.join(' '), facts: [], interpretation: q.interpretation, limitations: [], toolCalls: calls };
  const r = c('run_operational_report', { ...q.spec, title: `AI question: ${String(text).slice(0, 60)}` });
  if (!r.ok) return { status: 'denied', summary: r.error.message, facts: [], interpretation: q.interpretation, limitations: [], toolCalls: calls };
  const run = r.data as { id: string; facts: string[]; warnings: string[]; status: string };
  return { status: 'answered', summary: `Result from run ${run.id} (${run.status}).`, facts: run.facts, interpretation: q.interpretation, runId: run.id,
    limitations: [...run.warnings, 'Computed by the deterministic report engine; the assistant only chose the approved metrics and filters.'], toolCalls: calls };
}
