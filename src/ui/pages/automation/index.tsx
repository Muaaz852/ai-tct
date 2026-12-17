/**
 * M16 screens: command center (with labelled event simulator), rule library with version review,
 * rule builder with dry run, run and step history, approval inbox, notification inbox and
 * preferences, channels, exception/retry center, agent profiles and schedules. Counts come from
 * recorded runs; every write goes through the governed preview or an explicit confirm.
 */
import { Bell, Bot, CalendarClock, CheckCheck, FlaskConical, GitBranch, LayoutDashboard, ListTree, Radio, ShieldAlert, Wrench } from 'lucide-react';
import { useState } from 'react';
import { toolCatalog } from '../../../ai/mcp';
import { AGENTS } from '../../../ai/agents';
import { draftRuleFromText } from '../../../ai/mcp-automation';
import { ACTION_CATALOG, condText, EVENT_CATALOG, PROHIBITED, runVisible, schedulePeriod, validateRule } from '../../../domain/automation';
import { fmtDateTime } from '../../../domain/clock';
import { can } from '../../../domain/rbac';
import type { AgentId, AutoEventType, AutoRuleVersion, AutoStep, RoleId } from '../../../domain/types';
import { toActionError } from '../../../services/errors';
import { ackNotification, decideApproval, dryRun, ingestEvent, notificationsFor, resolveException, runDueSchedules, setMuted } from '../../../services/automation';
import { useApp, useDb } from '../../app-state';
import { RefChip } from '../../components/primitives';
import { DemoBadge, PageTitle, TabsNav } from '../equipment/common';
import { kpi } from '../inventory/common';

const I = { size: 14, strokeWidth: 1.6 };
const TABS = [
  { route: 'automation', label: 'Command center', icon: <LayoutDashboard {...I} /> },
  { route: 'automation/approvals', label: 'Approvals', icon: <CheckCheck {...I} /> },
  { route: 'automation/runs', label: 'Runs', icon: <ListTree {...I} /> },
  { route: 'automation/exceptions', label: 'Exceptions', icon: <ShieldAlert {...I} /> },
  { route: 'automation/rules', label: 'Rules', icon: <GitBranch {...I} /> },
  { route: 'automation/builder', label: 'Rule builder', icon: <Wrench {...I} /> },
  { route: 'automation/notifications', label: 'Notifications', icon: <Bell {...I} /> },
  { route: 'automation/channels', label: 'Channels', icon: <Radio {...I} /> },
  { route: 'automation/schedules', label: 'Schedules', icon: <CalendarClock {...I} /> },
  { route: 'automation/agents', label: 'Agents', icon: <Bot {...I} /> },
];
const Tabs = ({ current, counts }: { current: string; counts?: Record<string, number> }) => {
  const { user } = useApp();
  const items = can(user.role, 'auto.view') ? TABS : TABS.filter((t) => t.route === 'automation/notifications');
  return <TabsNav label="Automation sections" current={current} items={items.map((t) => ({ ...t, count: counts?.[t.route] || undefined }))} primary={5} />;
};
const Strip = () => <DemoBadge note="Automation demo: synthetic rules approved for demo use only. A deterministic engine runs approved rule versions; AI drafts and explains but never approves or executes. Only in-app notifications are configured; email, WhatsApp and push are not configured and SMS is a sandbox. Nothing is sent outside this demo." />;
const St = ({ s }: { s: string }) => <span className={`badge ${['Succeeded', 'Active', 'Approved', 'Resolved', 'Configured', 'Delivered (in-app)', 'Delivered (sandbox)'].includes(s) ? 'st-Available' : ['Skipped', 'Cancelled', 'Superseded', 'Disabled', 'Archived', 'Not configured'].includes(s) ? 'tel-na' : ['Awaiting approval', 'Pending', 'In Review', 'Draft', 'Paused', 'Open', 'Manual review', 'Sandbox', 'Partially succeeded'].includes(s) ? 'sev-Medium' : 'sev-High'}`}>{s}</span>;
const RunLink = ({ id }: { id: string }) => <a className="chip ref" href={`#automation/run/${id}`}>{id}</a>;
const useErr = () => { const { toast } = useApp(); return (fn: () => unknown, ok?: string) => { try { fn(); if (ok) toast('ok', ok); } catch (e) { toast('err', toActionError(e).message); } }; };
const ruleName = (db: ReturnType<typeof useDb>, id: string, v?: number) => db.autoRules.find((r) => r.id === id && (v === undefined || r.version === v))?.name ?? id;

