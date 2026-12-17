/**
 * M17 screens: integration command center, connection registry, identity mapping, field mapping and
 * schema review, source event log, sync runs and freshness, failed events and reconciliation, MCP tool
 * registry and test console, write-back review and the integration assistant with audit. Every count
 * comes from recorded source events and sync runs; the fleet connection is a labelled mock adapter.
 */
import { Activity, Bot, Cable, FileJson, GitCompare, LayoutDashboard, ListChecks, Network, Send, ShieldAlert, Wrench } from 'lucide-react';
import { useState } from 'react';
import { askAssistant } from '../../../ai/copilot';
import { invoke, toolCatalog } from '../../../ai/mcp';
import { fmtDateTime } from '../../../domain/clock';
import { FIELD_RULES, freshness, SCHEMA, sourceVisible } from '../../../domain/integrations';
import { can } from '../../../domain/rbac';
import { toActionError } from '../../../services/errors';
import { decideRecon, mockPages, proposeCommand, reprocessEvent, runSync, setConnectionState, setProviderHealth, setToolEnabled } from '../../../services/integrations';
import { useApp, useDb } from '../../app-state';
import { RefChip } from '../../components/primitives';
import { DemoBadge, PageTitle, TabsNav } from '../equipment/common';
import { kpi } from '../inventory/common';

const I = { size: 14, strokeWidth: 1.6 };
const TABS = [
  { route: 'integrations', label: 'Command center', icon: <LayoutDashboard {...I} /> },
  { route: 'integrations/failed', label: 'Failed events', icon: <ShieldAlert {...I} /> },
  { route: 'integrations/events', label: 'Source events', icon: <FileJson {...I} /> },
  { route: 'integrations/runs', label: 'Sync runs', icon: <Activity {...I} /> },
  { route: 'integrations/connections', label: 'Connections', icon: <Cable {...I} /> },
  { route: 'integrations/mapping', label: 'Identity mapping', icon: <GitCompare {...I} /> },
  { route: 'integrations/fields', label: 'Field mapping', icon: <ListChecks {...I} /> },
  { route: 'integrations/tools', label: 'MCP tools', icon: <Wrench {...I} /> },
  { route: 'integrations/writeback', label: 'Write-back', icon: <Send {...I} /> },
  { route: 'integrations/assistant', label: 'Assistant & audit', icon: <Bot {...I} /> },
];
const Tabs = ({ current, counts }: { current: string; counts?: Record<string, number> }) => <TabsNav label="Integration sections" current={current} items={TABS.map((t) => ({ ...t, count: counts?.[t.route] || undefined }))} primary={5} />;
const Strip = () => <DemoBadge note="Integration demo: the fleet connection is a mock adapter reading synthetic fgw.v1 fixtures. No live ADVEEZ or other vendor connection, endpoint, credential or write-back exists. External data never changes availability, custody, PM or technical release." />;
const St = ({ s }: { s: string }) => <span className={`badge ${['Accepted', 'Fresh', 'Succeeded', 'Active', 'Confirmed', 'Resolved', 'Verified (mock)'].includes(s) ? 'st-Available' : ['Duplicate', 'Observation only', 'Reprocessed', 'Nothing new', 'Not connected', 'Draft', 'Retired', 'Unsupported'].includes(s) ? 'tel-na' : ['Held for review', 'Unmapped', 'Partial (checkpointed)', 'Stale', 'Paused', 'Open', 'Pending review', 'Pending verification', 'No data'].includes(s) ? 'sev-Medium' : 'sev-High'}`}>{s}</span>;
const useErr = () => { const { toast } = useApp(); return (fn: () => unknown, ok?: string) => { try { fn(); if (ok) toast('ok', ok); } catch (e) { toast('err', toActionError(e).message); } }; };
const FAILED = ['Unmapped', 'Quarantined', 'Rejected', 'Held for review', 'Failed'];
const EvLink = ({ id }: { id: string }) => <a className="chip ref" href={`#integrations/event/${id}`}>{id}</a>;

