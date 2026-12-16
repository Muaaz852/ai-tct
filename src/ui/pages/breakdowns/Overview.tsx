import { AlertOctagon, ChevronLeft, ChevronRight, Download, PlusCircle, Search, Sparkles, X } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { fmtDateTime, fmtDuration, HOUR, ms, nowISO, nowMs } from '../../../domain/clock';
import {
  INCIDENT_STATES, PRIORITIES, incChannel, incidentCommitment, incidentMetrics, incidentState, incPriority, linkedJobs, nextAction, queryIncidents, reportVisible, type IncidentFilters,
} from '../../../domain/incidents';
import { can, siteScope } from '../../../domain/rbac';
import { useApp, useDb } from '../../app-state';
import { Empty, SimTag } from '../../components/primitives';
import { custName, downloadCsv, go, ModeStrip, PageTitle, siteName } from '../equipment/common';
import { BdTabs, IncidentBadges, isReporterOnly, StateBadge, userName } from './common';

const KEY = 'tct-gse-demo:incidents:v1';
interface St { f: IncidentFilters; page: number; size: number }
const load = (): St => { try { return { f: {}, page: 1, size: 15, ...JSON.parse(sessionStorage.getItem(KEY) ?? '{}') }; } catch { return { f: {}, page: 1, size: 15 }; } };
const CHANNELS = ['Service desk', 'Customer portal', 'Technician mobile', 'Fleet event', 'Supervisor'];

export default function Overview() {
  const { user } = useApp();
  if (isReporterOnly(user.role)) return <MyReports />;
  return <Queue />;
}

