/**
 * M15 screens: overview, signal queue, signal detail with review and investigation, asset
 * intelligence (recorded status separate from advisory signals; no forecast without a validated
 * model), data quality, rules with versioned governance, sandbox model evaluation, and cases.
 */
import { Activity, BrainCircuit, ClipboardCheck, Database, FileSearch, LayoutDashboard, ListChecks, Radar, Scale } from 'lucide-react';
import { useMemo, useState } from 'react';
import { DAY, fmtDate, fmtDateTime, nowMs } from '../../../domain/clock';
import { telemetryStatus } from '../../../domain/equipment';
import { coverage, evaluateBaseline, forecastFor, LIVE, ruleOf, signalVisible, telemetryQuality } from '../../../domain/intelligence';
import { can, inScope } from '../../../domain/rbac';
import type { User } from '../../../domain/types';
import { isOpen } from '../../../domain/workflow';
import { useApp, useDb } from '../../app-state';
import { RefChip } from '../../components/primitives';
import { DemoBadge, PageTitle, TabsNav } from '../equipment/common';
import { kpi } from '../inventory/common';

const I = { size: 14, strokeWidth: 1.6 };
const TABS = [
  { route: 'intelligence', label: 'Overview', icon: <LayoutDashboard {...I} /> },
  { route: 'intelligence/queue', label: 'Signal queue', icon: <ListChecks {...I} /> },
  { route: 'intelligence/data', label: 'Data quality', icon: <Database {...I} /> },
  { route: 'intelligence/cases', label: 'Investigations', icon: <ClipboardCheck {...I} /> },
  { route: 'intelligence/rules', label: 'Rules', icon: <Scale {...I} /> },
  { route: 'intelligence/models', label: 'Models & evaluation', icon: <BrainCircuit {...I} /> },
];
const Tabs = ({ current, counts }: { current: string; counts?: Record<string, number> }) => <TabsNav label="Intelligence sections" current={current} items={TABS.map((t) => ({ ...t, count: counts?.[t.route] || undefined }))} primary={4} />;
const Strip = () => <DemoBadge note="Equipment intelligence demo: transparent, versioned rules with invented parameters over synthetic records. Signals are advisory prompts for review, not diagnoses, probabilities or release decisions. No predictive model is deployed; the only model runs in a synthetic shadow sandbox." />;
const Prio = ({ p }: { p: string }) => <span className={`badge ${p === 'High' ? 'sev-High' : p === 'Medium' ? 'sev-Medium' : p === 'Low' ? 'sev-Low' : 'tel-na'}`}>{p}</span>;
const St = ({ s }: { s: string }) => <span className={`badge ${s === 'Open' ? 'sev-Medium' : s === 'Investigating' || s === 'Acknowledged' ? 'sev-Low' : s === 'Active' ? 'st-Available' : 'tel-na'}`}>{s}</span>;
const SigLink = ({ id }: { id: string }) => <a className="chip ref" href={`#intelligence/signal/${id}`}>{id}</a>;
const AssetLink = ({ id }: { id: string }) => <a className="chip ref" href={`#intelligence/asset/${id}`}>{id}</a>;
const visible = (db: ReturnType<typeof useDb>, user: User) => db.intelSignals.filter((s) => signalVisible(db, user, s));
const NoAccess = () => <div className="page eq bd"><div className="callout warn">Equipment intelligence is for internal maintenance roles.</div></div>;