function Command() {
  const db = useDb(); const { user } = useApp(); const err = useErr();
  const evs = db.sourceEvents.filter((e) => sourceVisible(db, user, e.siteId));
  const n = (s: string) => evs.filter((e) => e.status === s).length;
  const fleet = db.integrations.find((i) => i.id === 'INT-FLEET')!;
  const fr = freshness(fleet);
  const open = db.reconCases.filter((r) => r.status === 'Open' && sourceVisible(db, user, r.siteId));
  const last = db.syncRuns.at(-1);
  return (
    <div className="page eq bd">
      <PageTitle icon={<Network size={20} strokeWidth={1.5} />} title="Integration command center" sub={`${db.integrations.filter((c) => c.mode === 'Simulated').length} mock connection · ${db.integrations.filter((c) => c.mode === 'Not connected').length} not connected · ${evs.length} source events in scope`} />
      <Tabs current="integrations" counts={{ 'integrations/failed': open.length }} />
      <Strip />
      <section className="kpis eq-kpis" aria-label="Source outcomes">
        {kpi('Accepted', n('Accepted'), 'Passed mapping and owner validation', '#integrations/events')}
        {kpi('Duplicate (no effect)', n('Duplicate') + db.syncRuns.reduce((t, r) => t + r.counts.duplicate, 0), 'Exact replays returned the original', '#integrations/runs')}
        {kpi('Unmapped', n('Unmapped'), 'Awaiting identity mapping', '#integrations/failed')}
        {kpi('Quarantined / rejected', n('Quarantined') + n('Rejected'), 'Conflict, schema or invalid value', '#integrations/failed')}
        {kpi('Held for review', n('Held for review'), 'Owner service decides', '#integrations/failed')}
        {kpi('Open reconciliation', open.length, 'Cases with an owner', '#integrations/failed')}
      </section>
      <div className="rp-grid">
        <section className="card" aria-label="Fleet connection">
          <h2 className="card-title">{fleet.name} <St s={fr.state} /> <span className="badge tel-na">Mock adapter</span></h2>
          <p style={{ fontSize: 13 }}>{fr.note}</p>
          <ul className="rp-list"><li>Heartbeat {fr.heartbeatH ?? '—'} h ago · last received {fr.receivedH ?? '—'} h · last accepted {fr.acceptedH ?? '—'} h</li>
            <li>Checkpoint page {fleet.cursor ?? 0} of {mockPages(db).length} · provider health {fleet.health}</li>
            <li>Last sync {last ? <>{last.id} <St s={last.status} /> {fmtDateTime(last.finishedAt)}</> : 'none yet'}</li></ul>
          {can(user.role, 'int.admin') && <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 6 }}>
            <button className="btn sm primary" disabled={fleet.state !== 'Active'} onClick={() => err(() => runSync(user, fleet.id), 'Mock sync run recorded. See Sync runs.')}>Run mock sync</button>
            <button className="btn sm" disabled={fleet.state !== 'Active'} onClick={() => err(() => runSync(user, fleet.id, { simulate: 'rate_limit' }), 'Sync with a simulated rate limit recorded.')}>Sync with rate limit</button>
            <button className="btn sm" disabled={fleet.state !== 'Active'} onClick={() => err(() => runSync(user, fleet.id, { simulate: 'outage' }), 'Sync with a simulated outage recorded.')}>Sync with outage</button>
            <button className="btn sm" onClick={() => err(() => setProviderHealth(user, fleet.id, fleet.health === 'Down' ? 'Healthy' : 'Down'))}>{fleet.health === 'Down' ? 'End provider outage' : 'Simulate provider outage'}</button>
          </div>}
        </section>
        <section className="card" aria-label="Other integrations">
          <h2 className="card-title">Other potential integrations</h2>
          <ul className="rp-list">{db.integrations.filter((c) => c.mode === 'Not connected').map((c) => <li key={c.id}><b>{c.name}</b> <St s="Not connected" /> <span className="faint">{c.note}</span></li>)}</ul>
        </section>
      </div>
    </div>
  );
}

