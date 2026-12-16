/** Secondary M01 routes: full queue, expanded briefing, activity and audit, demo settings, technician view. */
import { AlertTriangle, LayoutDashboard, FlaskConical, RefreshCw, RotateCcw } from 'lucide-react';
import { useState } from 'react';
import { PageTitle } from './equipment/common';
import { generateBriefing, latestBriefing } from '../../ai/agents';
import { activeProvider, PLANNED_PROVIDER } from '../../ai/llm';
import { toolCatalog } from '../../ai/mcp';
import { store } from '../../data/store';
import { fmtDateTime } from '../../domain/clock';
import { can, ROLES } from '../../domain/rbac';
import { ActionError } from '../../services/errors';
import { detectExceptions } from '../../services/exceptions';
import { advanceClock, attemptRelease, demoFleetEvents, ingestFleetEvent, resetDemo, setFailNext, setGatewayOutage } from '../../services/operations';
import { useApp, useDb } from '../app-state';
import { BriefingBody, CopilotView } from '../components/Overlays';
import { Empty, RefChip, SimTag, WOBadge } from '../components/primitives';
import { ActionQueue, ActivityFeed } from './CommandCenter';

export function QueuePage() {
  const db = useDb();
  const { scope } = useApp();
  return <div className="page"><PageHead over="Command Center · full priority queue" title="Priority action queue" /><ActionQueue items={detectExceptions(db, scope)} /></div>;
}

export function BriefingPage() {
  const db = useDb();
  const { scope, user, toast } = useApp();
  const b = latestBriefing(db, scope);
  const hist = [...db.briefings].reverse().filter((x) => x.scopeKey === b?.scopeKey).slice(0, 8);
  const [sel, setSel] = useState<string | null>(null);
  const shown = sel ?? b?.id;
  return (
    <div className="page">
      <PageHead over="Command Center · AI daily briefing" title="Expanded briefing" />
      <div className="card-h">
        <button className="btn primary" disabled={!can(user.role, 'briefing.generate')} onClick={() => { const r = generateBriefing(user, scope); if ('error' in r) toast('err', r.error); else { setSel(null); toast('ok', `Briefing ${r.id} generated from current records.`); } }}><RefreshCw size={14} />Regenerate for current filters</button>
        <span className="faint" style={{ fontSize: 12 }}>Each regeneration records its source snapshot (data version) and MCP calls.</span>
      </div>
      {!shown ? <Empty>No briefing yet for this scope. Open the Command Center or regenerate.</Empty> : (
        <div className="grid">
          <div className="span-8 card"><BriefingBody id={shown} /></div>
          <div className="span-4 card"><h3>History (this scope)</h3>{hist.map((h) => <button key={h.id} className={`mrow ${h.id === shown ? 'sel' : ''}`} onClick={() => setSel(h.id)}><span className="mono">{h.id}</span><span>{fmtDateTime(h.generatedAt)}</span><span>data v{h.dataVersion}</span><span>{h.generatedBy === 'User request' ? 'request' : 'AR-01'}</span><span /></button>)}</div>
        </div>
      )}
    </div>
  );
}