function Overview() {
  const db = useDb(); const { user } = useApp();
  const sigs = visible(db, user);
  const live = sigs.filter(LIVE);
  const scoped = db.assets.filter((a) => a.lifecycle === 'Active' && inScope(user, db, a.siteId));
  const cov = coverage(db, scoped);
  const dq = telemetryQuality(db).filter((t) => t.quality !== 'Valid (pending acceptance)' && (!t.assetId || scoped.some((a) => a.id === t.assetId)));
  return (
    <div className="page eq bd">
      <PageTitle icon={<Radar size={20} strokeWidth={1.5} />} title="Equipment intelligence" sub={`${scoped.length} assets in scope · evaluated ${fmtDateTime(new Date(db.clockMs).toISOString())}`} />
      <Tabs current="intelligence" counts={{ 'intelligence/queue': live.filter((s) => s.status === 'Open').length }} />
      <Strip />
      <section className="kpis eq-kpis" aria-label="Signal summary">
        {kpi('Live signals', live.length, 'Open, acknowledged or investigating', '#intelligence/queue')}
        {kpi('High priority', live.filter((s) => s.priority === 'High').length, 'Recorded repeat faults', '#intelligence/queue')}
        {kpi('Data issues', dq.length + db.meterObs.filter((o) => o.quality === 'Held for review' && scoped.some((a) => a.id === o.assetId)).length, 'Not equipment faults', '#intelligence/data')}
        {kpi('Open investigations', db.intelCases.filter((c) => c.status === 'Open' && inScope(user, db, c.siteId)).length, 'Owned cases', '#intelligence/cases')}
      </section>
      <div className="rp-grid">
        <section className="card" aria-label="Top signals">
          <h2 className="card-title">Signals needing review</h2>
          {live.length ? <ul className="rp-list">{[...live].sort((a, b) => 'HMLI'.indexOf(a.priority[0]) - 'HMLI'.indexOf(b.priority[0])).slice(0, 8).map((s) => <li key={s.id}><Prio p={s.priority} /> <SigLink id={s.id} /> <AssetLink id={s.assetId} /> {ruleOf(db, s.ruleId, s.ruleVersion)?.name} <span className="faint">· {s.status}</span></li>)}</ul> : <p className="faint">No live signals in your scope.</p>}
        </section>
        <section className="card" aria-label="Rule coverage">
          <h2 className="card-title">Rule coverage (eligible assets, not the whole fleet)</h2>
          <ul className="rp-list">{cov.map((c) => <li key={c.rule.id}><b>{c.rule.name}</b> v{c.rule.version}: {c.matched} matched of {c.eligible} eligible{c.unknown ? `, ${c.unknown} unknown` : ''}{c.eligible < c.total ? <span className="faint"> · {c.total - c.eligible} not applicable</span> : null}</li>)}</ul>
        </section>
      </div>
    </div>
  );
}

function Queue() {
  const db = useDb(); const { user } = useApp();
  const [f, setF] = useState<'live' | 'all' | 'High'>('live');
  const rows = visible(db, user).filter((s) => f === 'all' || (f === 'High' ? s.priority === 'High' && LIVE(s) : LIVE(s)));
  return (
    <div className="page eq bd">
      <PageTitle icon={<ListChecks size={20} strokeWidth={1.5} />} title="Signal queue" sub="Advisory signals; each links to its rule version and source records." />
      <Tabs current="intelligence/queue" />
      <Strip />
      <div className="seg" role="group" aria-label="Filter" style={{ marginBottom: 8 }}>{(['live', 'High', 'all'] as const).map((k) => <button key={k} className={`btn sm ${f === k ? 'primary' : ''}`} aria-pressed={f === k} onClick={() => setF(k)}>{k === 'live' ? 'Live' : k === 'High' ? 'High priority' : 'All incl. history'}</button>)}</div>
      <div className="tbl-wrap"><table className="tbl"><thead><tr><th>Signal</th><th>Asset</th><th>Rule</th><th>Priority</th><th>Observed</th><th>Status</th><th>Owner</th></tr></thead>
        <tbody>{rows.map((s) => <tr key={s.id}><td><SigLink id={s.id} /></td><td><AssetLink id={s.assetId} /></td><td>{s.ruleId} v{s.ruleVersion}</td><td><Prio p={s.priority} /></td><td style={{ maxWidth: 420 }}>{s.summary}</td><td><St s={s.status} /></td><td>{db.users.find((x) => x.id === s.ownerUserId)?.name ?? '—'}</td></tr>)}
          {!rows.length && <tr><td colSpan={7} className="faint">No signals match.</td></tr>}</tbody></table></div>
    </div>
  );
}