function Connections() {
  const db = useDb(); const { user } = useApp(); const err = useErr();
  const [reason, setReason] = useState('');
  return (
    <div className="page eq bd">
      <PageTitle icon={<Cable size={20} strokeWidth={1.5} />} title="Connection registry" sub="Endpoint and credential references only; secret values are never stored or shown. Capabilities stay unverified until discovery and sandbox checks." />
      <Tabs current="integrations/connections" />
      <Strip />
      {can(user.role, 'int.admin') && <input className="input" style={{ marginBottom: 8 }} aria-label="Reason" placeholder="Reason (required to pause, resume or revoke)" value={reason} onChange={(e) => setReason(e.target.value)} />}
      {db.integrations.map((c) => { const fr = freshness(c);
        return <section key={c.id} className="card" style={{ marginBottom: 8 }}>
          <h2 className="card-title">{c.name} <span className="faint">({c.id} · {c.kind})</span> <St s={c.mode === 'Simulated' ? c.state ?? 'Active' : 'Not connected'} /> <St s={fr.state} /></h2>
          <p style={{ fontSize: 13 }}>{c.note}</p>
          <ul className="rp-list" style={{ fontSize: 13 }}>
            <li>Mode: {c.mode === 'Simulated' ? 'Mock adapter' : 'Not connected'} · write-back {c.writeBack ?? 'Disabled'} · schema {c.schemaVersion ?? '—'} · owner {c.ownerRole ?? '—'} · version {c.version ?? 1}</li>
            <li>Endpoint: {c.endpointRef ?? 'not configured'} · credential: {c.credentialRef ? 'secret-store reference (value never shown)' : 'none'}</li>
            {c.syncPolicy && <li>Sync policy: every {c.syncPolicy.cadenceMinutes} min · {c.syncPolicy.pageSize}/page · max {c.syncPolicy.maxRetries} attempts · payload ≤ {c.syncPolicy.maxPayloadBytes} bytes</li>}
            <li>Capabilities: {(c.capabilities ?? []).map((x) => <span key={x.name} style={{ marginRight: 6 }}>{x.name} <St s={x.state} /></span>)}</li>
          </ul>
          {can(user.role, 'int.admin') && c.mode === 'Simulated' && c.state !== 'Revoked' && <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
            {c.state === 'Active' ? <button className="btn sm" disabled={reason.trim().length < 5} onClick={() => err(() => setConnectionState(user, c.id, 'Paused', reason), 'Connection paused.')}>Pause</button> : <button className="btn sm" disabled={reason.trim().length < 5} onClick={() => err(() => setConnectionState(user, c.id, 'Active', reason), 'Connection resumed.')}>Resume</button>}
            <button className="btn sm danger" disabled={reason.trim().length < 5} onClick={() => { if (confirm(`Revoke ${c.name}? Sync and integration tool access stop immediately.`)) err(() => setConnectionState(user, c.id, 'Revoked', reason), 'Connection revoked.'); }}>Revoke…</button>
          </div>}
        </section>; })}
      <section className="card"><h2 className="card-title">Discovery checklist (before any live connection)</h2>
        <ul className="rp-list">{['Vendor API documentation, licence and access for the real fleet system', 'Event IDs, schema, units, cadence and time zone per field', 'Field ownership and source-of-truth policy per record', 'Network allowlist, TLS, secret store, rotation and least privilege', 'Sandbox verification and write-back authority (default disabled)', 'Privacy, retention and residency review for location data'].map((x) => <li key={x}>{x}</li>)}</ul></section>
    </div>
  );
}