export function ActivityPage() {
  const db = useDb();
  const { openDrawer } = useApp();
  const [tab, setTab] = useState<'events' | 'audit' | 'mcp' | 'runs'>('events');
  return (
    <div className="page">
      <PageHead over="Command Center · operational activity" title="Activity, audit and agent traces" />
      <div className="seg" role="tablist">{(['events', 'audit', 'mcp', 'runs'] as const).map((t) => <button key={t} role="tab" aria-pressed={tab === t} onClick={() => setTab(t)}>{{ events: 'Events', audit: `Audit log (${db.audit.length})`, mcp: `MCP calls (${db.mcpLog.length})`, runs: `Automation runs (${db.automationRuns.length})` }[t]}</button>)}</div>
      {tab === 'events' && <ActivityFeed db={db} />}
      {tab === 'audit' && (
        <div className="card tbl-wrap"><table className="tbl">
          <thead><tr><th>ID</th><th>Time</th><th>Actor</th><th>Via</th><th>Action</th><th>Target</th><th>Before → after</th><th>Outcome</th><th>Detail</th></tr></thead>
          <tbody>{[...db.audit].reverse().slice(0, 300).map((a) => (
            <tr key={a.id}><td className="mono">{a.id}</td><td className="mono">{fmtDateTime(a.at)}</td><td>{a.actorUserId === 'SYSTEM' ? 'Automation' : db.users.find((u) => u.id === a.actorUserId)?.name}<div className="faint" style={{ fontSize: 11 }}>{ROLES[a.actorRole]?.label}{a.agent ? ` · ${a.agent} agent` : ''}</div></td>
              <td>{a.via}</td><td>{a.action}</td>
              <td>{['workOrder', 'asset', 'fault', 'followUp', 'proposal'].includes(a.entity) ? <RefChip r={{ kind: a.entity as 'workOrder', id: a.entityId }} /> : <span className="mono">{a.entityId}</span>}</td>
              <td className="mono">{a.before || a.after ? `${a.before ?? '—'} → ${a.after ?? '—'}` : '—'}</td>
              <td><span className={`badge ${a.outcome === 'success' || !a.outcome ? 'st-Available' : 'sev-Critical'}`}>{a.outcome ?? 'success'}</span></td><td className="muted">{a.detail}</td></tr>))}</tbody>
        </table></div>
      )}
      {tab === 'mcp' && (
        <div className="card tbl-wrap">{db.mcpLog.length === 0 ? <Empty>No MCP calls yet. Generate a briefing or ask the Copilot.</Empty> : <table className="tbl">
          <thead><tr><th>ID</th><th>Time</th><th>Tool</th><th>Mode</th><th>Caller</th><th>Agent</th><th>Outcome</th><th>Summary</th></tr></thead>
          <tbody>{[...db.mcpLog].reverse().slice(0, 300).map((c) => (
            <tr key={c.id}><td className="mono">{c.id}</td><td className="mono">{fmtDateTime(c.at)}</td><td className="mono">{c.tool}</td><td>{c.mode === 'draft' ? 'preview' : c.mode}</td><td>{ROLES[c.actorRole].label}</td><td>{c.agent ?? '—'}</td>
              <td><span className={`badge ${c.outcome === 'ok' ? 'st-Available' : 'sev-Critical'}`}>{c.outcome}</span></td><td className="muted">{c.resultSummary}</td></tr>))}</tbody>
        </table>}</div>
      )}
      {tab === 'runs' && (
        <div className="card tbl-wrap"><table className="tbl">
          <thead><tr><th>Run</th><th>Time</th><th>Rule</th><th>Outcome</th><th>Idempotency key</th><th>Detail</th></tr></thead>
          <tbody>{[...db.automationRuns].reverse().map((r) => (
            <tr key={r.id}><td className="mono">{r.id}</td><td className="mono">{fmtDateTime(r.at)}</td><td>{r.ruleId} · {db.automationRules.find((x) => x.id === r.ruleId)?.name}</td>
              <td><span className={`badge ${r.outcome === 'Executed' ? 'st-Available' : r.outcome === 'Failed' ? 'sev-Critical' : 'sev-Low'}`}>{r.outcome}</span></td><td className="mono faint">{r.idempotencyKey}</td><td className="muted">{r.detail}</td></tr>))}</tbody>
        </table></div>
      )}
      <button hidden onClick={() => openDrawer({ type: 'copilot' })} />
    </div>
  );
}

export function CopilotPage() {
  return <div className="page"><PageHead over="AI Copilot · operations scope (full knowledge base arrives in M14)" title="AI Copilot" /><div className="card"><CopilotView /></div></div>;
}