function Command() {
  const db = useDb(); const { user } = useApp(); const err = useErr();
  const runs = db.ruleRuns.filter((r) => runVisible(db, user, r.siteId));
  const by = (s: string) => runs.filter((r) => r.state === s).length;
  const apr = db.approvals.filter((a) => a.status === 'Pending' && runVisible(db, user, a.siteId));
  const exc = db.autoExceptions.filter((x) => x.state !== 'Resolved' && runVisible(db, user, x.siteId));
  const admin = can(user.role, 'auto.admin');
  const sim = (k: 'report' | 'ingest') => err(() => ingestEvent(user, k === 'report'
    ? { source: 'portal-gateway-mock', externalId: `PG-${Date.now().toString(36)}`, type: 'customer.report_received', siteId: 'S-A', payload: { requestType: 'Equipment issue', customerId: 'C-01' } }
    : { source: 'fleet-gateway-mock', externalId: `ING-${Date.now().toString(36)}`, type: 'ingestion.failed', payload: { connector: 'INT-FLEET', error: 'timeout (simulated)' } }), 'Synthetic event processed. See Runs.');
  return (
    <div className="page eq bd">
      <PageTitle icon={<LayoutDashboard size={20} strokeWidth={1.5} />} title="Automation command center" sub={`${db.autoRules.filter((r) => r.state === 'Active').length} active rule versions · ${runs.length} recorded runs in scope`} />
      <Tabs current="automation" counts={{ 'automation/approvals': apr.length, 'automation/exceptions': exc.length }} />
      <Strip />
      <section className="kpis eq-kpis" aria-label="Run outcomes">
        {kpi('Succeeded', by('Succeeded'), 'All steps done or safely skipped', '#automation/runs')}
        {kpi('Partial or failed', by('Partially succeeded') + by('Failed'), 'At least one step not done', '#automation/runs')}
        {kpi('Awaiting approval', apr.length, 'Proposals for a person', '#automation/approvals')}
        {kpi('Open exceptions', exc.length, 'Incl. dead-letter', '#automation/exceptions')}
        {kpi('Skipped / cancelled', by('Skipped') + by('Cancelled') + by('Suppressed (loop guard)'), 'Conditions false, paused rule or loop guard', '#automation/runs')}
        {kpi('Queued events', db.triggerEvents.filter((e) => e.status === 'Queued').length, `${db.triggerEvents.filter((e) => e.status === 'Quarantined').length} quarantined`)}
      </section>
      <div className="rp-grid">
        <section className="card" aria-label="Latest runs">
          <h2 className="card-title">Latest runs</h2>
          {runs.length ? <ul className="rp-list">{[...runs].reverse().slice(0, 8).map((r) => <li key={r.id}><RunLink id={r.id} /> <St s={r.state} /> {ruleName(db, r.ruleId, r.ruleVersion)} <span className="faint">· {fmtDateTime(r.startedAt)}</span></li>)}</ul>
            : <p className="faint">No runs yet. Runs start when a new domain event occurs (for example a validated breakdown), a schedule is due, or a synthetic event is sent below. Facts that existed before activation are not replayed.</p>}
        </section>
        <section className="card" aria-label="Event simulator">
          <h2 className="card-title"><FlaskConical size={14} /> Synthetic event simulator</h2>
          <p className="faint" style={{ fontSize: 12 }}>Labelled test events from mock gateways. Each one goes through the same dedupe, rules and audit as real events.</p>
          {admin ? <div style={{ display: 'grid', gap: 6 }}>
            <button className="btn sm" onClick={() => sim('report')}>Send customer report (portal gateway mock, Site A)</button>
            <button className="btn sm" onClick={() => sim('ingest')}>Send fleet ingestion failure (rule AU-08 is paused)</button>
            <button className="btn sm" onClick={() => err(() => runDueSchedules(user), 'Schedules checked.')}>Run due schedules</button>
          </div> : <p className="faint">Automation administrators can send synthetic events.</p>}
        </section>
      </div>
    </div>
  );
}

function Runs() {
  const db = useDb(); const { user } = useApp();
  const [f, setF] = useState('');
  const runs = db.ruleRuns.filter((r) => runVisible(db, user, r.siteId) && (!f || r.state === f));
  const legacy = [...db.automationRuns].reverse().slice(0, 15);
  return (
    <div className="page eq bd">
      <PageTitle icon={<ListTree size={20} strokeWidth={1.5} />} title="Run and step history" sub="Engine runs with per-step status. Built-in module rules (AR-xx) are listed below for continuity." />
      <Tabs current="automation/runs" />
      <Strip />
      <select className="input" style={{ width: 'auto', marginBottom: 8 }} aria-label="Filter by state" value={f} onChange={(e) => setF(e.target.value)}><option value="">All states</option>{['Succeeded', 'Partially succeeded', 'Failed', 'Awaiting approval', 'Skipped', 'Cancelled', 'Manual review', 'Suppressed (loop guard)'].map((s) => <option key={s}>{s}</option>)}</select>
      <div className="tbl-wrap"><table className="tbl"><thead><tr><th>Run</th><th>Rule</th><th>Event</th><th>State</th><th>Steps</th><th>Started</th></tr></thead>
        <tbody>{[...runs].reverse().map((r) => <tr key={r.id}><td><RunLink id={r.id} /></td><td>{r.ruleId} v{r.ruleVersion}</td><td className="mono" style={{ fontSize: 11 }}>{r.eventId}</td><td><St s={r.state} /></td><td>{r.steps.map((s) => s.status).join(' · ') || r.reason}</td><td>{fmtDateTime(r.startedAt)}</td></tr>)}
          {!runs.length && <tr><td colSpan={6} className="faint">No runs match.</td></tr>}</tbody></table></div>
      <h2 className="card-title" style={{ marginTop: 14 }}>Built-in module rules (recent)</h2>
      <ul className="rp-list">{legacy.map((r) => <li key={r.id}><span className="mono">{r.id}</span> {r.ruleId} · {db.automationRules.find((x) => x.id === r.ruleId)?.name} <St s={r.outcome === 'Executed' ? 'Succeeded' : r.outcome === 'Skipped (duplicate)' ? 'Skipped' : r.outcome === 'Failed' ? 'Failed' : 'Awaiting approval'} /> <span className="faint">{r.detail}</span></li>)}</ul>
    </div>
  );
}