function SignalDetail({ id }: { id: string }) {
  const db = useDb(); const { user, requestAction } = useApp();
  const [disp, setDisp] = useState(''); const [reason, setReason] = useState(''); const [notes, setNotes] = useState('');
  const s = db.intelSignals.find((x) => x.id === id);
  if (!s || !signalVisible(db, user, s)) return <div className="page eq bd"><div className="callout warn">Signal {id} is not available in your scope.</div></div>;
  const rule = ruleOf(db, s.ruleId, s.ruleVersion);
  const reviewer = can(user.role, 'intel.review') && LIVE(s);
  const open = db.workOrders.filter((w) => w.assetId === s.assetId && isOpen(w.status));
  const act = (title: string, actionType: 'intel_review' | 'intel_case', params: Record<string, unknown>) => requestAction({ title, input: { actionType, target: { kind: 'intelSignal', id: s.id }, params } });
  const draftJob = () => requestAction({ title: `Draft follow-up job for ${s.assetId}`, input: { actionType: 'wo_create_draft', target: { kind: 'new', id: 'workOrder' } as never, params: { assetId: s.assetId, type: 'Investigation', priority: s.priority === 'High' ? 'P2' : 'P3', source: 'Manual request', title: `Investigate ${rule?.name ?? s.kind} signal ${s.id}`, scope: `Follow-up from ${s.id} (${s.ruleId} v${s.ruleVersion}): ${s.summary}`, estimatedHours: 2, aiDrafted: true } } });
  return (
    <div className="page eq bd">
      <PageTitle icon={<FileSearch size={20} strokeWidth={1.5} />} title={`${s.id} · ${rule?.name ?? s.kind}`} sub={<>Asset <AssetLink id={s.assetId} /> · first seen {fmtDateTime(s.firstAt)} · {s.occurrences} occurrence(s)</>} crumbs={<a href="#intelligence/queue">Signal queue</a>} />
      <Strip />
      <div className="rp-grid">
        <section className="card" aria-label="Explanation">
          <h2 className="card-title">Why this was flagged <Prio p={s.priority} /> <St s={s.status} /></h2>
          <p>{s.summary}</p>
          <div className="section-l">Rule</div>
          <p style={{ fontSize: 13 }}>{s.ruleId} v{s.ruleVersion} ({rule?.state}) · {rule?.criterion} · lookback {rule?.params.lookbackDays} days, threshold {rule?.params.threshold} · <span className="faint">{rule?.environment}</span></p>
          <div className="section-l">Factors</div>
          <ul className="rp-list">{s.factors.map((x) => <li key={x.key}>{x.key}: <b>{x.value ?? 'unknown'}</b>{x.unit ? ` ${x.unit}` : ''}</li>)}</ul>
          <div className="section-l">Source records</div>
          <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>{s.evidence.map((e) => <RefChip key={e.kind + e.id} r={e} />)}</div>
          <div className="section-l">Unknowns and limits</div>
          <ul className="rp-list">{[...s.unknowns, 'No root cause, probability or safety judgement is implied.', `Recorded status of ${s.assetId} is unchanged by this signal.`].map((t) => <li key={t} className="faint">{t}</li>)}</ul>
        </section>
        <section className="card" aria-label="Review">
          <h2 className="card-title">Review and investigation</h2>
          {open.length ? <div className="callout warn" style={{ marginBottom: 8 }}>Already open on {s.assetId}: {open.map((w) => <RefChip key={w.id} r={{ kind: 'workOrder', id: w.id }} label={`${w.id} ${w.status}`} />)}. Link it to a case instead of raising a duplicate job.</div> : null}
          {s.caseId && <p>Investigation <RefChip r={{ kind: 'intelCase', id: s.caseId }} /> {db.intelCases.find((c) => c.id === s.caseId)?.status}</p>}
          {reviewer ? <div style={{ display: 'grid', gap: 6 }}>
            <button className="btn sm" onClick={() => act(`Acknowledge ${s.id}`, 'intel_review', { decision: 'Acknowledge' })} disabled={s.status !== 'Open'}>Acknowledge</button>
            <select className="input" aria-label="Disposition" value={disp} onChange={(e) => setDisp(e.target.value)}><option value="">Disposition…</option>{['Real finding', 'Data issue', 'Duplicate', 'False / irrelevant', 'Uncertain'].map((d) => <option key={d}>{d}</option>)}</select>
            <input className="input" aria-label="Reason" placeholder="Reason (required to classify or dismiss)" value={reason} onChange={(e) => setReason(e.target.value)} />
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
              <button className="btn sm" disabled={!disp || reason.trim().length < 5} onClick={() => act(`Classify ${s.id}`, 'intel_review', { decision: 'Classify', disposition: disp, reason })}>Classify</button>
              <button className="btn sm danger" disabled={!disp || reason.trim().length < 5} onClick={() => act(`Dismiss ${s.id}`, 'intel_review', { decision: 'Dismiss', disposition: disp, reason })}>Dismiss</button>
            </div>
            {!s.caseId && <><textarea className="input" rows={3} aria-label="Investigation notes" placeholder="Investigation notes (10+ characters)" value={notes} onChange={(e) => setNotes(e.target.value)} />
              <button className="btn primary sm" disabled={notes.trim().length < 10} onClick={() => act(`Open investigation for ${s.id}`, 'intel_case', { ownerUserId: user.id, notes })}>Open investigation case…</button></>}
            {!open.length && can(user.role, 'wo.createDraft') && <button className="btn sm" onClick={draftJob}>Draft follow-up job…</button>}
          </div> : <p className="faint">{LIVE(s) ? 'View only: your role cannot review signals.' : `This signal is ${s.status.toLowerCase()}; history is kept.`}</p>}
          <div className="section-l" style={{ marginTop: 10 }}>History</div>
          <ul className="rp-list">{s.history.map((h, i) => <li key={i}><span className="faint">{fmtDateTime(h.at)}</span> {h.action}{h.note ? `: ${h.note}` : ''} <span className="faint">· {db.users.find((x) => x.id === h.by)?.name ?? h.by}</span></li>)}</ul>
        </section>
      </div>
    </div>
  );
}