function Queue() {
  const db = useDb();
  const { user, requestAction, openDrawer } = useApp();
  const [st, setSt] = useState<St>(load);
  useEffect(() => { try { sessionStorage.setItem(KEY, JSON.stringify(st)); } catch { /* ignore */ } }, [st]);
  const f = st.f;
  const setF = (p: Partial<IncidentFilters>) => setSt((s) => ({ ...s, page: 1, f: { ...s.f, ...p } }));
  const rows = useMemo(() => queryIncidents(db, user, f), [db, user, JSON.stringify(f)]);
  const sites = siteScope(user, db);
  const scope = { siteIds: f.siteIds?.length ? f.siteIds : sites, period: 'today' as const, customerId: f.customerId };
  const m = incidentMetrics(db, user, scope);
  const pages = Math.max(1, Math.ceil(rows.length / st.size));
  const page = Math.min(st.page, pages);
  const shown = rows.slice((page - 1) * st.size, page * st.size);
  const applied = Object.entries(f).filter(([k, v]) => v != null && v !== '' && !(Array.isArray(v) && !v.length) && k !== 'q' && !(k === 'view' && v === 'active'));
  const needTriage = queryIncidents(db, user, { ...f, view: 'active' }).filter((x) => ['Reported', 'Awaiting Information'].includes(incidentState(db, x)));
  const label = (k: string, v: unknown) => k === 'siteIds' ? `Site: ${(v as string[]).map((s) => siteName(db, s)).join(', ')}` : k === 'customerId' ? `Customer: ${custName(db, String(v))}` : k === 'owner' ? (v === 'none' ? 'No owner' : `Owner: ${userName(db, String(v))}`) : k === 'escalated' ? 'Escalated' : k === 'blocker' ? 'Blocked' : k === 'view' ? `View: ${v}` : `${k[0].toUpperCase()}${k.slice(1)}: ${String(v)}`;
  const quick: [string, string, Partial<IncidentFilters>, number][] = [
    ['all', 'All active', {}, m.active],
    ['triage', 'Needs triage', { state: 'Reported' }, needTriage.length],
    ['crit', 'Critical', { priority: 'Critical' }, rows.filter((x) => incPriority(x) === 'Critical').length],
    ['blocked', 'Blocked', { blocker: true }, m.blocked],
    ['verif', 'Awaiting verification', { state: 'Awaiting Verification' }, m.awaitingVerification],
    ['esc', 'Escalated', { escalated: true }, db.escalations.filter((e) => !e.acknowledgedAt && rows.some((x) => x.id === e.incidentId)).length],
    ['hist', 'History', { view: 'history' }, 0],
  ];
  const isQuick = (q: Partial<IncidentFilters>) => JSON.stringify(q) === JSON.stringify(Object.fromEntries(Object.entries(f).filter(([k, v]) => k !== 'q' && v != null && v !== '')));
  const exportCsv = () => downloadCsv(`incidents-${new Date().toISOString().slice(0, 10)}.csv`, [
    ['Incident', 'Asset', 'Site', 'Customer', 'Channel', 'Priority', 'State', 'Owner', 'Reported', 'Linked jobs', 'Next action'],
    ...rows.map((x) => [x.id, x.assetId, siteName(db, x.siteId), custName(db, x.customerId), incChannel(x), incPriority(x), incidentState(db, x), userName(db, x.ownerUserId), x.reportedAt, linkedJobs(db, x).map((w) => w.id).join(' '), nextAction(db, x)]),
  ]);
  const headline = `${m.active} active incident${m.active === 1 ? '' : 's'}.`;
  const sub2 = needTriage.length ? `${needTriage.length} need${needTriage.length === 1 ? 's' : ''} triage` : 'All triaged';

  return (
    <div className="page eq bd">
      <PageTitle icon={<AlertOctagon size={20} strokeWidth={1.5} />} title={<>{headline} <span className="muted-serif">{sub2}{m.blocked ? `, ${m.blocked} blocked` : ''}.</span></>}
        sub="Report faults, triage them and follow each repair job until the equipment is back in service."
        actions={<>
          <button className="btn" onClick={() => openDrawer({ type: 'copilot', question: 'Which breakdowns need my attention, and which are blocked by parts?' })}><Sparkles size={15} />Ask Copilot</button>
          <button className="btn" onClick={exportCsv} title="Exports only incidents you are authorized to see, with current filters"><Download size={15} />Export</button>
          {can(user.role, 'incident.report') && <a className="btn primary" href="#breakdowns/new"><PlusCircle size={15} />Report a fault</a>}
        </>} />
      <BdTabs current="breakdowns" counts={{ breakdowns: m.active, 'breakdowns/events': m.pendingCorrelations, 'breakdowns/triage': needTriage.length }} />
      <ModeStrip />

      <section className="kpis eq-kpis" aria-label="Incident summary">
        <button className="kpi" onClick={() => setSt((s) => ({ ...s, page: 1, f: { state: 'Reported' } }))}><div className="k-label">New or untriaged</div><div className="k-val">{m.newUntriaged}</div><div className="k-sub">{m.pendingReports} report{m.pendingReports === 1 ? '' : 's'} awaiting identification · {m.pendingCorrelations} correlation review{m.pendingCorrelations === 1 ? '' : 's'}</div></button>
        <button className="kpi" onClick={() => setSt((s) => ({ ...s, page: 1, f: {} }))}><div className="k-label">Active incidents</div><div className="k-val">{m.active}</div><div className="k-sub">{m.criticalHigh} critical or high · {m.noOwner} without owner</div></button>
        <button className="kpi" onClick={() => setF({ blocker: true })}><div className="k-label">Blocked</div><div className="k-val">{m.blocked}</div><div className="k-sub">{m.inProgress} in progress · {m.awaitingVerification} awaiting verification</div></button>
        <div className="kpi"><div className="k-label">Open downtime on incident assets</div><div className="k-val">{Math.round(m.downtimeHours)}<small> h</small></div><div className="k-sub">{m.downAssets} asset{m.downAssets === 1 ? '' : 's'} with an open interval (snapshot)</div></div>
        <div className="kpi"><div className="k-label">Demo commitments at risk</div><div className="k-val">{m.commitmentsAtRisk}</div><div className="k-sub">Example targets, not contractual · resolved today {m.resolvedInPeriod}</div></div>
      </section>

      <section className="card" aria-label="Incident queue">
        <div className="reg-search">
          <label className="search-field"><Search size={15} /><input className="input" placeholder="Search incident, asset, job, code or symptom" value={f.q ?? ''} onChange={(e) => setF({ q: e.target.value })} aria-label="Search incidents" /></label>
          <select className="select" aria-label="Site" value={f.siteIds?.[0] ?? ''} onChange={(e) => setF({ siteIds: e.target.value ? [e.target.value] : undefined })}>
            <option value="">All my sites</option>{sites.map((s) => <option key={s} value={s}>{siteName(db, s)}</option>)}</select>
          <select className="select" aria-label="Customer" value={f.customerId ?? ''} onChange={(e) => setF({ customerId: e.target.value || undefined })}>
            <option value="">All customers</option>{db.customers.filter((c) => c.siteIds.some((s) => sites.includes(s))).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</select>
          <select className="select" aria-label="State" value={f.state ?? ''} onChange={(e) => setF({ state: e.target.value || undefined })}>
            <option value="">Any state</option>{INCIDENT_STATES.map((s) => <option key={s}>{s}</option>)}</select>
          <select className="select" aria-label="Priority" value={f.priority ?? ''} onChange={(e) => setF({ priority: e.target.value || undefined })}>
            <option value="">Any priority</option>{PRIORITIES.map((p) => <option key={p}>{p}</option>)}</select>
          <select className="select" aria-label="Channel" value={f.channel ?? ''} onChange={(e) => setF({ channel: e.target.value || undefined })}>
            <option value="">Any channel</option>{CHANNELS.map((c) => <option key={c}>{c}</option>)}</select>
          <select className="select" aria-label="Owner" value={f.owner ?? ''} onChange={(e) => setF({ owner: e.target.value || undefined })}>
            <option value="">Any owner</option><option value="none">No owner</option>{db.users.filter((u) => u.role !== 'customer').map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}</select>
        </div>
        <div className="pills" role="group" aria-label="Quick views">
          {quick.map(([k, l, q, n]) => <button key={k} className="pill" aria-pressed={isQuick(q)} onClick={() => setSt((s) => ({ ...s, page: 1, f: { q: s.f.q, ...q } }))}>{l}{k !== 'hist' && <span className="pill-n">{n}</span>}</button>)}
        </div>
        {applied.length > 0 && (
          <div className="chips">
            {applied.map(([k, v]) => <button key={k} className="chip" onClick={() => setF({ [k]: undefined } as never)} aria-label={`Remove filter ${label(k, v)}`}>{label(k, v)} <X size={11} /></button>)}
            <button className="linkbtn" onClick={() => setSt((s) => ({ ...s, page: 1, f: {} }))}>Reset filters</button>
          </div>
        )}
        <div className="faint" style={{ fontSize: 12 }} aria-live="polite">{rows.length} incident{rows.length === 1 ? '' : 's'} · {f.view === 'history' || f.view === 'all' ? 'all records' : 'active now (snapshot)'} · sorted by priority, then newest</div>

        {shown.length ? (
          <div className="tbl-wrap">
            <table className="tbl inc-tbl">
              <thead><tr><th>Incident</th><th>Asset · site</th><th>What was reported</th><th>Priority · state</th><th>Owner</th><th>Age</th><th>Linked work</th><th>Commitment</th><th>Next action</th><th><span className="sr-only">Actions</span></th></tr></thead>
              <tbody>
                {shown.map((x) => {
                  const c = incidentCommitment(db, x);
                  const jobs = linkedJobs(db, x);
                  const esc = db.escalations.filter((e) => e.incidentId === x.id && !e.acknowledgedAt);
                  return (
                    <tr key={x.id} className="click" onClick={() => go(`breakdowns/${x.id}`)}>
                      <td><a className="mono strong" href={`#breakdowns/${x.id}`} onClick={(e) => e.stopPropagation()}>{x.id}</a><div className="faint" style={{ fontSize: 12 }}>{incChannel(x)}</div>{esc.length > 0 && <span className="badge pr-Critical" style={{ marginTop: 4 }} title={esc.map((e) => e.reason).join(' ')}>Escalated</span>}</td>
                      <td><span className="mono">{x.assetId}</span><div className="faint" style={{ fontSize: 12 }}>{siteName(db, x.siteId)}{x.customerId ? ` · ${custName(db, x.customerId)}` : ''}</div></td>
                      <td className="wrap-cell">{x.symptom}</td>
                      <td><div className="badge-col"><IncidentBadges db={db} f={x} /></div></td>
                      <td>{x.ownerUserId ? userName(db, x.ownerUserId) : <span className="txt-warn">No owner</span>}</td>
                      <td className="nowrap num">{fmtDuration((nowMs() - ms(x.reportedAt)) / HOUR)}</td>
                      <td className="mono" style={{ fontSize: 12 }}>{jobs.length ? jobs.map((w) => <div key={w.id}>{w.id} <span className="faint">{w.status}</span></div>) : <span className="faint">None</span>}</td>
                      <td className="nowrap">{c ? <span className={c.state === 'Overdue' || c.state === 'At risk' ? 'txt-bad' : ''} title={`${c.source} (demo)`}>{c.state}<div className="faint" style={{ fontSize: 12 }}>{fmtDateTime(c.dueAt)}</div></span> : <span className="faint">—</span>}</td>
                      <td className="wrap-cell" style={{ fontSize: 12.5 }}>{nextAction(db, x)}</td>
                      <td onClick={(e) => e.stopPropagation()} className="nowrap">
                        {!x.acknowledgedAt && x.status === 'Open' && can(user.role, 'incident.acknowledge') && <button className="btn sm" onClick={() => requestAction({ input: { actionType: 'acknowledge_incident', target: { kind: 'fault', id: x.id } }, title: `${x.id} · ${x.assetId}` })}>Acknowledge</button>}
                        {!x.triagedAt && can(user.role, 'incident.triage') && ['Open'].includes(x.status) && <a className="btn sm" href={`#breakdowns/${x.id}/triage`}>Triage</a>}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ) : <Empty>No incidents match these filters in your authorized scope. <button className="linkbtn" onClick={() => setSt((s) => ({ ...s, f: {} }))}>Reset filters</button></Empty>}

        <div className="pager">
          <span className="faint">Showing {rows.length ? (page - 1) * st.size + 1 : 0}–{Math.min(page * st.size, rows.length)} of {rows.length}</span>
          <select className="select" aria-label="Rows per page" value={st.size} onChange={(e) => setSt((s) => ({ ...s, size: Number(e.target.value), page: 1 }))}>{[15, 25, 50].map((n) => <option key={n} value={n}>{n} per page</option>)}</select>
          <button className="btn sm icon" aria-label="Previous page" disabled={page <= 1} onClick={() => setSt((s) => ({ ...s, page: page - 1 }))}><ChevronLeft size={14} /></button>
          <span className="mono" style={{ fontSize: 12 }}>{page} / {pages}</span>
          <button className="btn sm icon" aria-label="Next page" disabled={page >= pages} onClick={() => setSt((s) => ({ ...s, page: page + 1 }))}><ChevronRight size={14} /></button>
        </div>
        <p className="faint" style={{ fontSize: 12, margin: 0 }}>Counts are a snapshot of active incidents as of {fmtDateTime(nowISO())} (demo clock). Priority shown as provisional until a supervisor confirms triage. <SimTag>Simulated AI proposals</SimTag></p>
      </section>
    </div>
  );
}

/** Reporter view (customer, technician, storekeeper): own reports and receipts only. */
function MyReports() {
  const db = useDb();
  const { user } = useApp();
  const reports = db.reports.filter((r) => reportVisible(db, user, r) && (r.reporterUserId === user.id || user.role === 'customer')).sort((a, b) => b.receivedAt.localeCompare(a.receivedAt));
  const incidents = user.role === 'customer' ? queryIncidents(db, user, { view: 'all' }) : [];
  return (
    <div className="page eq bd">
      <PageTitle icon={<AlertOctagon size={20} strokeWidth={1.5} />} title={user.role === 'customer' ? 'Your equipment cases' : 'My fault reports'}
        sub={user.role === 'customer' ? `Cases for ${custName(db, user.customerScope)} only. Internal notes, technician names and costs are not shown.` : 'Reports you submitted and their routing. Supervisors triage and decide the next step.'}
        actions={<a className="btn primary" href="#breakdowns/new"><PlusCircle size={15} />Report a fault</a>} />
      <BdTabs current="breakdowns" />
      {user.role === 'customer' && (
        <section className="card" aria-label="Cases">
          <div className="card-h"><h2>Cases</h2></div>
          {incidents.length ? (
            <div className="tbl-wrap"><table className="tbl">
              <thead><tr><th>Case</th><th>Equipment</th><th>Received</th><th>Status</th></tr></thead>
              <tbody>{incidents.map((x) => <tr key={x.id} className="click" onClick={() => go(`breakdowns/${x.id}`)}><td><a className="mono strong" href={`#breakdowns/${x.id}`}>{x.id}</a></td><td className="mono">{x.assetId}</td><td>{fmtDateTime(x.reportedAt)}</td><td><StateBadge s={incidentState(db, x)} /></td></tr>)}</tbody>
            </table></div>
          ) : <Empty>No cases for your account.</Empty>}
        </section>
      )}
      <section className="card" aria-label="Reports">
        <div className="card-h"><h2>Submitted reports</h2></div>
        {reports.length ? (
          <div className="tbl-wrap"><table className="tbl">
            <thead><tr><th>Receipt</th><th>Equipment</th><th>Received</th><th>What you reported</th><th>Routing</th></tr></thead>
            <tbody>{reports.map((r) => <tr key={r.id}><td className="mono strong">{r.id}</td><td className="mono">{r.assetId ?? <span className="faint">Not identified</span>}</td><td className="nowrap">{fmtDateTime(r.receivedAt)}</td><td className="wrap-cell">{r.symptom}</td>
              <td>{r.validation === 'Needs information' ? <span className="badge sev-Medium">Awaiting information</span> : r.incidentId ? (user.role === 'customer' ? <a href={`#breakdowns/${r.incidentId}`}>Case {r.incidentId}</a> : `Incident ${r.incidentId}`) : <span className="badge sev-Low">Under review</span>}</td></tr>)}</tbody>
          </table></div>
        ) : <Empty>No reports yet. Use Report a fault to send one.</Empty>}
      </section>
    </div>
  );
}