function RunDetail({ id }: { id: string }) {
  const db = useDb(); const { user } = useApp();
  const r = db.ruleRuns.find((x) => x.id === id);
  if (!r || !runVisible(db, user, r.siteId)) return <div className="page eq bd"><div className="callout warn">Run {id} is not available in your scope.</div></div>;
  const ev = db.triggerEvents.find((e) => e.id === r.eventId);
  return (
    <div className="page eq bd">
      <PageTitle icon={<ListTree size={20} strokeWidth={1.5} />} title={`${r.id} · ${ruleName(db, r.ruleId, r.ruleVersion)}`} sub={<>Rule {r.ruleId} v{r.ruleVersion} · <St s={r.state} /> · correlation {r.correlationId}</>} crumbs={<a href="#automation/runs">Runs</a>} />
      <Strip />
      <section className="card" style={{ marginBottom: 8 }}>
        <h2 className="card-title">Timeline</h2>
        <ol className="rp-list">
          <li><b>Event</b> {ev?.id} {ev?.type} from {ev?.source} ({ev?.externalId}, rev {ev?.revision}){ev?.synthetic ? ' · synthetic' : ''} {ev?.entity && <RefChip r={ev.entity} />}</li>
          {r.conditions.map((c, i) => <li key={i}><b>Condition</b> {c.text} → <St s={c.result === 'true' ? 'Succeeded' : c.result === 'false' ? 'Skipped' : 'Manual review'} /></li>)}
          {r.reason && <li><b>Result</b> {r.reason}</li>}
          {r.steps.map((s) => <li key={s.order}><b>Step {s.order + 1}</b> {ACTION_CATALOG[s.type]?.label ?? s.type} (tier {s.tier}) <St s={s.status} /> · attempts {s.attempts}{s.receipt ? <> · receipt {/^WO-/.test(s.receipt) ? <RefChip r={{ kind: 'workOrder', id: s.receipt }} /> : s.receipt}</> : null}{s.note ? <span className="faint"> · {s.note}</span> : null}{s.error ? <span className="faint"> · {s.errorClass}: {s.error}</span> : null}</li>)}
        </ol>
      </section>
      <div className="rp-grid">
        <section className="card"><h2 className="card-title">Deliveries</h2><ul className="rp-list">{db.deliveries.filter((d) => d.runId === r.id).map((d) => <li key={d.id}>{d.channel}: <St s={d.status} /> <span className="faint">{d.recipient}</span></li>)}</ul></section>
        <section className="card"><h2 className="card-title">Approvals and exceptions</h2><ul className="rp-list">{db.approvals.filter((a) => a.runId === r.id).map((a) => <li key={a.id}>{a.id} <St s={a.status} /> {a.summary}</li>)}{db.autoExceptions.filter((x) => x.runId === r.id).map((x) => <li key={x.id}>{x.id} <St s={x.state} /> {x.errorClass}: {x.detail}</li>)}</ul></section>
      </div>
    </div>
  );
}

function Approvals() {
  const db = useDb(); const { user } = useApp(); const err = useErr();
  const [reason, setReason] = useState<Record<string, string>>({});
  const [confirm, setConfirm] = useState('');
  const rows = db.approvals.filter((a) => runVisible(db, user, a.siteId)).reverse();
  const decide = (id: string, d: 'approve' | 'reject') => { if (!navigator.onLine) return err(() => { throw new Error('You are offline. Decisions need a live connection; nothing was committed.'); }); err(() => decideApproval(user, id, d, reason[id] ?? ''), d === 'approve' ? 'Approved: the domain action was revalidated and committed.' : 'Rejected. Nothing changed.'); setConfirm(''); };
  return (
    <div className="page eq bd">
      <PageTitle icon={<CheckCheck size={20} strokeWidth={1.5} />} title="Approval inbox" sub="Exact proposals from rules. Approving re-previews and revalidates the domain action; release, purchase and permission grants never appear here." />
      <Tabs current="automation/approvals" />
      <Strip />
      {rows.length ? rows.map((a) => {
        const allowed = can(user.role, a.requiredPerm as never);
        return <section key={a.id} className="card" style={{ marginBottom: 8 }}>
          <h2 className="card-title">{a.id} <St s={a.status} /> <span className="faint" style={{ fontSize: 12 }}>run <RunLink id={a.runId} /></span></h2>
          <p>{a.summary}</p>
          <p className="faint" style={{ fontSize: 12 }}>Action {a.proposal.actionType} on {a.proposal.target.kind} {a.proposal.target.id} · needs {a.requiredPerm} · expires {fmtDateTime(a.expiresAt)} · source version {a.targetVersion}</p>
          <pre className="mono" style={{ fontSize: 11, whiteSpace: 'pre-wrap', margin: '4px 0' }}>{JSON.stringify(a.proposal.params, null, 1)}</pre>
          {a.status === 'Pending' ? allowed ? <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
            <input className="input" style={{ flex: 1, minWidth: 180 }} aria-label="Reason" placeholder="Reason (required to reject)" value={reason[a.id] ?? ''} onChange={(e) => setReason({ ...reason, [a.id]: e.target.value })} />
            {confirm === a.id ? <><button className="btn primary sm" onClick={() => decide(a.id, 'approve')}>Confirm approval</button><button className="btn sm" onClick={() => setConfirm('')}>Cancel</button></> : <button className="btn primary sm" onClick={() => setConfirm(a.id)}>Approve…</button>}
            <button className="btn sm danger" disabled={(reason[a.id] ?? '').trim().length < 5} onClick={() => decide(a.id, 'reject')}>Reject</button>
          </div> : <p className="faint">Your role cannot decide this proposal ({a.requiredPerm} required).</p>
            : <p className="faint">{a.decidedBy ? `Decided by ${db.users.find((x) => x.id === a.decidedBy)?.name ?? a.decidedBy} ${a.decidedAt ? fmtDateTime(a.decidedAt) : ''}` : ''}{a.reason ? ` · ${a.reason}` : ''}{a.receipt ? ` · receipt ${a.receipt}` : ''}</p>}
        </section>;
      }) : <p className="faint">No proposals in your scope. Rule AU-06 proposes an investigation when a new High intelligence signal appears.</p>}
    </div>
  );
}