function AssetIntel({ id }: { id: string }) {
  const db = useDb(); const { user } = useApp();
  const a = db.assets.find((x) => x.id === id);
  if (!a || !inScope(user, db, a.siteId) || (user.role === 'technician' && !signalVisible(db, user, { assetId: a.id, siteId: a.siteId }))) return <div className="page eq bd"><div className="callout warn">Asset {id} is not available in your scope.</div></div>;
  const sigs = db.intelSignals.filter((s) => s.assetId === a.id);
  const f = forecastFor(db, a);
  const since = nowMs() - 30 * DAY;
  const readings = db.meterObs.filter((o) => o.assetId === a.id && Date.parse(o.measuredAt) >= since).sort((x, y) => x.measuredAt.localeCompare(y.measuredAt));
  const q = telemetryQuality(db).filter((t) => t.assetId === a.id);
  return (
    <div className="page eq bd">
      <PageTitle icon={<Activity size={20} strokeWidth={1.5} />} title={`${a.id} intelligence`} sub={<>Recorded status: <b>{a.availability}</b> · telemetry {telemetryStatus(db, a)} · last reading {a.meterReadAt ? fmtDateTime(a.meterReadAt) : 'none'}</>} crumbs={<a href="#intelligence">Equipment intelligence</a>} actions={<a className="btn" href={`#equipment/asset/${a.id}`}>Open asset profile</a>} />
      <Strip />
      <div className="rp-grid">
        <section className="card" aria-label="Signals">
          <h2 className="card-title">Advisory signals (separate from recorded status)</h2>
          {sigs.length ? <ul className="rp-list">{sigs.map((s) => <li key={s.id}><SigLink id={s.id} /> <Prio p={s.priority} /> {s.summary} <St s={s.status} /></li>)}</ul> : <p className="faint">No signals for this asset.</p>}
          <h2 className="card-title" style={{ marginTop: 12 }}>Forecast</h2>
          <div className="callout warn">Unavailable. {f.reason}</div>
          <ul className="rp-list">{f.known.map((t) => <li key={t}>{t}</li>)}</ul>
        </section>
        <section className="card" aria-label="Readings">
          <h2 className="card-title">Accepted readings, last 30 days</h2>
          {readings.length ? <ul className="rp-list">{readings.map((o) => <li key={o.id}><span className="faint">{fmtDate(o.measuredAt)}</span> {o.value} {o.unit} <span className="faint">· {o.quality}</span></li>)}</ul> : <p className="faint">{telemetryStatus(db, a) === 'Not applicable' ? 'Not applicable: non-powered equipment has no operating-hour meter.' : 'No accepted readings in this window. Missing periods are shown as missing, not zero.'}</p>}
          {q.length ? <><div className="section-l">Raw fleet events</div><ul className="rp-list">{q.map((t) => <li key={t.id}><RefChip r={{ kind: 'telemetry', id: t.id }} /> {t.quality}: {t.detail}</li>)}</ul></> : null}
        </section>
      </div>
    </div>
  );
}