export function DemoSettings() {
  const db = useDb();
  const app = useApp();
  const { user, toast, set } = app;
  const [confirmReset, setConfirmReset] = useState(false);
  const fleet = db.integrations.find((i) => i.id === 'INT-FLEET')!;
  const run = (f: () => void) => { try { f(); } catch (e) { toast('err', e instanceof ActionError ? `${e.code}: ${e.message}` : (e as Error).message); } };
  const replay = (k: 'new' | 'unmapped') => run(() => {
    const ev = demoFleetEvents(store.get());
    const r = ingestFleetEvent(user, k === 'new' ? ev.newAlert : ev.unmapped);
    if (r.outcome === 'recorded') toast('warn', `Fleet alert recorded (${r.telemetryId}): ${r.assetId} set to Breakdown, incident ${r.faultId}, supervisor notified (${r.notificationId}).`);
    else if (r.outcome === 'duplicate') toast('info', `Duplicate event ignored (already ${r.existingId}). No incident, job or notification created.`);
    else toast('err', `Event rejected: ${r.reason}`);
  });
  return (
    <div className="page">
      <PageHead over="Demo settings · clearly simulated controls" title="Demo scenario controls" />
      <div className="callout sim"><FlaskConical size={14} /> These controls exist only in the prototype. They drive scenario events through the same validated services as real actions and are audited.</div>
      <div className="grid">
        <section className="span-6 card">
          <h3>Demo role (not authentication)</h3>
          <select className="select" value={user.id} onChange={(e) => { set({ userId: e.target.value }); app.closeDrawer(); }} aria-label="Demo role">
            {db.users.map((u) => <option key={u.id} value={u.id}>{u.name} · {ROLES[u.role].label} · {u.siteScope === 'all' ? 'all sites' : u.siteScope.join(', ')}</option>)}
          </select>
          <p className="faint" style={{ fontSize: 12 }}>Scope is applied before metrics, AI queries and actions. A cosmetic role switch is not production RBAC.</p>
          <h3>Fleet gateway (simulated)</h3>
          <div className="action-grid">
            <button className="btn" disabled={!can(user.role, 'fleet.replay')} onClick={() => replay('new')}>Send new alert: BTT-107 DRV-310</button>
            <button className="btn" disabled={!can(user.role, 'fleet.replay')} onClick={() => replay('new')}>Replay the same event</button>
            <button className="btn" disabled={!can(user.role, 'fleet.replay')} onClick={() => replay('unmapped')}>Send unmapped event</button>
            <button className="btn" disabled={!can(user.role, 'fleet.replay')} onClick={() => run(() => { setGatewayOutage(user, fleet.health !== 'Down'); toast('info', fleet.health === 'Down' ? 'Gateway restored.' : 'Gateway outage simulated: statuses are now marked as last-known.'); })}>{fleet.health === 'Down' ? 'Restore gateway' : 'Simulate gateway outage'}</button>
          </div>
          <p className="faint" style={{ fontSize: 12 }}>Gateway: {fleet.health}, last sync {fmtDateTime(fleet.lastSyncAt)}. The real ADVEEZ / TCT system is not connected.</p>
        </section>
        <section className="span-6 card">
          <h3>Safeguard tests</h3>
          <div className="action-grid">
            <button className="btn" disabled={!can(user.role, 'demo.reset')} onClick={() => run(() => { setFailNext(user, !db.demoFlags.failNextAction); toast('info', db.demoFlags.failNextAction ? 'Failure injection cleared.' : 'The next confirmed action will fail with a simulated service error.'); })}>{db.demoFlags.failNextAction ? 'Clear failure injection' : 'Make next action fail'}</button>
            <button className="btn" onClick={() => run(() => attemptRelease(user, 'BLT-205'))}>Try to release BLT-205 from M01</button>
            <button className="btn" disabled={!can(user.role, 'demo.reset')} onClick={() => run(() => { advanceClock(user, 1); toast('info', 'Demo clock advanced by 1 hour.'); })}>Advance demo clock 1 hour</button>
          </div>
          <p className="faint" style={{ fontSize: 12 }}>Stale-version conflicts: open any action preview and use "Simulate a concurrent change" before confirming.</p>
          <h3>Reset</h3>
          {!confirmReset ? <button className="btn danger" disabled={!can(user.role, 'demo.reset')} onClick={() => setConfirmReset(true)}><RotateCcw size={14} />Reset demo data…</button> : (
            <div className="callout warn"><AlertTriangle size={14} /> Reset restores the seeded scenario and the 8:00 AM clock. All changes in this browser are discarded.
              <div className="card-h"><button className="btn" onClick={() => setConfirmReset(false)}>Keep my changes</button><button className="btn danger" onClick={() => run(() => { resetDemo(user); app.closeDrawer(); setConfirmReset(false); toast('ok', 'Demo data reset to the seeded scenario (16 Dec 2026, 8:00 AM).'); })}>Confirm reset</button></div></div>
          )}
          <h3>Appearance</h3>
          <div className="seg"><button aria-pressed={app.palette === 'ivory'} onClick={() => set({ palette: 'ivory' })}>Ivory & Champagne</button><button aria-pressed={app.palette === 'obsidian'} onClick={() => set({ palette: 'obsidian' })}>Obsidian & Champagne</button></div>
        </section>
        <section className="span-12 card">
          <h3>AI and MCP configuration</h3>
          <p>Model provider: <b>{activeProvider().label}</b> <SimTag /> · Planned: {PLANNED_PROVIDER.label}. Transport: in-process simulated MCP registry with the M01 tool contracts.</p>
          <div className="tbl-wrap"><table className="tbl"><thead><tr><th>Tool</th><th>Mode</th><th>Input</th><th>Output</th><th>Permission</th></tr></thead>
            <tbody>{toolCatalog().map((t) => <tr key={t.name}><td className="mono">{t.name}</td><td>{t.mode}</td><td className="muted">{t.input}</td><td className="muted">{t.output}</td><td className="mono faint">{t.permission}</td></tr>)}</tbody></table></div>
        </section>
      </div>
    </div>
  );
}