function Exceptions() {
  const db = useDb(); const { user } = useApp(); const err = useErr();
  const [reason, setReason] = useState<Record<string, string>>({});
  const rows = db.autoExceptions.filter((x) => runVisible(db, user, x.siteId)).reverse();
  return (
    <div className="page eq bd">
      <PageTitle icon={<ShieldAlert size={20} strokeWidth={1.5} />} title="Exceptions and retries" sub="Retry reuses the original key and revalidates; unknown outcomes are reconciled by provider status, never resent blindly." />
      <Tabs current="automation/exceptions" />
      <Strip />
      {rows.length ? <div className="tbl-wrap"><table className="tbl"><thead><tr><th>Exception</th><th>Class</th><th>Run / step</th><th>Detail</th><th>Owner</th><th>State</th><th /></tr></thead>
        <tbody>{rows.map((x) => <tr key={x.id}><td>{x.id}</td><td>{x.errorClass}</td><td>{x.runId !== '—' ? <RunLink id={x.runId} /> : '—'} {x.stepOrder >= 0 ? `#${x.stepOrder + 1}` : ''}</td><td style={{ maxWidth: 340 }}>{x.detail}{x.resolution ? <div className="faint">{x.resolution}</div> : null}</td><td>{x.ownerRole}</td><td><St s={x.state} /></td>
          <td>{x.state !== 'Resolved' && (can(user.role, 'auto.admin') || user.role === x.ownerRole) && <div style={{ display: 'grid', gap: 4, minWidth: 160 }}>
            <input className="input" aria-label={`Reason for ${x.id}`} placeholder="Reason" value={reason[x.id] ?? ''} onChange={(e) => setReason({ ...reason, [x.id]: e.target.value })} />
            {x.errorClass === 'unknown' ? <button className="btn sm" onClick={() => err(() => resolveException(user, x.id, 'reconcile', reason[x.id] ?? ''), 'Reconciled by provider status.')}>Check provider status</button>
              : !['conflict'].includes(x.errorClass) && x.state === 'Open' || x.errorClass === 'transient' ? <button className="btn sm" onClick={() => err(() => resolveException(user, x.id, 'retry', reason[x.id] ?? ''), 'Retried with the original key.')}>Retry</button> : null}
            {x.state !== 'Dead-letter' && <button className="btn sm danger" onClick={() => err(() => resolveException(user, x.id, 'dead_letter', reason[x.id] ?? ''), 'Moved to dead-letter.')}>Dead-letter</button>}
          </div>}</td></tr>)}</tbody></table></div> : <p className="faint">No exceptions.</p>}
    </div>
  );
}