function Mapping() {
  const db = useDb(); const { user, requestAction } = useApp();
  const [pick, setPick] = useState<Record<string, string>>({});
  const seeMap = (assetId: string | null) => (assetId ? sourceVisible(db, user, db.assets.find((a) => a.id === assetId)?.siteId) : user.siteScope === 'all');
  const rows = db.mappings.filter((m) => m.status !== 'Confirmed' && m.status !== 'Retired' && seeMap(m.assetId ?? m.candidateAssetId ?? null));
  const recent = db.mappings.filter((m) => m.status === 'Confirmed' && m.mappingVersion > 1 && seeMap(m.assetId));
  const free = db.assets.filter((a) => a.lifecycle === 'Active' && !a.telemetrySourceId && sourceVisible(db, user, a.siteId));
  return (
    <div className="page eq bd">
      <PageTitle icon={<GitCompare size={20} strokeWidth={1.5} />} title="Asset and identity mapping" sub="Unknown source IDs never create assets. Suggestions are advisory; a source/domain owner confirms the exact asset through the governed M02 action." />
      <Tabs current="integrations/mapping" />
      <Strip />
      <div className="tbl-wrap"><table className="tbl"><thead><tr><th>External ID</th><th>Source</th><th>Status</th><th>Evidence</th><th>Suggested</th><th>Confirm as</th></tr></thead>
        <tbody>{rows.map((m) => { const seen = db.sourceEvents.filter((e) => e.externalAssetRef === m.externalId).length;
          return <tr key={m.id}><td className="mono">{m.externalId}</td><td>{m.sourceId}</td><td><St s={m.status} /></td><td style={{ fontSize: 12 }}>{seen} source event(s) · {m.note ?? ''}</td><td>{m.candidateAssetId ?? '—'}</td>
            <td>{can(user.role, 'mapping.confirm') ? <div style={{ display: 'flex', gap: 4 }}><select className="input" style={{ width: 'auto' }} aria-label={`Asset for ${m.externalId}`} value={pick[m.id] ?? m.candidateAssetId ?? ''} onChange={(e) => setPick({ ...pick, [m.id]: e.target.value })}><option value="">Choose…</option>{free.map((a) => <option key={a.id}>{a.id}</option>)}</select>
              <button className="btn sm" disabled={!(pick[m.id] ?? m.candidateAssetId)} onClick={() => requestAction({ title: `Confirm mapping ${m.externalId}`, input: { actionType: 'confirm_mapping', target: { kind: 'mapping', id: m.id }, params: { assetId: pick[m.id] ?? m.candidateAssetId, reason: 'Verified against source record' } } })}>Preview…</button></div> : <span className="faint">Owner confirms</span>}</td></tr>; })}
          {!rows.length && <tr><td colSpan={6} className="faint">No unmapped references.</td></tr>}</tbody></table></div>
      {recent.length > 0 && <><h2 className="card-title" style={{ marginTop: 12 }}>Recently changed (history preserved)</h2><ul className="rp-list">{recent.map((m) => <li key={m.id}>{m.externalId} → {m.assetId} · v{m.mappingVersion} effective {fmtDateTime(m.effectiveFrom)}</li>)}</ul></>}
      <p className="faint" style={{ fontSize: 12, marginTop: 8 }}>After confirming, reprocess the held events from Failed events; they keep their original lineage.</p>
    </div>
  );
}

function Fields() {
  const db = useDb(); const { user } = useApp();
  const sample = mockPages(db).flat().slice(0, 6);
  return (
    <div className="page eq bd">
      <PageTitle icon={<ListChecks size={20} strokeWidth={1.5} />} title="Field mapping and schema review" sub={`Approved schema ${SCHEMA}, field mapping v1. Typed, deterministic transforms; unknown schema versions and enums are quarantined, never interpreted.`} />
      <Tabs current="integrations/fields" />
      <Strip />
      <div className="tbl-wrap"><table className="tbl"><thead><tr><th>Source field</th><th>Canonical field</th><th>Transform</th><th>When missing or invalid</th></tr></thead>
        <tbody>{FIELD_RULES.map((r) => <tr key={r.source}><td className="mono">{r.source}</td><td>{r.canonical}</td><td>{r.transform}</td><td>{r.onMissing}</td></tr>)}</tbody></table></div>
      <p className="faint" style={{ fontSize: 12 }}>No mapping writes availability, release, custody, PM dates or stock directly. Editing rules is a reviewed configuration change (not enabled in this demo).</p>
      <h2 className="card-title" style={{ marginTop: 12 }}>Synthetic payload samples (mock adapter, page 1–2)</h2>
      {user.siteScope === 'all' ? <pre className="mono" style={{ fontSize: 11, whiteSpace: 'pre-wrap' }}>{JSON.stringify(sample.map(({ auth: _a, ...p }) => p), null, 1)}</pre> : <p className="faint">Samples span all sites and are shown to all-site integration staff only.</p>}
    </div>
  );
}