export function TechnicianHome() {
  const db = useDb();
  const { user, openDrawer } = useApp();
  const mine = db.workOrders.filter((w) => w.assignedTechnicianId === user.technicianId && !['Closed', 'Cancelled'].includes(w.status));
  const tech = db.technicians.find((t) => t.id === user.technicianId);
  return (
    <div className="page">
      <PageHead over="My work · technician view (limited)" title={`${mine.length} job${mine.length === 1 ? '' : 's'} assigned to you`} />
      <div className="callout">You see only your own assigned work and its equipment. The general queue, approvals and release are not available to technicians. Job execution is in the <a href="#technicians">Mobile Workspace</a>.</div>
      {mine.length === 0 ? <Empty>No jobs assigned.</Empty> : mine.map((w) => (
        <button key={w.id} className="card job-card" onClick={() => openDrawer({ type: 'record', ref: { kind: 'workOrder', id: w.id } })}>
          <div className="card-h"><b className="mono">{w.id}</b><WOBadge s={w.status} /><span className="sp faint">{w.priority}</span></div>
          <div>{w.title}</div>
          <div className="faint" style={{ fontSize: 12 }}>{w.assetId} · {db.sites.find((s) => s.id === w.siteId)?.name} · {w.estimatedHours} h{w.holdReason ? ` · blocked: ${w.holdReason}` : ''}</div>
        </button>
      ))}
      {tech && <p className="faint" style={{ fontSize: 12 }}>Shift: {tech.shift} · skills {tech.skills.join(', ')}</p>}
    </div>
  );
}

function PageHead({ over, title }: { over: string; title: string }) {
  return <PageTitle icon={<LayoutDashboard size={20} strokeWidth={1.5} />} title={title} sub={over} />;
}