function Rules() {
  const db = useDb(); const { user, requestAction } = useApp();
  const [reason, setReason] = useState('');
  const ids = [...new Set(db.autoRules.map((r) => r.id))];
  const act = (key: string, op: string) => requestAction({ title: `${op[0].toUpperCase()}${op.slice(1)} ${key}`, input: { actionType: 'auto_rule', target: { kind: 'autoRule', id: key }, params: { op, reason } } });
  return (
    <div className="page eq bd">
      <PageTitle icon={<GitBranch size={20} strokeWidth={1.5} />} title="Rule library and version review" sub="Each change is a new version. A version is active only after a domain owner other than its author approves it." />
      <Tabs current="automation/rules" />
      <Strip />
      {can(user.role, 'auto.admin') && <input className="input" style={{ marginBottom: 8 }} aria-label="Reason for pause or disable" placeholder="Reason (required to pause, resume or disable)" value={reason} onChange={(e) => setReason(e.target.value)} />}
      {ids.map((id) => {
        const vs = db.autoRules.filter((r) => r.id === id).sort((a, b) => b.version - a.version);
        return <section key={id} className="card" style={{ marginBottom: 8 }}>
          <h2 className="card-title">{vs[0].name} <span className="faint">({id} · {EVENT_CATALOG[vs[0].trigger]?.label})</span></h2>
          {vs.map((r) => { const last = [...db.ruleRuns].reverse().find((x) => x.ruleId === r.id && x.ruleVersion === r.version); const errs = validateRule(r);
            return <div key={r.version} style={{ borderTop: '1px solid var(--line, #e7dfd2)', padding: '6px 0' }}>
              <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}><b>v{r.version}</b> <St s={r.state} /> <span className="faint">owner {r.owner ?? '—'} · drafted {r.draftedBy}{r.approvedBy ? ` · approved ${r.approvedBy}` : ''} · last run {last ? last.state : 'none'}</span></div>
              <div style={{ fontSize: 13 }}>If {r.conditions.length ? r.conditions.map(condText).join(r.match === 'all' ? ' and ' : ' or ') : 'always'} (unknown → {r.unknownBranch ?? 'not set'}): {r.steps.map((s) => `${ACTION_CATALOG[s.type]?.label ?? s.type}${s.toRole ? ` → ${s.toRole}` : ''}${s.channel ? ` via ${s.channel}` : ''}`).join('; ')} · scope {r.scope === 'ALL' ? 'all sites' : r.scope.join(', ')} · cooldown {r.cooldownMinutes} min · max {r.maxAttempts} attempts{r.schedule ? ` · daily ${r.schedule.time} Riyadh` : ''}</div>
              {errs.length ? <div className="faint" style={{ fontSize: 12 }}>Validation: {errs.join(' ')}</div> : null}
              <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap', marginTop: 4 }}>
                {r.state === 'Draft' && can(user.role, 'auto.admin') && <button className="btn sm" onClick={() => act(`${id}@${r.version}`, 'submit')}>Submit for review…</button>}
                {r.state === 'In Review' && can(user.role, 'auto.approve') && <button className="btn sm primary" onClick={() => act(`${id}@${r.version}`, 'approve')}>Approve and activate…</button>}
                {r.state === 'Active' && can(user.role, 'auto.admin') && <button className="btn sm" disabled={reason.trim().length < 5} onClick={() => act(`${id}@${r.version}`, 'pause')}>Pause…</button>}
                {r.state === 'Paused' && can(user.role, 'auto.admin') && <button className="btn sm" disabled={reason.trim().length < 5} onClick={() => act(`${id}@${r.version}`, 'resume')}>Resume…</button>}
                {['Active', 'Paused', 'Draft', 'In Review'].includes(r.state) && can(user.role, 'auto.admin') && <button className="btn sm danger" disabled={reason.trim().length < 5} onClick={() => act(`${id}@${r.version}`, 'disable')}>Disable…</button>}
                {r.state === 'Active' && can(user.role, 'auto.admin') && <a className="btn sm" href={`#automation/builder?from=${id}@${r.version}`}>New version…</a>}
              </div>
            </div>; })}
        </section>;
      })}
    </div>
  );
}