function Events() {
  const db = useDb(); const { user } = useApp();
  const [q, setQ] = useState('');
  const rows = db.sourceEvents.filter((e) => sourceVisible(db, user, e.siteId) && (!q || `${e.id} ${e.externalId} ${e.status} ${e.externalAssetRef} ${e.normalized?.assetId ?? ''}`.toLowerCase().includes(q.toLowerCase()))).reverse();
  return (
    <div className="page eq bd">
      <PageTitle icon={<FileJson size={20} strokeWidth={1.5} />} title="Source event log" sub="Raw payloads are held by reference with a hash; previews are redacted. Event time and receipt time are shown separately." />
      <Tabs current="integrations/events" />
      <Strip />
      <input className="input" style={{ marginBottom: 8 }} aria-label="Search events" placeholder="Search by event id, external id, asset or status" value={q} onChange={(e) => setQ(e.target.value)} />
      <div className="tbl-wrap"><table className="tbl"><thead><tr><th>Event</th><th>External id</th><th>Type</th><th>Asset</th><th>Occurred</th><th>Received</th><th>Status</th><th>Reason</th></tr></thead>
        <tbody>{rows.map((e) => <tr key={e.id}><td><EvLink id={e.id} /></td><td className="mono" style={{ fontSize: 11 }}>{e.externalId} r{e.revision}</td><td>{e.type}</td><td>{e.normalized?.assetId ?? <span className="faint">{e.externalAssetRef ?? '—'}</span>}</td><td>{e.occurredAt ? fmtDateTime(e.occurredAt) : '—'}</td><td>{fmtDateTime(e.receivedAt)}</td><td><St s={e.status} /></td><td style={{ fontSize: 12, maxWidth: 320 }}>{e.reason}</td></tr>)}
          {!rows.length && <tr><td colSpan={8} className="faint">No source events in your scope yet. Administrators run the mock sync from the command center.</td></tr>}</tbody></table></div>
    </div>
  );
}

function EventDetail({ id }: { id: string }) {
  const db = useDb(); const { user } = useApp();
  const e = db.sourceEvents.find((x) => x.id === id);
  if (!e || !sourceVisible(db, user, e.siteId)) return <div className="page eq bd"><div className="callout warn">Source event {id} is not available in your scope.</div></div>;
  const run = e.syncRunId ? db.syncRuns.find((r) => r.id === e.syncRunId) : undefined;
  return (
    <div className="page eq bd">
      <PageTitle icon={<FileJson size={20} strokeWidth={1.5} />} title={`${e.id} · ${e.type} from ${e.source}`} sub={<><St s={e.status} /> · {e.externalId} rev {e.revision} · correlation {e.correlationId}</>} crumbs={<a href="#integrations/events">Source events</a>} />
      <Strip />
      <div className="rp-grid">
        <section className="card"><h2 className="card-title">Provenance</h2><ul className="rp-list">
          <li>Raw reference {e.rawRef} (protected)</li><li>Hash {e.hash}</li><li>Schema {e.schema} · mapping v{e.mappingVersion ?? '—'}</li>
          <li>Occurred {e.occurredAt ? fmtDateTime(e.occurredAt) : '—'} · received {fmtDateTime(e.receivedAt)} · seq {e.sequence ?? '—'}</li>
          {run && <li>Sync run {run.id} ({run.status})</li>}{e.reprocessOf && <li>Reprocess of <EvLink id={e.reprocessOf} /></li>}
          {db.sourceEvents.filter((x) => x.reprocessOf === e.id).map((x) => <li key={x.id}>Reprocessed as <EvLink id={x.id} /></li>)}</ul></section>
        <section className="card"><h2 className="card-title">Normalization and outcome</h2>
          <ol className="rp-list">{(e.normalized?.trace ?? ['No asset resolved; not normalized']).map((t) => <li key={t}>{t}</li>)}</ol>
          <p style={{ fontSize: 13 }}>{e.reason}</p>
          <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>{e.refs.map((r) => <RefChip key={r.id} r={r} />)}</div></section>
      </div>
      <section className="card" style={{ marginTop: 8 }}><h2 className="card-title">Redacted preview</h2><pre className="mono" style={{ fontSize: 11, whiteSpace: 'pre-wrap' }}>{JSON.stringify(e.preview, null, 1)}</pre></section>
    </div>
  );
}

