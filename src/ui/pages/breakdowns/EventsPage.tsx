import { CircleSlash, GitCompare, Play, PlugZap, Radio, Unplug } from 'lucide-react';
import { useState } from 'react';
import { fmtDateTime } from '../../../domain/clock';
import { reportVisible } from '../../../domain/incidents';
import { can, inScope } from '../../../domain/rbac';
import { eventFixtures } from '../../../data/seed-incidents';
import { ActionError } from '../../../services/errors';
import { identifyReportAsset, processFleetEvent } from '../../../services/incidents';
import { setGatewayOutage } from '../../../services/operations';
import { useApp, useDb } from '../../app-state';
import { Empty, RefChip } from '../../components/primitives';
import { ModeStrip, PageTitle, siteName } from '../equipment/common';
import { BdTabs } from './common';

export default function EventsPage() {
  const db = useDb();
  const { user, requestAction, toast } = useApp();
  const [results, setResults] = useState<Record<string, { outcome: string; message: string }>>({});
  const [ident, setIdent] = useState<Record<string, string>>({});
  const fx = eventFixtures(db);
  const fleet = db.integrations.find((i) => i.id === 'INT-FLEET')!;
  const corr = db.correlations.filter((c) => { const f = db.faults.find((x) => x.id === c.candidateIncidentId); return f && inScope(user, db, f.siteId); }).sort((a, b) => Number(b.status === 'Review required') - Number(a.status === 'Review required') || b.id.localeCompare(a.id));
  const pendingReports = db.reports.filter((r) => r.validation === 'Needs information' && !r.incidentId && reportVisible(db, user, r));
  const events = [...db.fleetEvents].reverse();
  const canReplay = can(user.role, 'fleet.replay');
  const replay = (key: string) => {
    try { const r = processFleetEvent(user, key); setResults((x) => ({ ...x, [key]: { outcome: r.outcome, message: r.message } })); toast(r.outcome === 'New incident' ? 'ok' : 'info', `${r.outcome}: ${r.message}`); }
    catch (e) { const m = e instanceof ActionError ? e.message : String(e); setResults((x) => ({ ...x, [key]: { outcome: 'Error', message: m } })); toast('err', m); }
  };
  const decide = (id: string, decision: string) => requestAction({ input: { actionType: 'confirm_correlation', target: { kind: 'correlation', id }, params: { decision, reason: '' } }, title: id,
    context: decision === 'New incident' ? 'Use only when the event describes a distinct issue. Your reason is audited.' : undefined });

  return (
    <div className="page eq bd">
      <PageTitle icon={<Radio size={20} strokeWidth={1.5} />} title="Fleet events and correlation"
        sub="Synthetic fleet-gateway events are validated, de-duplicated by source and event ID, mapped to assets and compared with open incidents. Nothing is merged automatically, and no event changes availability on its own." />
      <BdTabs current="breakdowns/events" counts={{ 'breakdowns/events': corr.filter((c) => c.status === 'Review required').length }} />
      <ModeStrip />

      <div className="grid-2">
        <section className="card" aria-label="Demo event fixtures">
          <div className="card-h"><h2>Replay demo events</h2>
            {canReplay && <button className="btn sm" onClick={() => { setGatewayOutage(user, fleet.health !== 'Down'); toast('info', fleet.health === 'Down' ? 'Simulated gateway restored.' : 'Simulated gateway outage: new events are held.'); }}>
              {fleet.health === 'Down' ? <><PlugZap size={14} />Restore gateway</> : <><Unplug size={14} />Simulate outage</>}</button>}
          </div>
          <p className="faint" style={{ fontSize: 12.5, marginTop: 0 }}>Each fixture is a synthetic payload from the mock gateway. Replays of the same source event ID are no-ops.</p>
          <ul className="fx-list">
            {fx.map((x) => (
              <li key={x.key}>
                <div className="fx-main">
                  <div><b>{x.label}</b> <span className="mono faint" style={{ fontSize: 11.5 }}>{x.payload.externalId} · {x.payload.code}</span></div>
                  <div className="faint" style={{ fontSize: 12.5 }}>{x.expect}</div>
                  {results[x.key] && <div className={`fx-res ${results[x.key].outcome === 'Error' ? 'bad' : ''}`} role="status"><b>{results[x.key].outcome}.</b> {results[x.key].message}</div>}
                </div>
                <button className="btn sm" disabled={!canReplay} title={canReplay ? undefined : 'Your role cannot replay events'} onClick={() => replay(x.key)}><Play size={13} />Replay</button>
              </li>
            ))}
          </ul>
        </section>

        <section className="card" aria-label="Correlation reviews">
          <div className="card-h"><h2><GitCompare size={16} /> Correlation reviews</h2></div>
          {corr.length ? corr.map((c) => {
            const ev = db.fleetEvents.find((e) => e.id === c.eventId);
            const rp = db.reports.find((r) => r.id === c.reportId);
            const open = c.status === 'Review required';
            return (
              <article key={c.id} className={`corr ${open ? 'open' : ''}`}>
                <div className="corr-h"><span className="mono strong">{c.id}</span> <span className={`badge ${open ? 'sev-Medium' : 'sev-Low'}`}>{c.status}</span> <span className="faint" style={{ fontSize: 12 }}>{c.confidence} match with</span> <RefChip r={{ kind: 'fault', id: c.candidateIncidentId }} /></div>
                <div style={{ fontSize: 13 }}>{ev ? <>Event <span className="mono">{ev.externalId}</span> {ev.code}: {ev.message} · observed {fmtDateTime(ev.observedAt)}</> : rp ? <>Report <span className="mono">{rp.id}</span> ({rp.channel}): “{rp.symptom}”</> : null}</div>
                <div className="corr-cols">
                  <div><div className="section-l">Why it may match</div><ul className="blist">{c.rationale.map((r) => <li key={r}>{r}</li>)}</ul></div>
                  <div><div className="section-l">Differences</div><ul className="blist">{c.differences.length ? c.differences.map((r) => <li key={r}>{r}</li>) : <li className="faint">None recorded</li>}</ul></div>
                </div>
                {c.decidedAt && <div className="faint" style={{ fontSize: 12 }}>Decided {fmtDateTime(c.decidedAt)} by {db.users.find((u) => u.id === c.decidedBy)?.name}: {c.reason}{c.resultIncidentId ? ` → ${c.resultIncidentId}` : ''}</div>}
                {open && can(user.role, 'incident.triage') && (
                  <div className="row-actions">
                    <button className="btn sm primary" onClick={() => decide(c.id, 'Link as observation')}>Link as observation</button>
                    <button className="btn sm" onClick={() => decide(c.id, 'New incident')}>Separate incident</button>
                    <button className="btn sm" onClick={() => decide(c.id, 'Reject')}><CircleSlash size={13} />Not relevant</button>
                  </div>
                )}
              </article>
            );
          }) : <Empty>No correlation reviews. Replay the “similar alert” fixture to create one.</Empty>}
        </section>
      </div>

      <section className="card" aria-label="Reports awaiting identification">
        <div className="card-h"><h2>Reports awaiting equipment identification</h2></div>
        {pendingReports.length ? (
          <div className="tbl-wrap"><table className="tbl">
            <thead><tr><th>Receipt</th><th>Channel · reporter</th><th>Received</th><th>Original wording</th><th>Missing</th><th>Identify equipment</th></tr></thead>
            <tbody>{pendingReports.map((r) => (
              <tr key={r.id}><td className="mono strong">{r.id}</td><td>{r.channel}<div className="faint" style={{ fontSize: 12 }}>{r.reporterName}</div></td><td className="nowrap">{fmtDateTime(r.receivedAt)}</td><td className="wrap-cell">{r.symptom}{r.location ? <div className="faint" style={{ fontSize: 12 }}>{r.location}</div> : null}</td><td style={{ fontSize: 12.5 }}>{r.missing.join(', ')}</td>
                <td className="nowrap">{can(user.role, 'incident.acknowledge') ? <span className="input-row"><select className="select" aria-label={`Asset for ${r.id}`} value={ident[r.id] ?? ''} onChange={(e) => setIdent((x) => ({ ...x, [r.id]: e.target.value }))}><option value="">Choose asset…</option>{db.assets.filter((a) => a.lifecycle === 'Active' && inScope(user, db, a.siteId)).map((a) => <option key={a.id} value={a.id}>{a.id} · {siteName(db, a.siteId)}</option>)}</select>
                  <button className="btn sm" disabled={!ident[r.id]} onClick={() => { try { const x = identifyReportAsset(user, r.id, ident[r.id]); toast('ok', x.incidentId ? `${r.id} identified; incident ${x.incidentId} opened for triage.` : `${r.id} identified; queued for correlation review ${x.correlationId}.`); } catch (e) { toast('err', (e as Error).message); } }}>Confirm</button></span> : <span className="faint">Coordinator action</span>}</td></tr>
            ))}</tbody>
          </table></div>
        ) : <Empty>No reports are waiting for identification.</Empty>}
      </section>

      <section className="card" aria-label="Event log">
        <div className="card-h"><h2>Event log</h2><span className="faint" style={{ fontSize: 12 }}>Observed time is the source time; received time is when the demo gateway accepted it.</span></div>
        {events.length ? (
          <div className="tbl-wrap"><table className="tbl ev-tbl">
            <thead><tr><th>Event</th><th>Source ID</th><th>Asset</th><th>Code · message</th><th>Observed</th><th>Received</th><th>Quality</th><th>Result</th></tr></thead>
            <tbody>{events.map((e) => (
              <tr key={e.id}><td className="mono strong">{e.id}</td><td className="mono" style={{ fontSize: 12 }}>{e.externalId}<div className="faint">{e.externalAssetRef}</div></td><td className="mono">{e.assetId ?? <span className="faint">Unmapped</span>}</td>
                <td className="wrap-cell">{e.code} · {e.message}</td><td className="nowrap">{fmtDateTime(e.observedAt)}</td><td className="nowrap">{fmtDateTime(e.receivedAt)}</td>
                <td><span className={`badge ${e.quality === 'Fresh' ? 'tel-ok' : e.quality === 'Invalid' ? 'tel-err' : 'tel-stale'}`}>{e.quality}</span></td>
                <td className="wrap-cell" style={{ fontSize: 12.5 }}><b>{e.result}</b>{e.incidentId ? <> · <a href={`#breakdowns/${e.incidentId}`}>{e.incidentId}</a></> : null}<div className="faint">{e.reason}</div></td></tr>
            ))}</tbody>
          </table></div>
        ) : <Empty>No M03 events processed yet. Replay a fixture above.</Empty>}
      </section>
    </div>
  );
}