const ROLES_OPT: RoleId[] = ['supervisor', 'maint_manager', 'ops_manager', 'planner', 'storekeeper', 'quality', 'admin'];
function Builder({ from }: { from?: string }) {
  const db = useDb(); const { user, requestAction } = useApp();
  const base = from ? db.autoRules.find((r) => `${r.id}@${r.version}` === from) : undefined;
  const [text, setText] = useState('');
  const [spec, setSpec] = useState<Partial<AutoRuleVersion>>(() => base ? structuredClone(base) : { name: '', trigger: 'incident.validated', scope: 'ALL', match: 'all', conditions: [], unknownBranch: 'manual_review', steps: [{ type: 'notify_internal', toRole: 'supervisor' }], owner: 'maint_manager', cooldownMinutes: 60, maxAttempts: 3 });
  const [refusal, setRefusal] = useState('');
  const [entity, setEntity] = useState('');
  const trig = spec.trigger as AutoEventType;
  const errs = validateRule({ conditions: [], steps: [], scope: 'ALL', ...spec } as AutoRuleVersion);
  const dr = entity || trig === 'schedule.tick' ? dryRun(db, { conditions: [], steps: [], match: 'all', scope: 'ALL', ...spec } as AutoRuleVersion, { entity: entity ? { kind: trig === 'incident.validated' ? 'fault' : trig === 'pm.overdue' ? 'pmInstance' : trig === 'signal.created' ? 'intelSignal' : trig === 'parts.shortage' ? 'partRequest' : trig === 'job.submitted' ? 'workOrder' : trig === 'commitment.at_risk' ? 'commitment' : 'asset', id: entity.trim().toUpperCase() } : undefined }) : undefined;
  const setStep = (i: number, s: Partial<AutoStep>) => setSpec({ ...spec, steps: (spec.steps ?? []).map((x, j) => (j === i ? { ...x, ...s } : x)) });
  if (!can(user.role, 'auto.admin')) return <div className="page eq bd"><Tabs current="automation/builder" /><div className="callout warn">Rule drafting is for automation administrators.</div></div>;
  const fromText = () => { const r = draftRuleFromText(text); if (r.refused) { setRefusal(`${r.refused} ${r.suggestion ?? ''}`); return; } setRefusal(''); setSpec({ ...spec, ...r.spec }); };
  const save = () => requestAction({ title: base ? `Draft new version of ${base.id}` : 'Save rule draft', input: { actionType: 'auto_rule', target: base ? { kind: 'autoRule', id: from! } : { kind: 'new', id: 'autoRule' } as never, params: { op: 'draft', spec: { name: spec.name, module: spec.module ?? EVENT_CATALOG[trig].module, trigger: trig, scope: spec.scope, match: spec.match, conditions: spec.conditions, unknownBranch: spec.unknownBranch, steps: spec.steps, owner: spec.owner, cooldownMinutes: spec.cooldownMinutes, maxAttempts: spec.maxAttempts, schedule: spec.schedule } } } });
  return (
    <div className="page eq bd">
      <PageTitle icon={<Wrench size={20} strokeWidth={1.5} />} title={base ? `New version of ${base.id}` : 'Rule builder'} sub="Typed trigger, conditions, unknown branch, actions and owner. Drafts are inactive until reviewed and approved." />
      <Tabs current="automation/builder" />
      <Strip />
      <section className="card" style={{ marginBottom: 8 }}>
        <h2 className="card-title"><Bot size={14} /> Describe it (assistant drafts, you decide)</h2>
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}><input className="input" style={{ flex: 1, minWidth: 220 }} aria-label="Describe the rule" placeholder="When a breakdown is validated, draft a work order and alert the supervisor" value={text} onChange={(e) => setText(e.target.value)} /><button className="btn sm" disabled={text.trim().length < 8} onClick={fromText}>Draft from text</button></div>
        {refusal && <div className="callout warn" style={{ marginTop: 6 }}>Refused: {refusal}</div>}
      </section>
      <div className="rp-grid">
        <section className="card" aria-label="Specification">
          <h2 className="card-title">Specification</h2>
          <div style={{ display: 'grid', gap: 6 }}>
            <label>Name <input className="input" value={spec.name ?? ''} onChange={(e) => setSpec({ ...spec, name: e.target.value })} /></label>
            <label>Trigger <select className="input" value={trig} onChange={(e) => setSpec({ ...spec, trigger: e.target.value as AutoEventType, conditions: [] })}>{Object.entries(EVENT_CATALOG).filter(([k]) => k !== 'notification.created').map(([k, v]) => <option key={k} value={k}>{v.label}</option>)}</select></label>
            {trig === 'schedule.tick' && <label>Daily time (Asia/Riyadh) <input className="input" value={spec.schedule?.time ?? ''} placeholder="08:00" onChange={(e) => setSpec({ ...spec, schedule: { time: e.target.value, tz: 'Asia/Riyadh' } })} /></label>}
            <div className="section-l">Conditions ({spec.match === 'any' ? 'any' : 'all'} must hold)</div>
            {(spec.conditions ?? []).map((c, i) => <div key={i} style={{ display: 'flex', gap: 4 }}><span className="chip">{condText(c)}</span><button className="btn sm" onClick={() => setSpec({ ...spec, conditions: spec.conditions!.filter((_, j) => j !== i) })}>Remove</button></div>)}
            <CondAdder fields={EVENT_CATALOG[trig].fields} onAdd={(c) => setSpec({ ...spec, conditions: [...(spec.conditions ?? []), c] })} />
            <label>When a value is unknown <select className="input" value={spec.unknownBranch ?? ''} onChange={(e) => setSpec({ ...spec, unknownBranch: (e.target.value || undefined) as AutoRuleVersion['unknownBranch'] })}><option value="">Choose…</option><option value="skip">Skip (record why)</option><option value="manual_review">Route to owner for manual review</option></select></label>
            <div className="section-l">Actions (allowlist)</div>
            {(spec.steps ?? []).map((s, i) => <div key={i} style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
              <select className="input" style={{ width: 'auto' }} aria-label={`Action ${i + 1}`} value={s.type} onChange={(e) => setStep(i, { type: e.target.value })}>{Object.entries(ACTION_CATALOG).map(([k, v]) => <option key={k} value={k}>{v.tier} · {v.label}</option>)}{Object.keys(PROHIBITED).map((k) => <option key={k} value={k}>E · {k} (prohibited)</option>)}</select>
              {['notify_internal', 'summary_notice'].includes(s.type) && <select className="input" style={{ width: 'auto' }} aria-label="Recipient role" value={s.toRole ?? ''} onChange={(e) => setStep(i, { toRole: e.target.value as RoleId })}><option value="">Role…</option>{ROLES_OPT.map((r) => <option key={r}>{r}</option>)}</select>}
              {s.type === 'notify_external' && <select className="input" style={{ width: 'auto' }} aria-label="Channel" value={s.channel ?? ''} onChange={(e) => setStep(i, { channel: e.target.value as AutoStep['channel'] })}><option value="">Channel…</option>{db.channels.map((c) => <option key={c.channel} value={c.channel}>{c.channel} ({c.state})</option>)}</select>}
              <button className="btn sm" onClick={() => setSpec({ ...spec, steps: spec.steps!.filter((_, j) => j !== i) })}>Remove</button>
            </div>)}
            <button className="btn sm" onClick={() => setSpec({ ...spec, steps: [...(spec.steps ?? []), { type: 'notify_internal', toRole: 'supervisor' }] })}>Add action</button>
            <label>Owner role <select className="input" value={spec.owner ?? ''} onChange={(e) => setSpec({ ...spec, owner: (e.target.value || undefined) as RoleId })}><option value="">Choose…</option>{ROLES_OPT.map((r) => <option key={r}>{r}</option>)}</select></label>
            <label>Cooldown (minutes) <input className="input" type="number" value={spec.cooldownMinutes ?? 60} onChange={(e) => setSpec({ ...spec, cooldownMinutes: Number(e.target.value) })} /></label>
          </div>
        </section>
        <section className="card" aria-label="Validation and dry run">
          <h2 className="card-title">Validation</h2>
          {errs.length ? <ul className="rp-list">{errs.map((e) => <li key={e} className="faint">{e}</li>)}</ul> : <p>Ready for review.</p>}
          <h2 className="card-title" style={{ marginTop: 10 }}>Dry run (no side effects)</h2>
          {trig !== 'schedule.tick' && <input className="input" aria-label="Sample record id" placeholder="Sample record id, e.g. F-101, PMI-GPU-018-O, SIG-001" value={entity} onChange={(e) => setEntity(e.target.value)} />}
          {dr && <ul className="rp-list" style={{ marginTop: 6 }}><li>Result: <b>{dr.result}</b></li>{dr.conditions.map((c, i) => <li key={i}>{c.text} → {c.result}</li>)}{dr.wouldDo.map((w) => <li key={w}>{w}</li>)}<li className="faint">Side effects: none</li></ul>}
          <button className="btn primary" style={{ marginTop: 8 }} onClick={save}>Save as draft…</button>
          <p className="faint" style={{ fontSize: 12 }}>Then submit it in Rules; a domain owner who did not draft it approves activation.</p>
        </section>
      </div>
    </div>
  );
}
function CondAdder({ fields, onAdd }: { fields: string[]; onAdd: (c: { field: string; op: 'eq' | 'neq' | 'gte' | 'lte' | 'is_true' | 'is_false'; value?: string | number }) => void }) {
  const [f, setF] = useState(fields[0]); const [op, setOp] = useState<'eq' | 'neq' | 'gte' | 'lte' | 'is_true' | 'is_false'>('eq'); const [v, setV] = useState('');
  return <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
    <select className="input" style={{ width: 'auto' }} aria-label="Field" value={f} onChange={(e) => setF(e.target.value)}>{fields.map((x) => <option key={x}>{x}</option>)}</select>
    <select className="input" style={{ width: 'auto' }} aria-label="Operator" value={op} onChange={(e) => setOp(e.target.value as typeof op)}>{['eq', 'neq', 'gte', 'lte', 'is_true', 'is_false'].map((x) => <option key={x}>{x}</option>)}</select>
    {!op.startsWith('is_') && <input className="input" style={{ width: 120 }} aria-label="Value" value={v} onChange={(e) => setV(e.target.value)} />}
    <button className="btn sm" onClick={() => onAdd({ field: f ?? fields[0], op, value: op.startsWith('is_') ? undefined : ['gte', 'lte'].includes(op) ? Number(v) : v })}>Add condition</button>
  </div>;
}