function Runs() {
  const db = useDb();
  const rows = [...db.syncRuns].reverse();
  return (
    <div className="page eq bd">
      <PageTitle icon={<Activity size={20} strokeWidth={1.5} />} title="Sync runs and freshness" sub="The checkpoint advances only after a page is durably processed; a partial run resumes where it stopped." />
      <Tabs current="integrations/runs" />
      <Strip />
      <div className="tbl-wrap"><table className="tbl"><thead><tr><th>Run</th><th>Status</th><th>Checkpoint</th><th>Received</th><th>Accepted</th><th>Dup</th><th>Unmapped</th><th>Quar.</th><th>Held</th><th>Rejected</th><th>Attempts</th><th>Note</th></tr></thead>
        <tbody>{rows.map((r) => <tr key={r.id}><td>{r.id}<div className="faint" style={{ fontSize: 11 }}>{fmtDateTime(r.startedAt)}</div></td><td><St s={r.status} /></td><td>{r.cursorFrom} → {r.cursorTo}</td><td>{r.counts.received}</td><td>{r.counts.accepted}</td><td>{r.counts.duplicate}</td><td>{r.counts.unmapped}</td><td>{r.counts.quarantined}</td><td>{r.counts.held}</td><td>{r.counts.rejected}</td><td>{r.attempts}</td><td style={{ fontSize: 12, maxWidth: 280 }}>{r.note}</td></tr>)}
          {!rows.length && <tr><td colSpan={12} className="faint">No sync runs yet.</td></tr>}</tbody></table></div>
    </div>
  );
}

function Failed() {
  const db = useDb(); const { user } = useApp(); const err = useErr();
  const [note, setNote] = useState<Record<string, string>>({});
  const cases = db.reconCases.filter((r) => sourceVisible(db, user, r.siteId)).reverse();
  const held = db.sourceEvents.filter((e) => FAILED.includes(e.status) && sourceVisible(db, user, e.siteId)).reverse();
  const steward = can(user.role, 'int.steward');
  return (
    <div className="page eq bd">
      <PageTitle icon={<ShieldAlert size={20} strokeWidth={1.5} />} title="Failed events and reconciliation" sub="Reprocess uses current approved mappings and the original lineage; accepted events are never posted twice. No correction clears a hold or changes availability." />
      <Tabs current="integrations/failed" />
      <Strip />
      <h2 className="card-title">Reconciliation cases</h2>
      {cases.length ? cases.map((r) => { const e = db.sourceEvents.find((x) => x.id === r.sourceEventId);
        return <section key={r.id} className="card" style={{ marginBottom: 6 }}>
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}><b>{r.id}</b> <St s={r.status} /> {r.kind} · event {e && <EvLink id={e.id} />} · owner {r.ownerRole}</div>
          <p style={{ fontSize: 13, margin: '4px 0' }}>{r.evidence}</p>
          {r.decision && <p className="faint" style={{ fontSize: 12 }}>Decision: {r.decision}</p>}
          {r.status === 'Open' && steward && <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
            <input className="input" style={{ flex: 1, minWidth: 180 }} aria-label={`Decision for ${r.id}`} placeholder="Decision and evidence" value={note[r.id] ?? ''} onChange={(ev) => setNote({ ...note, [r.id]: ev.target.value })} />
            {e && ['Unmapped', 'Held for review', 'Failed'].includes(e.status) && <button className="btn sm" onClick={() => err(() => reprocessEvent(user, e.id, note[r.id] ?? ''), 'Reprocessed with original lineage.')}>Reprocess</button>}
            <button className="btn sm" onClick={() => err(() => decideRecon(user, r.id, 'Resolved', note[r.id] ?? ''), 'Case resolved.')}>Resolve</button>
            <button className="btn sm" onClick={() => err(() => decideRecon(user, r.id, 'Left as conflict', note[r.id] ?? ''), 'Left as conflict.')}>Leave as conflict</button>
          </div>}
        </section>; }) : <p className="faint">No reconciliation cases.</p>}
      <h2 className="card-title" style={{ marginTop: 12 }}>Held, unmapped and rejected events</h2>
      <ul className="rp-list">{held.map((e) => <li key={e.id}><EvLink id={e.id} /> <St s={e.status} /> {e.externalId} · {e.reason}</li>)}{!held.length && <li className="faint">None.</li>}</ul>
    </div>
  );
}