function DataQuality() {
  const db = useDb(); const { user } = useApp();
  const vis = (assetId: string) => { const a = db.assets.find((x) => x.id === assetId); return a ? inScope(user, db, a.siteId) : can(user.role, 'intel.govern'); };
  const ev = telemetryQuality(db).filter((t) => vis(t.assetId));
  const held = db.meterObs.filter((o) => o.quality === 'Held for review' && vis(o.assetId));
  const stale = db.assets.filter((a) => vis(a.id) && telemetryStatus(db, a) === 'Stale');
  const unmapped = db.assets.filter((a) => vis(a.id) && telemetryStatus(db, a) === 'Unmapped');
  return (
    <div className="page eq bd">
      <PageTitle icon={<Database size={20} strokeWidth={1.5} />} title="Data quality" sub="Data issues are routed to their owners; they are never treated as equipment faults or zero hours." />
      <Tabs current="intelligence/data" />
      <Strip />
      <section className="kpis eq-kpis" aria-label="Data quality summary">
        {kpi('Raw event issues', ev.filter((t) => t.quality !== 'Valid (pending acceptance)').length, `${ev.length} simulated meter events`)}
        {kpi('Held readings', held.length, 'Reconcile in M02')}{kpi('Stale streams', stale.length, 'Expected cadence missed')}{kpi('Unmapped assets', unmapped.length, 'Manual readings only')}
      </section>
      <div className="tbl-wrap"><table className="tbl"><thead><tr><th>Event</th><th>Asset</th><th>Classification</th><th>Detail</th></tr></thead>
        <tbody>{ev.map((t) => <tr key={t.id}><td>{t.id}</td><td>{t.assetId ? <AssetLink id={t.assetId} /> : <span className="faint">unmapped</span>}</td><td><span className={`badge ${t.quality === 'Valid (pending acceptance)' ? 'st-Available' : 'sev-Medium'}`}>{t.quality}</span></td><td>{t.detail}</td></tr>)}</tbody></table></div>
      <div className="rp-grid" style={{ marginTop: 10 }}>
        <section className="card"><h2 className="card-title">Held readings</h2><ul className="rp-list">{held.map((o) => <li key={o.id}><RefChip r={{ kind: 'meterObs', id: o.id }} /> <AssetLink id={o.assetId} /> {o.value} {o.unit}: {o.reason}</li>)}</ul></section>
        <section className="card"><h2 className="card-title">Stale and unmapped</h2><ul className="rp-list">{stale.map((a) => <li key={a.id}><AssetLink id={a.id} /> stale since {a.meterReadAt ? fmtDateTime(a.meterReadAt) : 'never'}</li>)}{unmapped.map((a) => <li key={a.id}><AssetLink id={a.id} /> no confirmed fleet mapping</li>)}</ul></section>
      </div>
    </div>
  );
}