function Notifications() {
  const db = useDb(); const { user } = useApp(); const err = useErr();
  const mine = [...notificationsFor(db, user)].reverse();
  const muted = db.notificationPrefs.find((p) => p.userId === user.id)?.muted ?? [];
  const ruleIds = [...new Set(db.autoRules.filter((r) => r.steps.some((s) => s.toRole === user.role)).map((r) => r.id))];
  return (
    <div className="page eq bd">
      <PageTitle icon={<Bell size={20} strokeWidth={1.5} />} title="Notifications" sub={`${mine.filter((n) => !n.read).length} unread · reading or acknowledging never completes the source work`} />
      <Tabs current="automation/notifications" />
      <Strip />
      <div className="rp-grid">
        <section className="card" aria-label="Inbox">
          <h2 className="card-title">Inbox</h2>
          {mine.length ? <ul className="rp-list">{mine.slice(0, 40).map((n) => <li key={n.id} style={{ opacity: n.read ? 0.75 : 1 }}>
            <span className={`badge ${n.severity === 'critical' ? 'sev-High' : n.severity === 'warning' ? 'sev-Medium' : 'tel-na'}`}>{n.severity}</span> <b>{n.title}</b> <span className="faint">{fmtDateTime(n.at)}{n.ruleId ? ` · ${n.ruleId}` : ''}</span>
            <div style={{ fontSize: 13 }}>{n.body}</div>
            <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>{n.link && <RefChip r={n.link} />}{n.ackedAt ? <span className="faint">Acknowledged {fmtDateTime(n.ackedAt)}</span> : <button className="btn sm" onClick={() => err(() => ackNotification(user, n.id))}>Acknowledge</button>}</div>
          </li>)}</ul> : <p className="faint">No notifications for your role and scope.</p>}
        </section>
        <section className="card" aria-label="Preferences">
          <h2 className="card-title">Preferences</h2>
          <p className="faint" style={{ fontSize: 12 }}>Mute non-urgent rule notifications for yourself. Owners still see exceptions.</p>
          {ruleIds.length ? <ul className="rp-list">{ruleIds.map((id) => <li key={id}><label><input type="checkbox" checked={!muted.includes(id)} onChange={(e) => setMuted(user, id, !e.target.checked)} /> {id} · {ruleName(db, id)}</label></li>)}</ul> : <p className="faint">No rules notify your role.</p>}
        </section>
      </div>
    </div>
  );
}