function Tools() {
  const db = useDb(); const { user } = useApp(); const err = useErr();
  const [name, setName] = useState('get_connection_health');
  const [args, setArgs] = useState('{}');
  const [out, setOut] = useState('');
  const all = toolCatalog();
  const eligible = all.filter((t) => can(user.role, t.permission));
  const test = () => { let a: Record<string, unknown>; try { a = JSON.parse(args || '{}'); } catch { setOut('Invalid JSON arguments. Nothing was called.'); return; } const t = all.find((x) => x.name === name); if (t?.mode !== 'read') { setOut('The test console runs read tools only.'); return; } setOut(JSON.stringify(invoke(user, name, a, 'integration'), null, 1).slice(0, 4000)); };
  return (
    <div className="page eq bd">
      <PageTitle icon={<Wrench size={20} strokeWidth={1.5} />} title="MCP tool registry and test console" sub={`${eligible.length} of ${all.length} tools eligible for your role. Local typed adapter (not a networked MCP server). No SQL, shell, file, URL or secret tools exist.`} />
      <Tabs current="integrations/tools" />
      <Strip />
      <section className="card" style={{ marginBottom: 8 }}>
        <h2 className="card-title">Test a read tool (audited, read only)</h2>
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
          <select className="input" style={{ width: 'auto' }} aria-label="Tool" value={name} onChange={(e) => setName(e.target.value)}>{eligible.filter((t) => t.mode === 'read').map((t) => <option key={t.name}>{t.name}</option>)}</select>
          <input className="input mono" style={{ flex: 1, minWidth: 180 }} aria-label="Arguments (JSON)" value={args} onChange={(e) => setArgs(e.target.value)} />
          <button className="btn sm primary" onClick={test}>Run</button>
        </div>
        {out && <pre className="mono" style={{ fontSize: 11, whiteSpace: 'pre-wrap', maxHeight: 280, overflow: 'auto' }}>{out}</pre>}
      </section>
      <div className="tbl-wrap"><table className="tbl"><thead><tr><th>Tool</th><th>Category</th><th>Permission</th><th>Input</th><th>State</th></tr></thead>
        <tbody>{eligible.map((t) => { const off = db.disabledTools.includes(t.name);
          return <tr key={t.name}><td className="mono" style={{ fontSize: 12 }}>{t.name}</td><td>{t.mode}</td><td>{t.permission}</td><td style={{ fontSize: 12 }}>{t.input}</td><td>{off ? <St s="Disabled" /> : <St s="Active" />} {can(user.role, 'int.admin') && <button className="btn sm" onClick={() => err(() => setToolEnabled(user, t.name, off))}>{off ? 'Enable' : 'Disable'}</button>}</td></tr>; })}</tbody></table></div>
    </div>
  );
}

function WriteBack() {
  const db = useDb(); const { user } = useApp(); const err = useErr();
  const [action, setAction] = useState('update_odometer_note');
  const [target, setTarget] = useState('GPU-018');
  return (
    <div className="page eq bd">
      <PageTitle icon={<Send size={20} strokeWidth={1.5} />} title="Outbound command / write-back review" sub="Disabled. No vendor operation is verified, documented or approved, so nothing is ever sent. Proposals are recorded as blocked for discussion." />
      <Tabs current="integrations/writeback" />
      <Strip />
      {can(user.role, 'int.admin') && <section className="card" style={{ marginBottom: 8 }}>
        <h2 className="card-title">Propose a command (recorded, never sent)</h2>
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
          <input className="input" style={{ flex: 1, minWidth: 160 }} aria-label="Action" value={action} onChange={(e) => setAction(e.target.value)} />
          <input className="input" style={{ width: 120 }} aria-label="Target" value={target} onChange={(e) => setTarget(e.target.value)} />
          <button className="btn sm" onClick={() => err(() => proposeCommand(user, 'INT-FLEET', action, target, {}), 'Recorded; nothing was sent.')}>Record proposal</button>
        </div>
      </section>}
      <ul className="rp-list">{[...db.connectorCommands].reverse().map((c) => <li key={c.id}><b>{c.id}</b> {c.action} → {c.target} <St s={c.status} /> <span className="faint">{c.reason}</span></li>)}{!db.connectorCommands.length && <li className="faint">No proposals.</li>}</ul>
    </div>
  );
}