function Cases() {
  const db = useDb(); const { user, requestAction } = useApp();
  const [outcome, setOutcome] = useState<Record<string, string>>({}); const [evid, setEvid] = useState<Record<string, string>>({});
  const rows = db.intelCases.filter((c) => inScope(user, db, c.siteId) && (user.role !== 'technician' || signalVisible(db, user, c)));
  const dispo = visible(db, user).filter((s) => s.disposition);
  return (
    <div className="page eq bd">
      <PageTitle icon={<ClipboardCheck size={20} strokeWidth={1.5} />} title="Investigations and outcomes" sub="Outcomes are recorded for evaluation only; no rule or model changes automatically." />
      <Tabs current="intelligence/cases" />
      <Strip />
      {rows.length ? rows.map((c) => <section key={c.id} className="card" style={{ marginBottom: 8 }}>
        <h2 className="card-title">{c.id} · <AssetLink id={c.assetId} /> <St s={c.status} /></h2>
        <p style={{ fontSize: 13 }}>{c.notes}</p>
        <p className="faint" style={{ fontSize: 12 }}>Owner {db.users.find((x) => x.id === c.ownerUserId)?.name} · opened {fmtDateTime(c.openedAt)} · signals {c.signalIds.join(', ')}{c.linkedJobIds.length ? ` · linked ${c.linkedJobIds.join(', ')}` : ''}</p>
        {c.status === 'Closed' ? <p>Outcome: <b>{c.outcome}</b> · {c.outcomeEvidence}</p> : can(user.role, 'intel.review') && <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
          <select className="input" aria-label="Outcome" value={outcome[c.id] ?? ''} onChange={(e) => setOutcome({ ...outcome, [c.id]: e.target.value })}><option value="">Outcome…</option>{['Confirmed finding', 'No fault found', 'Data issue', 'Unknown'].map((o) => <option key={o}>{o}</option>)}</select>
          <input className="input" style={{ flex: 1, minWidth: 200 }} aria-label="Evidence" placeholder="Evidence reference (inspection, job, review)" value={evid[c.id] ?? ''} onChange={(e) => setEvid({ ...evid, [c.id]: e.target.value })} />
          <button className="btn primary sm" disabled={!outcome[c.id] || (evid[c.id] ?? '').trim().length < 10} onClick={() => requestAction({ title: `Record outcome for ${c.id}`, input: { actionType: 'intel_outcome', target: { kind: 'intelCase', id: c.id }, params: { outcome: outcome[c.id], evidence: evid[c.id] } } })}>Record outcome…</button>
        </div>}
      </section>) : <p className="faint">No investigation cases yet. Open one from a signal.</p>}
      <section className="card"><h2 className="card-title">Signal dispositions recorded</h2>
        {dispo.length ? <ul className="rp-list">{dispo.map((s) => <li key={s.id}><SigLink id={s.id} /> {s.ruleId}: {s.disposition}</li>)}</ul> : <p className="faint">None yet. Dispositions feed rule review, not automatic retraining.</p>}
      </section>
    </div>
  );
}

function Rules() {
  const db = useDb(); const { user, requestAction } = useApp();
  const gov = can(user.role, 'intel.govern');
  const [edit, setEdit] = useState<Record<string, { lookbackDays: string; threshold: string; reason: string }>>({});
  const ids = [...new Set(db.intelRules.map((r) => r.id))];
  const rule = (key: string, op: string, extra: Record<string, unknown> = {}) => requestAction({ title: `${op[0].toUpperCase()}${op.slice(1)} ${key}`, input: { actionType: 'intel_rule', target: { kind: 'intelRule', id: key }, params: { op, ...extra } } });
  return (
    <div className="page eq bd">
      <PageTitle icon={<Scale size={20} strokeWidth={1.5} />} title="Intelligence rules" sub="Versioned demo rules. A new version shows its impact first and needs approval by someone other than its author." />
      <Tabs current="intelligence/rules" />
      <Strip />
      {ids.map((id) => {
        const vs = db.intelRules.filter((r) => r.id === id).sort((a, b) => b.version - a.version);
        const act = vs.find((r) => r.state === 'Active');
        const e = edit[id] ?? { lookbackDays: String(act?.params.lookbackDays ?? ''), threshold: String(act?.params.threshold ?? ''), reason: '' };
        return <section key={id} className="card" style={{ marginBottom: 8 }}>
          <h2 className="card-title">{vs[0].name} <span className="faint">({id})</span></h2>
          <p style={{ fontSize: 13 }}>{vs[0].criterion}</p>
          <div className="tbl-wrap"><table className="tbl"><thead><tr><th>Version</th><th>State</th><th>Lookback</th><th>Threshold</th><th>Priority</th><th>Drafted / approved</th><th /></tr></thead>
            <tbody>{vs.map((r) => <tr key={r.version}><td>v{r.version}</td><td><St s={r.state} /></td><td>{r.params.lookbackDays} d</td><td>{r.params.threshold}</td><td><Prio p={r.priority} /></td><td>{r.draftedBy} / {r.approvedBy ?? '—'}</td>
              <td>{gov && <span style={{ display: 'flex', gap: 4 }}>
                {r.state === 'Draft' && <button className="btn sm primary" onClick={() => rule(`${id}@${r.version}`, 'approve')}>Approve…</button>}
                {r.state === 'Active' && <button className="btn sm" disabled={e.reason.trim().length < 5} onClick={() => rule(`${id}@${r.version}`, 'disable', { reason: e.reason })}>Disable…</button>}
                {r.state === 'Disabled' && <button className="btn sm" disabled={e.reason.trim().length < 5} onClick={() => rule(`${id}@${r.version}`, 'enable', { reason: e.reason })}>Enable…</button>}
                {['Active', 'Disabled', 'Draft'].includes(r.state) && <button className="btn sm danger" disabled={e.reason.trim().length < 5} onClick={() => rule(`${id}@${r.version}`, 'revoke', { reason: e.reason })}>Revoke…</button>}
              </span>}</td></tr>)}</tbody></table></div>
          {gov && act && <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 6 }}>
            <input className="input" style={{ width: 110 }} aria-label={`${id} lookback days`} value={e.lookbackDays} onChange={(x) => setEdit({ ...edit, [id]: { ...e, lookbackDays: x.target.value } })} />
            <input className="input" style={{ width: 90 }} aria-label={`${id} threshold`} value={e.threshold} onChange={(x) => setEdit({ ...edit, [id]: { ...e, threshold: x.target.value } })} />
            <input className="input" style={{ flex: 1, minWidth: 180 }} aria-label={`${id} reason`} placeholder="Reason (required)" value={e.reason} onChange={(x) => setEdit({ ...edit, [id]: { ...e, reason: x.target.value } })} />
            <button className="btn sm" disabled={e.reason.trim().length < 5} onClick={() => rule(`${id}@${act.version}`, 'draft', { lookbackDays: Number(e.lookbackDays), threshold: Number(e.threshold), reason: e.reason })}>Draft new version…</button>
          </div>}
        </section>;
      })}
    </div>
  );
}