function Channels() {
  const db = useDb();
  return (
    <div className="page eq bd">
      <PageTitle icon={<Radio size={20} strokeWidth={1.5} />} title="Channels and templates" sub="Only configured channels can deliver. Credentials would be held by M18; none are stored in this demo." />
      <Tabs current="automation/channels" />
      <Strip />
      <div className="tbl-wrap"><table className="tbl"><thead><tr><th>Channel</th><th>State</th><th>Note</th><th>Attempts</th></tr></thead>
        <tbody>{db.channels.map((c) => <tr key={c.channel}><td>{c.channel}</td><td><St s={c.state} /></td><td>{c.note}</td><td>{db.deliveries.filter((d) => d.channel === c.channel).length}</td></tr>)}</tbody></table></div>
      <h2 className="card-title" style={{ marginTop: 12 }}>Templates in use</h2>
      <ul className="rp-list">{db.autoRules.filter((r) => r.state === 'Active').flatMap((r) => r.steps.filter((s) => s.template).map((s, i) => <li key={`${r.id}${i}`}><b>{r.id}</b> {s.channel ?? 'In-app'} → {s.toRole ?? 'customer contact'}: “{s.template}”</li>))}</ul>
    </div>
  );
}

function Schedules() {
  const db = useDb(); const { user } = useApp(); const err = useErr();
  const rows = db.autoRules.filter((r) => r.trigger === 'schedule.tick' && ['Active', 'Paused'].includes(r.state));
  return (
    <div className="page eq bd">
      <PageTitle icon={<CalendarClock size={20} strokeWidth={1.5} />} title="Schedules" sub="Asia/Riyadh calendar. One run per rule version and day; a replay returns the earlier run." />
      <Tabs current="automation/schedules" />
      <Strip />
      {rows.map((r) => { const p = schedulePeriod(r); const done = db.triggerEvents.find((e) => e.source === 'scheduler' && e.externalId === p.key); const runs = db.ruleRuns.filter((x) => x.ruleId === r.id).reverse();
        return <section key={r.id} className="card" style={{ marginBottom: 8 }}>
          <h2 className="card-title">{r.name} <St s={r.state} /></h2>
          <p style={{ fontSize: 13 }}>Daily {r.schedule?.time} Riyadh · period {p.key} · {p.due ? (done ? 'ran today' : 'due now') : 'not yet due today'} · recipients {r.steps.map((s) => s.toRole).join(', ')}</p>
          {can(user.role, 'auto.admin') && <button className="btn sm" disabled={!!done || r.state !== 'Active'} onClick={() => err(() => runDueSchedules(user, { ruleId: r.id }), 'Schedule run recorded.')}>{done ? 'Already ran for this period' : 'Run due period now'}</button>}
          <ul className="rp-list" style={{ marginTop: 6 }}>{runs.slice(0, 5).map((x) => <li key={x.id}><RunLink id={x.id} /> <St s={x.state} /> {fmtDateTime(x.startedAt)}</li>)}</ul>
        </section>; })}
    </div>
  );
}

function Agents() {
  const db = useDb();
  const tools = toolCatalog();
  const profile: Partial<Record<AgentId, string[]>> = { automation: tools.filter((t) => /automation|rule|run|step|approval|notification|exception|workflow|dry_run|retry/.test(t.name)).map((t) => t.name), equipment_intel: tools.filter((t) => /signal|telemetry|intelligence|forecast|model_eval|data_quality|investigation/.test(t.name)).map((t) => t.name) };
  return (
    <div className="page eq bd">
      <PageTitle icon={<Bot size={20} strokeWidth={1.5} />} title="Agent profiles and monitor" sub={`AI mode: ${db.aiConfig?.mode ?? 'Deterministic demo'}. If AI is disabled, rules keep running; only draft enrichment and explanations stop.`} />
      <Tabs current="automation/agents" />
      <Strip />
      <div className="tbl-wrap"><table className="tbl"><thead><tr><th>Agent</th><th>Role and limits</th><th>Tools (bounded registry)</th><th>Calls logged</th></tr></thead>
        <tbody>{(Object.keys(AGENTS) as AgentId[]).map((id) => <tr key={id}><td>{AGENTS[id].name}</td><td style={{ maxWidth: 360 }}>{AGENTS[id].role}</td><td style={{ fontSize: 12 }}>{(profile[id] ?? []).join(', ') || 'Shared read tools by permission'}</td><td>{db.mcpLog.filter((m) => m.agent === id).length}</td></tr>)}</tbody></table></div>
      <p className="faint" style={{ fontSize: 12, marginTop: 8 }}>No agent can approve, activate rules, send external messages or call unrestricted tools. Commit-mode tools are refused for human-only actions.</p>
    </div>
  );
}

/** M16 router. Roles without automation access see only their notifications. */
export function AutomationPage({ sub }: { sub: string }) {
  const { user } = useApp();
  const [path, qs = ''] = sub.split('?');
  const [, a = '', b = ''] = path.split('/');
  if (user.role === 'customer') return <div className="page eq bd"><div className="callout warn">Customer notifications are in the Customer Portal.</div></div>;
  if (!can(user.role, 'auto.view') || a === 'notifications') return <Notifications />;
  if (a === 'approvals') return <Approvals />;
  if (a === 'runs') return <Runs />;
  if (a === 'run' && b) return <RunDetail id={b} />;
  if (a === 'exceptions') return <Exceptions />;
  if (a === 'rules') return <Rules />;
  if (a === 'builder') return <Builder key={qs} from={new URLSearchParams(qs).get('from') ?? undefined} />;
  if (a === 'channels') return <Channels />;
  if (a === 'schedules') return <Schedules />;
  if (a === 'agents') return <Agents />;
  return <Command />;
}