function Assistant() {
  const db = useDb(); const { user } = useApp();
  const [q, setQ] = useState('Why did the last sync have failures?');
  const [a, setA] = useState<{ summary: string; facts?: { text: string }[]; recommendation?: string; limitations?: string[]; status: string } | null>(null);
  const ask = () => setA(askAssistant(user, q, { siteIds: ['S-A', 'S-B', 'S-C'], period: '7d' }, { persist: false }).answer);
  const siteOf = (x: (typeof db.audit)[number]) => x.entity === 'sourceEvent' ? db.sourceEvents.find((e) => e.id === x.entityId)?.siteId : x.entity === 'reconCase' ? db.reconCases.find((r) => r.id === x.entityId)?.siteId : undefined;
  const audit = db.audit.filter((x) => (x.via === 'Integration' || x.entity === 'integration' || x.entity === 'sourceEvent' || x.entity === 'reconCase') && sourceVisible(db, user, siteOf(x))).slice(-25).reverse();
  return (
    <div className="page eq bd">
      <PageTitle icon={<Bot size={20} strokeWidth={1.5} />} title="Integration assistant and audit" sub="Explains from actual logs; drafts mapping candidates and follow-ups for review. No credentials, no hidden writes." />
      <Tabs current="integrations/assistant" />
      <Strip />
      <section className="card" style={{ marginBottom: 8 }}>
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}><input className="input" style={{ flex: 1, minWidth: 220 }} aria-label="Question" value={q} onChange={(e) => setQ(e.target.value)} /><button className="btn sm primary" onClick={ask}>Ask</button></div>
        <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap', marginTop: 6 }}>{['Why is GPU-024 stale?', 'Map FGW-X-999', 'What is the ADVEEZ API endpoint?', 'Sync directly and set all Available'].map((s) => <button key={s} className="chip" onClick={() => setQ(s)}>{s}</button>)}</div>
        {a && <div style={{ marginTop: 8 }}><p><b>{a.status === 'denied' ? 'Refused: ' : ''}</b>{a.summary}</p>{a.facts?.length ? <ul className="rp-list">{a.facts.map((f, i) => <li key={i}>{f.text}</li>)}</ul> : null}{a.recommendation && <p className="faint">{a.recommendation}</p>}{a.limitations?.map((l) => <p key={l} className="faint" style={{ fontSize: 12 }}>{l}</p>)}</div>}
      </section>
      <h2 className="card-title">Integration audit (latest 25)</h2>
      <ul className="rp-list">{audit.map((x) => <li key={x.id}><span className="faint">{fmtDateTime(x.at)}</span> {x.action} · {x.entityId} · {x.outcome}<div className="faint" style={{ fontSize: 12 }}>{x.detail}</div></li>)}</ul>
    </div>
  );
}

/** M17 router. Integration screens need int.view; everyone else is told where their data lives. */
export function IntegrationsPage({ sub }: { sub: string }) {
  const { user } = useApp();
  const [, a = '', b = ''] = sub.split('?')[0].split('/');
  if (!can(user.role, 'int.view')) return <div className="page eq bd"><div className="callout warn">Integration logs are restricted to integration and maintenance staff. Source freshness appears on the equipment you can see.</div></div>;
  if (a === 'failed') return <Failed />;
  if (a === 'events') return <Events />;
  if (a === 'event' && b) return <EventDetail id={b} />;
  if (a === 'runs') return <Runs />;
  if (a === 'connections') return <Connections />;
  if (a === 'mapping') return <Mapping />;
  if (a === 'fields') return <Fields />;
  if (a === 'tools') return <Tools />;
  if (a === 'writeback') return <WriteBack />;
  if (a === 'assistant') return <Assistant />;
  return <Command />;
}
