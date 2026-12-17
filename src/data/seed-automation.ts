/**
 * M16 synthetic fixtures: approved-for-demo rule versions (breakdown draft, PM reminder, shortage
 * alert, release-review reminder, customer report intake with an unconfigured email step,
 * high-signal investigation proposal, scheduled 08:00 briefing, a paused ingestion rule and a
 * draft under review), channel configuration (only in-app is configured; SMS is a sandbox), and
 * the outbox watermark: every domain fact that exists at seed time is pre-activation history and
 * creates no run, so the M01 baseline is unchanged. Idempotent.
 */
import { domainFacts } from '../domain/automation';
import type { AutoRuleVersion, DB } from '../domain/types';

export function extendWithM16(db: DB) {
  if (db.autoRules?.length) return;
  const at = new Date(db.clockMs - 14 * 86400e3).toISOString();
  const rule = (id: string, name: string, module: AutoRuleVersion['module'], trigger: AutoRuleVersion['trigger'], conditions: AutoRuleVersion['conditions'], steps: AutoRuleVersion['steps'], owner: AutoRuleVersion['owner'], extra: Partial<AutoRuleVersion> = {}): AutoRuleVersion => ({
    id, version: 1, name, module, trigger, scope: 'ALL', match: 'all', conditions, unknownBranch: 'skip', steps, owner, cooldownMinutes: 120, maxAttempts: 3, state: 'Active', draftedBy: 'U-ADM', approvedBy: 'U-MM', effectiveFrom: at,
    history: [{ at, by: 'U-ADM', note: 'Drafted (synthetic, approved for demo use only)' }, { at, by: 'U-MM', note: 'Approved for demo' }], ...extra });
  db.autoRules = [
    rule('AU-01', 'Breakdown: corrective draft and supervisor alert', 'M03', 'incident.validated', [{ field: 'severity', op: 'in', value: ['Critical', 'Major'] }], [{ type: 'draft_work_order' }, { type: 'notify_internal', toRole: 'supervisor', template: 'A corrective draft was prepared if no equivalent job existed.' }], 'maint_manager', { unknownBranch: 'manual_review' }),
    rule('AU-02', 'PM overdue reminder to planner', 'M04', 'pm.overdue', [{ field: 'has_job', op: 'is_false' }], [{ type: 'notify_internal', toRole: 'planner', template: 'Plan this occurrence; the approved due date is unchanged.' }], 'planner'),
    rule('AU-03', 'Parts shortage alert to stores', 'M09', 'parts.shortage', [], [{ type: 'notify_internal', toRole: 'storekeeper', template: 'Check sourcing options. No purchase is made automatically.' }], 'storekeeper'),
    rule('AU-04', 'Release review reminder', 'M08', 'release.pending', [], [{ type: 'notify_internal', toRole: 'quality', template: 'Review is pending. Automation never accepts or releases.' }], 'quality'),
    rule('AU-05', 'Customer report intake', 'M11', 'customer.report_received', [], [{ type: 'notify_internal', toRole: 'supervisor', template: 'Customer wording is advisory; validate before any job.' }, { type: 'notify_external', channel: 'Email', template: 'We received your report.' }], 'ops_manager'),
    rule('AU-06', 'High signal: propose investigation', 'M15', 'signal.created', [{ field: 'priority', op: 'eq', value: 'High' }], [{ type: 'propose_investigation' }], 'maint_manager'),
    rule('AU-07', 'Daily maintenance briefing 08:00', 'M13', 'schedule.tick', [], [{ type: 'summary_notice', toRole: 'maint_manager' }], 'maint_manager', { schedule: { time: '08:00', tz: 'Asia/Riyadh' } }),
    rule('AU-08', 'Fleet ingestion failure to admin', 'M17', 'ingestion.failed', [], [{ type: 'notify_internal', toRole: 'admin', template: 'No live data is fabricated while the connector is down.' }, { type: 'notify_external', channel: 'SMS', template: 'Fleet connector failed.' }], 'admin', { state: 'Paused', history: [{ at, by: 'U-ADM', note: 'Paused: connector maintenance window (demo)' }] }),
    rule('AU-02', 'PM overdue reminder to planner', 'M04', 'pm.overdue', [{ field: 'has_job', op: 'is_false' }, { field: 'days_overdue', op: 'gte', value: 2 }], [{ type: 'notify_internal', toRole: 'planner', template: 'Plan this occurrence; the approved due date is unchanged.' }, { type: 'notify_internal', toRole: 'supervisor' }], 'planner', { version: 2, state: 'In Review', draftedBy: 'U-PLN', approvedBy: undefined, effectiveFrom: undefined, history: [{ at, by: 'U-PLN', note: 'Drafted from v1: notify the supervisor after two days' }] }),
  ];
  db.triggerEvents = []; db.ruleRuns = []; db.approvals = []; db.autoExceptions = []; db.deliveries = []; db.notificationPrefs = [];
  db.channels = [
    { channel: 'In-app', state: 'Configured', note: 'Local notification records (this demo).' },
    { channel: 'Email', state: 'Not configured', note: 'No transport or verified sender; messages are previewed, never sent.' },
    { channel: 'SMS', state: 'Sandbox', note: 'Simulated provider sandbox; outcomes need a provider status check.' },
    { channel: 'WhatsApp', state: 'Not configured', note: 'Requires consent capture and a business account (M17/M18).' },
    { channel: 'Push', state: 'Not configured', note: 'No mobile push service configured.' },
  ];
  db.autoSeen = domainFacts(db).map((f) => f.key);
}