function Models() {
  const db = useDb();
  const [cut, setCut] = useState(30);
  const ev = useMemo(() => evaluateBaseline(db, db.clockMs - cut * DAY), [db, cut]);
  const m = db.modelVersions[0];
  const pct = (v: number | null) => (v === null ? 'n/a' : `${Math.round(v * 100)}%`);
  return (
    <div className="page eq bd">
      <PageTitle icon={<BrainCircuit size={20} strokeWidth={1.5} />} title="Models and evaluation" sub="Synthetic sandbox only. No model is approved for advisory or production use." />
      <Tabs current="intelligence/models" />
      <Strip />
      {m && <section className="card" style={{ marginBottom: 8 }}>
        <h2 className="card-title">{m.id} · {m.name} <span className="badge tel-na">{m.mode}</span></h2>
        <ul className="rp-list"><li>Target: {m.target} within {m.horizonDays} days</li><li>Label: {m.labelDefinition}</li><li>Features: {m.features.join('; ')}</li><li>Cohort: {m.cohort}</li><li>Approval: {m.approval}</li><li className="faint">{m.notes}</li></ul>
      </section>}
      <section className="card">
        <h2 className="card-title">Temporal evaluation (features before cutoff only)</h2>
        <label style={{ fontSize: 13 }}>Cutoff <select className="input" style={{ width: 'auto', display: 'inline-block' }} value={cut} onChange={(e) => setCut(Number(e.target.value))}>{[30, 45, 60].map((d) => <option key={d} value={d}>{d} days ago</option>)}</select></label>
        <section className="kpis eq-kpis" aria-label="Evaluation" style={{ marginTop: 8 }}>
          {kpi('Assets', ev.n, `cutoff ${fmtDate(ev.cutoff)}`)}{kpi('Positive outcomes', ev.positives, `within ${ev.horizonDays} days`)}{kpi('Precision', pct(ev.precision), `${ev.tp} TP · ${ev.fp} FP`)}{kpi('Recall', pct(ev.recall), `${ev.fn} missed`)}
        </section>
        <div className={`callout ${ev.sufficient ? '' : 'warn'}`}>{ev.note} Leakage check: {ev.leakageFree ? 'passed (no feature after the cutoff)' : 'failed'}.</div>
      </section>
    </div>
  );
}

/** M15 router. */
export function IntelligencePage({ sub }: { sub: string }) {
  const { user } = useApp();
  if (!can(user.role, 'intel.view')) return <NoAccess />;
  const [, a = '', b = ''] = sub.split('?')[0].split('/');
  if (a === 'queue') return <Queue />;
  if (a === 'signal' && b) return <SignalDetail id={b} />;
  if (a === 'asset' && b) return <AssetIntel id={b} />;
  if (a === 'data') return <DataQuality />;
  if (a === 'cases') return <Cases />;
  if (a === 'rules') return <Rules />;
  if (a === 'models') return <Models />;
  return <Overview />;
}
