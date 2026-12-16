import { isTelemetryStale } from '../../domain/equipment';
/**
 * M01 Command Center (S01–S06). One scrolling overview in the order of M01 §4.2.
 * Every number comes from domain/metrics predicates over the shared store, and
 * every card opens the matching drill-down list.
 */
import { AlertTriangle, Download, LayoutDashboard, ChevronDown, ExternalLink, MoreHorizontal, RefreshCw, Search, Sparkles, Users } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { activeProvider } from '../../ai/llm';
import { ensureDailyBriefing, generateBriefing, latestBriefing } from '../../ai/agents';
import { fmtDateTime, fmtDay, fmtDuration, fmtTime, HOUR, ms, nowISO, nowMs } from '../../domain/clock';
import {
  availabilityCounts, awaitingReview, candidatesFor, closedInPeriod, commitments, currentDowntime, downtime, fmtPct, holdSince, openIncidents, partsBlocked,
  pmCompliance, pmRows, repairTurnaround, rosterCounts, scopedWorkOrders, siteSummary, unassigned, woStatusCounts, workload, fleetStatus, type Scope,
} from '../../domain/metrics';
import { can } from '../../domain/rbac';
import type { Availability, DB, WOStatus } from '../../domain/types';
import { AVAILABILITY_ORDER, OPEN_STATUSES } from '../../domain/workflow';
import { CATEGORIES, detectExceptions, SEVERITY_ORDER, type ExceptionItem } from '../../services/exceptions';
import { useApp, useDb } from '../app-state';
import { GuidedDemoButton } from '../components/GuidedDemo';
import { useExceptionActions } from '../components/Overlays';
import { AV_COLOR, AvailabilityBadge, Empty, Meter, RefChip, SeverityBadge, SimTag, WOBadge } from '../components/primitives';

const siteShort = (db: DB, id?: string) => db.sites.find((s) => s.id === id)?.name.replace('Demo ', '') ?? '—';
const periodText = (s: Scope) => (s.period === 'today' ? 'today' : s.period === '7d' ? 'last 7 days' : s.period === '30d' ? 'last 30 days' : `${s.customFrom} to ${s.customTo}`);

export default function CommandCenter() {
  const db = useDb();
  const { scope, user, refresh, refreshedAt, toast } = useApp();
  const av = availabilityCounts(db, scope);
  const ex = detectExceptions(db, scope);
  const crit = ex.filter((e) => e.priority === 'Critical');
  const brief = latestBriefing(db, scope);
  const exportCsv = () => {
    const rows = [['Priority', 'Issue', 'Asset', 'Category', 'Site', 'Status', 'Next action'], ...ex.map((e) => [e.priority, e.title, e.assetId ?? '', e.category, siteShort(db, e.siteId), e.status, e.nextAction])];
    const csv = rows.map((r) => r.map((c) => `"${String(c).replace(/"/g, '""')}"`).join(',')).join('\n');
    const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }));
    const a = document.createElement('a'); a.href = url; a.download = 'command-center-queue.csv'; a.click(); URL.revokeObjectURL(url);
    toast('ok', `Exported ${ex.length} queue items (demo data).`);
  };
  return (
    <div className="page cc cc2">
      <header className="cc-head">
        <div className="ptitle-icon" aria-hidden><LayoutDashboard size={20} strokeWidth={1.5} /></div>
        <div className="cc-title">
          <h1 className="display"><em>Command</em> Center</h1>
          <p className="muted">Fleet readiness and what needs you today · demo snapshot {fmtDateTime(nowISO())}</p>
        </div>
        <div className="cc-actions">
          <div className="cc-fresh"><span>Last refreshed</span><b className="mono">{fmtTime(new Date(refreshedAt ?? Date.now()).toISOString())}</b></div>
          <GuidedDemoButton />
          <button className="btn" onClick={refresh}><RefreshCw size={14} />Refresh</button>
          <button className="btn primary" onClick={exportCsv}><Download size={14} />Export</button>
        </div>
      </header>
      <section className={`cc-hero ${crit.length ? 'warn' : ''}`} aria-label="Today at a glance">
        <div className="hero-main">
          <span className="hero-tag"><Sparkles size={13} /> Today at a glance</span>
          <p className="hero-line">{av.total === 0 ? 'No equipment in this scope.' : <><b>{av.operational} of {av.total}</b> units are ready. {crit.length ? <><b className="err-t">{crit.length} critical issue{crit.length === 1 ? '' : 's'}</b> need{crit.length === 1 ? 's' : ''} action.</> : 'No critical issues.'}</>}</p>
          {brief && <p className="hero-sub">{brief.headline}</p>}
        </div>
        {can(user.role, 'briefing.generate') && <a className="btn sm" href="#operations-briefing">Read AI briefing</a>}
      </section>
      <KpiStrip db={db} />
      <div className="grid cc-row">
        <div className="span-7"><DowntimePanel db={db} /></div>
        <div className="span-5"><AttentionList items={ex} /></div>
      </div>
      <SiteReadiness db={db} />
      <div className="cc-tier-h"><h2>Operations detail</h2><span className="faint">Live snapshot of work, people, commitments and systems</span></div>
      <div className="cc-tier">
        <WoDonut db={db} />
        <PmCard db={db} />
        <WorkloadCard db={db} />
        <CommitmentsCard db={db} />
        <SystemCard db={db} />
        <ActivityFeed db={db} limit={6} />
      </div>
    </div>
  );
}

// ---------------- compact dashboard widgets ----------------
function Spark({ data, color = 'var(--accent)' }: { data: number[]; color?: string }) {
  const W = 160, H = 34, max = Math.max(1, ...data), n = Math.max(1, data.length - 1);
  const pts = data.map((v, i) => [(i / n) * W, H - 3 - (v / max) * (H - 8)] as const);
  const d = pts.map(([x, y], i) => `${i ? 'L' : 'M'}${x.toFixed(1)},${y.toFixed(1)}`).join(' ');
  return (
    <svg className="spark" viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" aria-hidden>
      <path d={`${d} L${W},${H} L0,${H} Z`} fill={color} opacity=".12" />
      <path d={d} fill="none" stroke={color} strokeWidth="1.6" vectorEffect="non-scaling-stroke" />
    </svg>
  );
}
const dayBuckets = (times: string[], days = 7) => {
  const end = nowMs(); const out = new Array(days).fill(0);
  for (const t of times) { const k = days - 1 - Math.floor((end - Date.parse(t)) / (24 * HOUR)); if (k >= 0 && k < days) out[k]++; }
  return out;
};
function MiniBar({ value, max, color = 'var(--accent)' }: { value: number; max: number; color?: string }) {
  return <div className="minibar" aria-hidden><i style={{ width: `${Math.min(100, (value / Math.max(1, max)) * 100)}%`, background: color }} /></div>;
}
interface KC { label: string; value: string; sub: string; kpi: string; title: string; tone?: 'alert' | 'warn'; tag: string; spark?: number[]; bar?: { v: number; m: number } }
function KpiStrip({ db }: { db: DB }) {
  const { scope, openDrawer } = useApp();
  const av = availabilityCounts(db, scope);
  const wo = woStatusCounts(db, scope);
  const pm = pmRows(db, scope);
  const inc = openIncidents(db, scope);
  const dt = downtime(db, { ...scope, period: scope.period === 'today' ? '7d' : scope.period });
  const faultsDay = dayBuckets(db.faults.filter((f) => scope.siteIds.includes(f.siteId)).map((f) => f.reportedAt));
  const woDay = dayBuckets(scopedWorkOrders(db, scope).map((w) => w.createdAt));
  const items: KC[] = [
    { label: 'Operational readiness', value: fmtPct(av.pct, av.pct != null && av.pct % 1 ? 1 : 0), sub: `${av.operational} of ${av.total} units available or in use`, kpi: 'assets:ready', title: 'Ready assets', tag: 'Snapshot', bar: { v: av.operational, m: av.total } },
    { label: 'Open breakdowns', value: String(inc.length), sub: `${av.unavailable} assets unavailable`, kpi: 'breakdowns', title: 'Open breakdown incidents', tag: 'Snapshot', tone: inc.length ? 'alert' : undefined, spark: faultsDay },
    { label: 'Open work orders', value: String(wo.total), sub: `${partsBlocked(db, scope).length} blocked by parts`, kpi: 'wo:open', title: 'Open work orders', tag: 'Snapshot', spark: woDay },
    { label: 'PM overdue', value: String(pm.filter((r) => r.state === 'Overdue').length), sub: `${pm.filter((r) => r.state === 'Due today').length} more due today`, kpi: 'pm:overdue', title: 'PM overdue', tag: 'Snapshot', tone: pm.some((r) => r.state === 'Overdue') ? 'warn' : undefined, bar: { v: pm.filter((r) => r.state === 'Overdue').length, m: Math.max(1, pm.length) } },
    { label: 'Downtime, last 7 days', value: `${dt.totalHours.toFixed(0)} h`, sub: `${dt.unplannedHours.toFixed(0)} h unplanned`, kpi: 'current', title: 'Current downtime', tag: 'Period', spark: dt.buckets.map((b) => b.hours) },
  ];
  return (
    <section className="kpi-strip" aria-label="Key indicators">
      {items.map((k) => (
        <button key={k.label} className={`kpi cc-kpi ${k.tone ?? ''}`} onClick={() => openDrawer({ type: 'list', title: k.title, subtitle: `${k.tag} · drill-down`, kpi: k.kpi })} aria-label={`${k.label}: ${k.value}`}>
          <span className="k-label">{k.label}<span className="k-kind Snapshot">{k.tag}</span></span>
          <span className="k-val">{k.value}</span>
          <span className="k-sub">{k.sub}</span>
          {k.spark ? <Spark data={k.spark} color={k.tone === 'alert' ? 'var(--critical)' : k.tone === 'warn' ? 'var(--warning)' : 'var(--accent)'} /> : k.bar ? <MiniBar value={k.bar.v} max={k.bar.m} color={k.tone === 'alert' ? 'var(--critical)' : k.tone === 'warn' ? 'var(--warning)' : 'var(--accent)'} /> : null}
        </button>
      ))}
    </section>
  );
}

function ReadinessFunnel({ db }: { db: DB }) {
  const { scope, openDrawer } = useApp();
  const av = availabilityCounts(db, scope);
  const rows = AVAILABILITY_ORDER.map((a) => ({ a, n: av.counts[a] }));
  const top = Math.max(1, ...rows.map((r) => r.n));
  return (
    <section className="card" aria-label="Readiness funnel">
      <div className="card-h"><h2>Readiness by status</h2><span className="sp faint mono" style={{ fontSize: 12 }}>{av.operational}/{av.total} ready</span></div>
      <p className="faint" style={{ fontSize: 12, margin: 0 }}>Active assets in scope, by availability status.</p>
      <div className="funnel">
        {rows.map((r) => (
          <button key={r.a} className="fn-row" onClick={() => openDrawer({ type: 'list', title: `Assets: ${r.a}`, subtitle: 'Snapshot · drill-down', kpi: `assets:${r.a}` })}>
            <span className="fn-l"><i style={{ background: AV_COLOR[r.a] }} />{r.a === 'Awaiting Authorized Release' ? 'Awaiting release' : r.a}</span>
            <span className="fn-n mono">{r.n}<small>{av.total ? `${Math.round((r.n / av.total) * 100)}%` : '–'}</small></span>
            <span className="fn-bar"><i style={{ width: `${(r.n / top) * 100}%`, background: AV_COLOR[r.a] }} /></span>
          </button>))}
      </div>
    </section>
  );
}

function WoDonut({ db }: { db: DB }) {
  const { scope, openDrawer } = useApp();
  const c = woStatusCounts(db, scope);
  const COL: Record<string, string> = { Draft: 'var(--text-3)', Triaged: '#c9a063', Assigned: '#8a6a3a', 'In Progress': 'var(--st-inuse)', 'On Hold': 'var(--warning)', 'Awaiting Review': 'var(--st-release)', 'Correction Required': 'var(--critical)', 'Completed by Technician': 'var(--st-available)' };
  const rows = OPEN_STATUSES.map((st: WOStatus) => ({ st, n: c.counts[st] ?? 0 })).filter((r) => r.n > 0);
  const total = rows.reduce((n, r) => n + r.n, 0);
  const R = 52, C = 2 * Math.PI * R; let acc = 0;
  return (
    <section className="card" aria-label="Open work orders by status">
      <div className="card-h"><h2>Open work orders by status</h2><span className="sp faint mono" style={{ fontSize: 12 }}>{total} open</span></div>
      <div className="donut-wrap">
        <svg viewBox="0 0 140 140" className="donut" role="img" aria-label={`${total} open work orders`}>
          <circle cx="70" cy="70" r={R} fill="none" stroke="var(--bg-hover)" strokeWidth="18" />
          {rows.map((r) => { const len = (r.n / Math.max(1, total)) * C; const el = <circle key={r.st} cx="70" cy="70" r={R} fill="none" stroke={COL[r.st] ?? 'var(--accent)'} strokeWidth="18" strokeDasharray={`${len} ${C - len}`} strokeDashoffset={-acc} transform="rotate(-90 70 70)" />; acc += len; return el; })}
          <text x="70" y="68" textAnchor="middle" className="donut-n">{total}</text><text x="70" y="86" textAnchor="middle" className="donut-l">open jobs</text>
        </svg>
        <div className="dn-list">
          {rows.map((r) => (
            <button key={r.st} className="dn-row" onClick={() => openDrawer({ type: 'list', title: `Work orders: ${r.st}`, subtitle: 'Snapshot · drill-down', kpi: `wo:${r.st}` })}>
              <span className="dn-l"><i style={{ background: COL[r.st] }} />{r.st}</span><span className="mono dn-n">{r.n}</span><span className="faint dn-p">{Math.round((r.n / Math.max(1, total)) * 100)}%</span>
            </button>))}
        </div>
      </div>
    </section>
  );
}

function TopDowntime({ db }: { db: DB }) {
  const { scope, openDrawer } = useApp();
  const s: Scope = scope.period === 'today' ? { ...scope, period: '7d' } : scope;
  const dt = downtime(db, s);
  const rows = [...dt.perAsset].sort((a, b) => b.hours - a.hours).slice(0, 5);
  const top = Math.max(1, ...rows.map((r) => r.hours));
  return (
    <section className="card" aria-label="Top downtime assets">
      <div className="card-h"><h2>Top downtime assets</h2><span className="sp faint" style={{ fontSize: 12 }}>{periodText(s)}</span></div>
      <p className="faint" style={{ fontSize: 12, margin: 0 }}>Ranked by merged downtime hours in the period.</p>
      {rows.length === 0 ? <Empty>No downtime in this period.</Empty> : (
        <ol className="rank">{rows.map((r, i) => (
          <li key={r.assetId}><button onClick={() => openDrawer({ type: 'record', ref: { kind: 'asset', id: r.assetId } })}>
            <span className="rk-i">{i + 1}</span>
            <span className="rk-m"><b className="mono">{r.assetId}</b><span className="rk-bar"><i style={{ width: `${(r.hours / top) * 100}%` }} /></span></span>
            <span className="rk-n mono">{r.hours.toFixed(0)} h<small>{r.unplanned ? `${r.unplanned.toFixed(0)} h unplanned` : 'planned'}</small></span>
          </button></li>))}</ol>)}
    </section>
  );
}

function SiteReadiness({ db }: { db: DB }) {
  const { scope, openDrawer } = useApp();
  const rows = siteSummary(db, scope);
  const siteName = (id: string) => db.sites.find((x) => x.id === id)?.name ?? id;
  return (
    <section className="card" aria-label="Site readiness">
      <div className="card-h"><h2>Readiness by site</h2><span className="sp cc-links"><a href="#equipment">Equipment</a><a href="#breakdowns">Breakdowns</a><a href="#preventive">Preventive</a></span></div>
      <div className="site-grid">
        {rows.map((r) => (
          // div, not button: SegBar holds its own buttons and buttons cannot nest.
          <div key={r.siteId} className="site-card" role="button" tabIndex={0} style={{ cursor: 'pointer' }} onClick={() => openDrawer({ type: 'list', title: `Assets at ${siteName(r.siteId)}`, subtitle: 'Snapshot · drill-down', kpi: 'assets:all' })}
            onKeyDown={(e) => { if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); e.currentTarget.click(); } }}>
            <span className="sc-top"><b>{siteName(r.siteId)}</b><span className="sc-pct">{fmtPct(r.pct, 0)}</span></span>
            <SegBar counts={r.counts} total={r.total} label={siteName(r.siteId)} />
            <span className="sc-sub">{r.operational} of {r.total} ready · {r.openIncidents} breakdown{r.openIncidents === 1 ? '' : 's'} · {r.openJobs} open jobs</span>
          </div>))}
      </div>
    </section>
  );
}

function PmCard({ db }: { db: DB }) {
  const { scope, openDrawer } = useApp();
  const rows = pmRows(db, scope).filter((r) => r.state === 'Overdue' || r.state === 'Due today');
  const over = rows.filter((r) => r.state === 'Overdue').length;
  return (
    <section className="card" aria-label="PM due and overdue">
      <div className="card-h"><h2>PM due and overdue</h2><span className="sp faint mono" style={{ fontSize: 12 }}>{rows.length} items</span></div>
      <div className="duo"><div><b className="err-t">{over}</b><span>Overdue</span></div><div><b>{rows.length - over}</b><span>Due today</span></div></div>
      {rows.length === 0 ? <Empty>No PM due today or overdue.</Empty> : (
        <ul className="mini-list">{rows.slice(0, 4).map((r) => (
          <li key={r.inst.id}><button onClick={() => openDrawer({ type: 'record', ref: { kind: 'pmInstance', id: r.inst.id } })}>
            <span className="mono">{r.asset.id}</span><span className="ml-m faint">{siteShort(db, r.asset.siteId)} · {r.openWorkOrderId ?? 'no job'}</span><span className={r.state === 'Overdue' ? 'err-t' : ''}>{r.state}</span>
          </button></li>))}</ul>)}
      {rows.length > 4 && <button className="linkbtn more-link" onClick={() => openDrawer({ type: 'list', title: 'PM due and overdue', subtitle: 'Snapshot · drill-down', kpi: 'pm:overdue' })}>View all {rows.length}</button>}
    </section>
  );
}

function WorkloadCard({ db }: { db: DB }) {
  const { scope, openDrawer } = useApp();
  const ros = rosterCounts(db, scope);
  const wl = [...workload(db, scope)].sort((a, b) => b.bookedMinutes / Math.max(1, b.capacityMinutes) - a.bookedMinutes / Math.max(1, a.capacityMinutes)).slice(0, 4);
  return (
    <section className="card" aria-label="Technician workload">
      <div className="card-h"><h2>Technician workload</h2><span className="sp faint mono" style={{ fontSize: 12 }}>{ros.onShift} on shift</span></div>
      <div className="duo"><div><b>{ros.available}</b><span>Available</span></div><div><b>{ros.occupied}</b><span>Occupied</span></div></div>
      <ul className="mini-list">{wl.map((x) => (
        <li key={x.tech.id}><button onClick={() => openDrawer({ type: 'record', ref: { kind: 'technician', id: x.tech.id } })}>
          <span>{x.tech.name}</span><span className="ml-m"><Meter value={x.bookedMinutes} max={Math.max(1, x.capacityMinutes)} /></span><span className="mono faint">{x.bookedMinutes}/{x.capacityMinutes}</span>
        </button></li>))}</ul>
      <p className="faint" style={{ fontSize: 12, margin: 0 }}>{ros.bookedMinutes} of {ros.capacityMinutes} shift minutes booked today.</p>
    </section>
  );
}

function CommitmentsCard({ db }: { db: DB }) {
  const { scope, openDrawer } = useApp();
  const rows = commitments(db, scope);
  const risk = rows.filter((c) => c.state === 'Overdue' || c.state === 'At risk');
  return (
    <section className="card" aria-label="Customer commitments at risk">
      <div className="card-h"><h2>Commitments at risk</h2><span className="chip">Demo values</span></div>
      <div className="duo"><div><b className="err-t">{risk.length}</b><span>Overdue or at risk</span></div><div><b>{rows.length}</b><span>Due within 48 h</span></div></div>
      {rows.length === 0 ? <Empty>No commitments due in the next 48 hours.</Empty> : (
        <ul className="mini-list">{rows.slice(0, 4).map((c) => (
          <li key={c.wo.id}><button onClick={() => openDrawer({ type: 'record', ref: { kind: 'workOrder', id: c.wo.id } })}>
            <span>{db.customers.find((x) => x.id === c.wo.customerId)?.name}</span><span className="ml-m mono faint">{c.wo.id}</span>
            <span className={`badge ${c.state === 'Overdue' ? 'sev-Critical' : c.state === 'At risk' ? 'sev-High' : c.state === 'Due soon' ? 'sev-Medium' : 'sev-Low'}`}>{c.state}</span>
          </button></li>))}</ul>)}
    </section>
  );
}

function SystemCard({ db }: { db: DB }) {
  const f = fleetStatus(db);
  const stale = db.assets.filter((a) => a.lifecycle === 'Active' && isTelemetryStale(db, a)).length;
  const ok = f.connection.health === 'Healthy';
  return (
    <section className="card" aria-label="Fleet integration and AI status">
      <div className="card-h"><h2>Fleet integration and AI</h2><span className={`sp badge ${ok ? 'st-Available' : 'sev-Critical'}`}>{f.connection.health}</span></div>
      <dl className="sys-kv">
        <dt>Fleet gateway</dt><dd>Simulated · synced {fmtDateTime(f.connection.lastSyncAt)}</dd>
        <dt>Events recorded</dt><dd className="mono">{f.recorded}</dd>
        <dt>Failed / pending</dt><dd className="mono">{f.failed} / {f.pending}</dd>
        <dt>Stale assets (&gt;24 h)</dt><dd className="mono">{stale}</dd>
        <dt>AI provider</dt><dd>{activeProvider().label.replace(' (deterministic templates)', '')}</dd>
        <dt>Integrations</dt><dd>ADVEEZ / partner APIs not connected (M17)</dd>
      </dl>
    </section>
  );
}

function AttentionList({ items }: { items: ExceptionItem[] }) {
  const { openDrawer } = useApp();
  const db = useDb();
  const [pri, setPri] = useState('');
  const shown = items.filter((e) => !pri || e.priority === pri).slice(0, 5);
  const counts = SEVERITY_ORDER.map((s) => [s, items.filter((e) => e.priority === s).length] as const).filter(([, n]) => n);
  return (
    <section className="card" aria-label="Attention needed">
      <div className="card-h"><h2>Attention needed</h2><span className="sp"><a className="btn sm" href="#operations-queue">View all {items.length}<ExternalLink size={12} /></a></span></div>
      <div className="chips" role="group" aria-label="Priority filter">
        <button className={`chip ${pri === '' ? 'on' : ''}`} onClick={() => setPri('')}>All <span className="badge">{items.length}</span></button>
        {counts.map(([s, n]) => <button key={s} className={`chip ${pri === s ? 'on' : ''}`} onClick={() => setPri(s)}>{s} <span className="badge">{n}</span></button>)}
      </div>
      {shown.length === 0 ? <Empty>Nothing needs attention for this scope.</Empty> : (
        <ul className="attn">{shown.map((e) => (
          <li key={e.key}><button onClick={() => openDrawer({ type: 'exception', key: e.key })}>
            <span className="at-main"><b>{e.title}</b><span className="faint">{e.assetId ?? '—'} · {e.category} · {siteShort(db, e.siteId)} · {fmtDuration((nowMs() - e.since) / HOUR)}</span></span>
            <SeverityBadge s={e.priority} />
          </button></li>))}</ul>)}
    </section>
  );
}

// ---------------- S01: briefing card ----------------
function BriefingCard() {
  const db = useDb();
  const { user, scope, openDrawer, toast } = useApp();
  const b = latestBriefing(db, scope);
  const did = useRef('');
  useEffect(() => {
    const k = `${user.id}|${scope.siteIds.join()}|${scope.customerId}|${scope.typeId}`;
    if (did.current === k) return;
    did.current = k;
    if (!latestBriefing(db, scope)) ensureDailyBriefing(user, scope);
  }, [user.id, scope]);
  const regen = () => {
    const r = generateBriefing(user, scope);
    if ('error' in r) toast('err', r.error); else toast('ok', `Briefing ${r.id} regenerated from current records (data v${r.dataVersion}).`);
  };
  return (
    <section className="card simulated brief" aria-label="AI daily operations briefing">
      <div className="card-h" style={{ flexWrap: 'wrap' }}>
        <span className="ai-mark"><Sparkles size={14} /> AI daily operations briefing</span><SimTag />
        {b && <span className="faint mono" style={{ fontSize: 12 }}>{b.id} · {b.generatedBy === 'User request' ? 'on request' : 'daily automation AR-01'} · {fmtDateTime(b.generatedAt)} · data v{b.dataVersion}</span>}
        <span className="sp" style={{ display: 'flex', gap: 6 }}>
          <button className="btn sm ghost" onClick={regen}><RefreshCw size={13} />Regenerate</button>
          <a className="btn sm" href="#operations-briefing">Expanded briefing</a>
        </span>
      </div>
      {!b ? <div className="muted">Generating from MCP tools…</div> : <>
        {b.dataVersion !== db.dataVersion && <div className="callout warn" style={{ marginBottom: 8 }}><AlertTriangle size={14} /> Records changed after this briefing. Regenerate for current values.</div>}
        <p className="brief-head">{b.headline}</p>
        <div className="chips">
          {b.priorities.slice(0, 3).map((p) => <button key={p.exceptionKey} className="chip on" onClick={() => openDrawer({ type: 'exception', key: p.exceptionKey })}><SeverityBadge s={p.priority} /> {p.title}</button>)}
        </div>
        <p className="faint" style={{ fontSize: 12, margin: '8px 0 0' }}>{b.freshness[0]} Facts are calculated from records; suggestions need confirmation.</p>
      </>}
    </section>
  );
}

// ---------------- KPIs (§6) ----------------
interface K { label: string; value: string; sub?: string; kpi: string; title: string; kind: 'Snapshot' | 'Period'; tone?: 'alert' | 'warn'; def: string }
function Kpis({ db }: { db: DB }) {
  const { scope, openDrawer } = useApp();
  const av = availabilityCounts(db, scope);
  const wo = woStatusCounts(db, scope);
  const pm = pmRows(db, scope);
  const due = pm.filter((r) => r.state === 'Due today').length;
  const over = pm.filter((r) => r.state === 'Overdue').length;
  const inc = openIncidents(db, scope).length;
  const rev = awaitingReview(db, scope).length;
  const cd = currentDowntime(db, scope);
  const com = commitments(db, scope).filter((c) => c.state === 'Overdue' || c.state === 'At risk').length;
  const ros = rosterCounts(db, scope);
  const comp = pmCompliance(db, scope);
  const tt = repairTurnaround(db, scope);
  const pt = periodText(scope);
  const primary: K[] = [
    { label: 'GSE assets in scope', value: String(av.total), sub: 'Active only; retired excluded', kpi: 'assets:all', title: 'Assets in scope', kind: 'Snapshot', def: 'Active assets matching site, customer and category.' },
    { label: 'Operational readiness', value: fmtPct(av.pct, av.pct != null && av.pct % 1 ? 1 : 0), sub: av.total ? `${av.operational} / ${av.total} available or in use` : 'No assets: ratio undefined', kpi: 'assets:ready', title: 'Ready assets (Available + In Use)', kind: 'Snapshot', def: '(Available + In Use) / active assets. Not a flight safety measure.' },
    { label: 'Available to allocate', value: String(av.counts.Available), sub: `${av.counts['In Use']} more in use`, kpi: 'assets:Available', title: 'Available assets', kind: 'Snapshot', def: 'Ready to allocate, separate from In Use.' },
    { label: 'Unavailable', value: String(av.unavailable), sub: `${av.counts.Breakdown} breakdown · ${av.counts.Maintenance} maint. · ${av.counts['Awaiting Authorized Release']} release`, kpi: 'assets:unavailable', title: 'Unavailable assets', kind: 'Snapshot', tone: av.unavailable ? 'warn' : undefined, def: 'Breakdown, Maintenance and Awaiting Authorized Release.' },
    { label: 'Open breakdowns', value: String(inc), sub: 'Unresolved incidents', kpi: 'breakdowns', title: 'Open breakdown incidents', kind: 'Snapshot', tone: inc ? 'alert' : undefined, def: 'Incidents not resolved or cancelled; counted per incident.' },
    { label: 'Open work orders', value: String(wo.total), sub: `${wo.counts.Draft} draft · ${wo.counts.Triaged} triaged`, kpi: 'wo:open', title: 'Open work orders', kind: 'Snapshot', def: 'Distinct jobs in nonterminal states, including draft and triaged.' },
    { label: 'PM due today', value: String(due), sub: 'Incomplete, due on this local day', kpi: 'pm:today', title: 'PM due today', kind: 'Snapshot', def: 'KB-PM-004: due date on the current Riyadh day.' },
    { label: 'PM overdue', value: String(over), sub: 'Due before today', kpi: 'pm:overdue', title: 'PM overdue', kind: 'Snapshot', tone: over ? 'warn' : undefined, def: 'KB-PM-004: due date before today and not complete.' },
    { label: 'Awaiting review', value: String(rev), sub: `${av.counts['Awaiting Authorized Release']} assets awaiting release`, kpi: 'review', title: 'Jobs awaiting quality review', kind: 'Snapshot', def: 'Submitted jobs awaiting required review.' },
  ];
  const secondary: K[] = [
    { label: 'Unassigned jobs', value: String(unassigned(db, scope).length), kpi: 'unassigned', title: 'Unassigned jobs', kind: 'Snapshot', def: 'Draft or Triaged with no technician.' },
    { label: 'Parts-blocked', value: String(partsBlocked(db, scope).length), kpi: 'parts', title: 'Parts-blocked jobs', kind: 'Snapshot', def: 'Latest hold reason Parts Unavailable.' },
    { label: 'Current downtime', value: cd.assets ? `${cd.hours.toFixed(0)} h` : '0 h', sub: `${cd.assets} assets down now`, kpi: 'current', title: 'Current downtime', kind: 'Snapshot', def: 'Elapsed open intervals at the as-of time.' },
    { label: 'Commitments at risk', value: String(com), kpi: 'commitments:risk', title: 'Commitments at risk or overdue', kind: 'Snapshot', tone: com ? 'warn' : undefined, def: 'Demo commitments overdue or due within 24 h and not started.' },
    { label: 'Technician capacity', value: `${ros.available}/${ros.onShift}`, sub: `free on shift · ${ros.capacityMinutes ? Math.round((ros.bookedMinutes / ros.capacityMinutes) * 100) : 0}% booked`, kpi: 'workload', title: 'Technician workload', kind: 'Snapshot', def: 'On-shift technicians without booked jobs / on shift.' },
    { label: 'Completed', value: String(closedInPeriod(db, scope).length), sub: pt, kpi: 'closed', title: `Closed jobs, ${pt}`, kind: 'Period', def: 'Jobs closed in the date range.' },
    { label: 'PM compliance', value: fmtPct(comp.pct), sub: comp.den ? `${comp.num}/${comp.den}, ${pt}` : `none due, ${pt}`, kpi: 'compliance', title: `PM compliance, ${pt}`, kind: 'Period', def: 'Completed on time / instances due in the period.' },
    { label: 'Repair turnaround', value: tt.meanHours == null ? 'N/A' : fmtDuration(tt.meanHours), sub: `n = ${tt.n}, ${pt}`, kpi: 'mttr', title: `Mean repair turnaround, ${pt}`, kind: 'Period', def: 'Repair start to technician completion; closed corrective jobs.' },
  ];
  const Card = ({ k, small }: { k: K; small?: boolean }) => (
    <button className={`kpi ${small ? 'small' : ''} ${k.tone ?? ''}`} onClick={() => openDrawer({ type: 'list', title: k.title, subtitle: `${k.kind} · drill-down`, kpi: k.kpi })} title={k.def} aria-label={`${k.label}: ${k.value}. ${k.def} Open list.`}>
      <span className="k-label">{k.label}<span className={`k-kind ${k.kind}`}>{k.kind}</span></span>
      <span className="k-val">{k.value}</span>
      {k.sub && <span className="k-sub">{k.sub}</span>}
    </button>
  );
  return (
    <section aria-label="Readiness and maintenance indicators" className="kpi-section">
      <div className="kpis key">{primary.filter((k) => KEY.includes(k.kpi)).map((k) => <Card key={k.label} k={k} />)}</div>
      <details className="more-kpis">
        <summary>All other metrics ({primary.length - KEY.length + secondary.length})</summary>
        <div className="kpis primary">{primary.filter((k) => !KEY.includes(k.kpi)).map((k) => <Card key={k.label} k={k} small />)}</div>
        <div className="kpis secondary">{secondary.map((k) => <Card key={k.label} k={k} small />)}</div>
      </details>
    </section>
  );
}
const KEY = ['assets:ready', 'assets:Available', 'assets:unavailable', 'breakdowns', 'wo:open', 'pm:overdue'];

// ---------------- S02: priority action queue ----------------
export function ActionQueue({ items, limit }: { items: ExceptionItem[]; limit?: number }) {
  const db = useDb();
  const { openDrawer } = useApp();
  const [q, setQ] = useState('');
  const [pri, setPri] = useState('');
  const [cat, setCat] = useState('');
  const [status, setStatus] = useState('');
  const [sort, setSort] = useState<'priority' | 'age' | 'due'>('priority');
  const [page, setPage] = useState(1);
  const rows = useMemo(() => {
    const t = q.trim().toLowerCase();
    let r = items.filter((e) => (!pri || e.priority === pri) && (!cat || e.category === cat) && (!status || e.status === status)
      && (!t || `${e.title} ${e.detail} ${e.assetId ?? ''} ${e.refs.map((x) => x.id).join(' ')}`.toLowerCase().includes(t)));
    if (sort === 'age') r = [...r].sort((a, b) => a.since - b.since);
    if (sort === 'due') r = [...r].sort((a, b) => (a.dueAt ?? Infinity) - (b.dueAt ?? Infinity));
    return r;
  }, [items, q, pri, cat, status, sort]);
  const size = limit ?? 15;
  const pages = Math.max(1, Math.ceil(rows.length / size));
  const shown = rows.slice((page - 1) * size, page * size);
  const counts = SEVERITY_ORDER.map((s) => [s, items.filter((e) => e.priority === s).length] as const);
  return (
    <section className="card" aria-label="Priority action queue">
      <div className="card-h" style={{ flexWrap: 'wrap' }}>
        <h2>Priority action queue</h2>
        <span className="faint" style={{ fontSize: 12 }}>{items.length} open · {counts.map(([s, n]) => `${n} ${s.toLowerCase()}`).join(' · ')} · rules KB-OPS-001 rev 1</span>
        {limit && <span className="sp"><a className="btn sm" href="#operations-queue">View all {items.length}<ExternalLink size={12} /></a></span>}
      </div>
      <div className="q-filters" role="group" aria-label="Queue filters">
        <label className="search-in"><Search size={14} /><input className="input" placeholder="Search issue, asset or record ID" value={q} onChange={(e) => { setQ(e.target.value); setPage(1); }} aria-label="Search queue" /></label>
        <select className="select" value={pri} onChange={(e) => { setPri(e.target.value); setPage(1); }} aria-label="Priority"><option value="">All priorities</option>{SEVERITY_ORDER.map((s) => <option key={s}>{s}</option>)}</select>
        <select className="select" value={cat} onChange={(e) => { setCat(e.target.value); setPage(1); }} aria-label="Category"><option value="">All categories</option>{CATEGORIES.map((s) => <option key={s}>{s}</option>)}</select>
        <select className="select" value={status} onChange={(e) => { setStatus(e.target.value); setPage(1); }} aria-label="Status"><option value="">All statuses</option>{['New', 'Acknowledged', 'Follow-up requested', 'Action proposed'].map((s) => <option key={s}>{s}</option>)}</select>
        <select className="select" value={sort} onChange={(e) => setSort(e.target.value as typeof sort)} aria-label="Sort"><option value="priority">Sort: priority</option><option value="age">Sort: oldest first</option><option value="due">Sort: due soonest</option></select>
      </div>
      {rows.length === 0 ? <Empty>{items.length ? 'No queue items match these filters.' : 'The queue is clear for this scope.'}</Empty> : (
        <div className="tbl-wrap queue">
          <table className="tbl">
            <thead><tr><th>Priority</th><th>Issue</th><th>Asset</th><th className="num">Age</th><th>Owner</th><th>Status</th><th>Due</th><th>Next action</th><th><span className="sr-only">Actions</span></th></tr></thead>
            <tbody>
              {shown.map((e) => (
                <tr key={e.key} className={`click ${e.status === 'Acknowledged' ? 'acked' : ''}`} tabIndex={0} onClick={() => openDrawer({ type: 'exception', key: e.key })} onKeyDown={(ev) => { if (ev.key === 'Enter') openDrawer({ type: 'exception', key: e.key }); }}>
                  <td data-l="Priority"><SeverityBadge s={e.priority} /></td>
                  <td data-l="Issue" className="q-title"><b>{e.title}</b><div className="q-sub" title={e.impact}>{e.impact}</div></td>
                  <td data-l="Asset" className="q-asset"><span className="mono">{e.assetId ?? '—'}</span><div className="q-sub">{e.category} · {siteShort(db, e.siteId)}</div></td>
                  <td data-l="Age" className="num mono">{fmtDuration((nowMs() - e.since) / HOUR)}</td>
                  <td data-l="Owner">{db.users.find((u) => u.id === e.ownerUserId)?.name}</td>
                  <td data-l="Status"><span className={`chip status-${e.status.replace(/\s/g, '')}`}>{e.status}</span></td>
                  <td data-l="Due" className="mono">{e.dueAt ? (e.dueAt < nowMs() ? <span className="err-t">passed</span> : fmtTime(new Date(e.dueAt).toISOString())) : '—'}</td>
                  <td data-l="Next" className="q-next">{e.nextAction}</td>
                  <td onClick={(ev) => ev.stopPropagation()}><RowMenu e={e} /></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {!limit && pages > 1 && <div className="card-h"><span className="faint">Page {page} of {pages} · {rows.length} items</span><span className="sp" style={{ display: 'flex', gap: 6 }}><button className="btn sm" disabled={page === 1} onClick={() => setPage(page - 1)}>Previous</button><button className="btn sm" disabled={page === pages} onClick={() => setPage(page + 1)}>Next</button></span></div>}
      {limit && rows.length > limit && <div className="faint" style={{ fontSize: 12, paddingTop: 8 }}>Showing {shown.length} of {rows.length}. <a href="#operations-queue">View all</a></div>}
    </section>
  );
}

function RowMenu({ e }: { e: ExceptionItem }) {
  const actions = useExceptionActions();
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const f = (ev: MouseEvent) => { if (ref.current && !ref.current.contains(ev.target as Node)) setOpen(false); };
    document.addEventListener('mousedown', f);
    return () => document.removeEventListener('mousedown', f);
  }, [open]);
  return (
    <div className="rel" ref={ref}>
      <button className="btn icon ghost" aria-label={`Actions for ${e.title}`} aria-expanded={open} onClick={() => setOpen(!open)}><MoreHorizontal size={16} /></button>
      {open && (
        <div className="menu right" role="menu" onKeyDown={(ev) => { if (ev.key === 'Escape') setOpen(false); }}>
          {actions(e).map((a) => (
            <button key={a.label} role="menuitem" className="mi" disabled={!a.enabled} onClick={() => { setOpen(false); a.run(); }}>{a.label}{!a.enabled && a.why && <small>{a.why}</small>}</button>
          ))}
        </div>
      )}
    </div>
  );
}

// ---------------- S01: readiness and downtime ----------------
function SegBar({ counts, total, label }: { counts: Record<Availability, number>; total: number; label: string }) {
  const { openDrawer } = useApp();
  return (
    <div className="segbar" role="group" aria-label={`${label}: ${AVAILABILITY_ORDER.map((k) => `${k} ${counts[k]}`).join(', ')}`}>
      {AVAILABILITY_ORDER.filter((k) => counts[k] > 0).map((k) => (
        <button key={k} style={{ flexGrow: counts[k], background: AV_COLOR[k] }} title={`${k}: ${counts[k]} of ${total}`} aria-label={`${k}: ${counts[k]}`}
          onClick={() => openDrawer({ type: 'list', title: `${k} assets`, subtitle: 'Snapshot · drill-down', kpi: `assets:${k}` })}><span>{counts[k]}</span></button>
      ))}
    </div>
  );
}

function ReadinessPanel({ db }: { db: DB }) {
  const { scope } = useApp();
  const av = availabilityCounts(db, scope);
  const rows = siteSummary(db, scope);
  return (
    <section className="card" aria-label="Readiness by status and site">
      <div className="card-h"><h2>Readiness by status</h2><span className="chip">Snapshot</span><span className="sp mono faint" style={{ fontSize: 12 }}>{av.operational}/{av.total} ready · {fmtPct(av.pct, 1)}</span></div>
      {av.total === 0 ? <Empty>No active assets in this scope. Readiness is N/A.</Empty> : <>
        <SegBar counts={av.counts} total={av.total} label="All sites in scope" />
        <div className="legend">{AVAILABILITY_ORDER.map((k) => <span key={k}><i style={{ background: AV_COLOR[k] }} /><AvailabilityBadge a={k} /> {av.counts[k]}</span>)}</div>
        <div className="tbl-wrap"><table className="tbl">
          <thead><tr><th>Site</th><th className="num">Total</th><th className="num">Ready / in use</th><th>Distribution</th><th className="num">Unavailable</th><th className="num">Open incidents</th><th className="num">Open jobs</th></tr></thead>
          <tbody>{rows.map((r) => (
            <tr key={r.siteId}>
              <td>{db.sites.find((s) => s.id === r.siteId)?.name}</td><td className="num">{r.total}</td>
              <td className="num">{r.counts.Available} / {r.counts['In Use']} <span className="faint">({fmtPct(r.pct, 1)})</span></td>
              <td style={{ minWidth: 120 }}>{r.total ? <SegBar counts={r.counts} total={r.total} label={db.sites.find((s) => s.id === r.siteId)!.name} /> : '—'}</td>
              <td className="num">{r.unavailable}</td><td className="num">{r.openIncidents}</td><td className="num">{r.openJobs}</td>
            </tr>))}</tbody>
        </table></div>
      </>}
    </section>
  );
}

function DowntimePanel({ db }: { db: DB }) {
  const { scope, openDrawer } = useApp();
  const s: Scope = scope.period === 'today' ? { ...scope, period: '7d' } : scope;
  const dt = downtime(db, s);
  const ref = useRef<HTMLDivElement>(null);
  const [w, setW] = useState(420);
  const [tip, setTip] = useState<number | null>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setW(el.clientWidth));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const H = 250, padL = 34, padB = 22, padT = 10;
  const max = Math.max(1, ...dt.buckets.map((b) => b.hours));
  const nice = max <= 10 ? Math.ceil(max) : max <= 50 ? Math.ceil(max / 10) * 10 : Math.ceil(max / 50) * 50;
  const bw = (w - padL) / Math.max(1, dt.buckets.length);
  const y = (v: number) => padT + (H - padT - padB) * (1 - v / nice);
  const every = Math.ceil(dt.buckets.length / 8);
  return (
    <section className="card" aria-label="Downtime trend">
      <div className="card-h"><h2>Downtime trend</h2><span className="chip">Period · {periodText(s)}</span><span className="sp mono faint" style={{ fontSize: 12 }}>{dt.totalHours.toFixed(0)} h · {dt.unplannedHours.toFixed(0)} h unplanned</span></div>
      <div className="legend"><span><i style={{ background: 'var(--critical)' }} />Unplanned</span><span><i style={{ background: 'var(--chart-2)' }} />Planned (preventive)</span><span className="faint">Asset-hours per day, overlaps merged</span></div>
      <div ref={ref} style={{ position: 'relative' }}>
        <svg className="chart" width={w} height={H} role="img" aria-label={`Downtime hours per day, ${periodText(s)}`}>
          {[0, nice / 2, nice].map((v) => <g key={v}><line className="axis" x1={padL} x2={w} y1={y(v)} y2={y(v)} strokeDasharray={v ? '2 3' : undefined} /><text x={padL - 6} y={y(v) + 3} textAnchor="end">{v}</text></g>)}
          {dt.buckets.map((b, i) => {
            const x = padL + i * bw + bw * 0.18, bwi = Math.max(3, bw * 0.64);
            const hu = y(0) - y(b.unplanned), hp = y(0) - y(b.planned);
            return (
              <g key={i} onMouseEnter={() => setTip(i)} onMouseLeave={() => setTip(null)}>
                <rect x={padL + i * bw} y={padT} width={bw} height={H - padT - padB} fill="transparent" />
                {b.unplanned > 0 && <rect x={x} y={y(0) - hu} width={bwi} height={hu} rx={2} fill="var(--critical)" opacity={tip === i ? 1 : 0.85} />}
                {b.planned > 0 && <rect x={x} y={y(0) - hu - hp - (b.unplanned > 0 ? 2 : 0)} width={bwi} height={hp} rx={2} fill="var(--chart-2)" opacity={tip === i ? 1 : 0.85} />}
                {i % every === 0 && <text x={padL + i * bw + bw / 2} y={H - 6} textAnchor="middle">{fmtDay(b.start)}</text>}
              </g>
            );
          })}
        </svg>
        {tip != null && dt.buckets[tip] && (
          <div className="tooltip" style={{ left: Math.min(w - 170, padL + tip * bw), top: 0 }}>
            <div className="faint mono" style={{ fontSize: 11 }}>{fmtDay(dt.buckets[tip].start)}</div>
            <div><b className="mono">{dt.buckets[tip].unplanned.toFixed(1)} h</b> unplanned</div>
            <div><b className="mono">{dt.buckets[tip].planned.toFixed(1)} h</b> planned</div>
          </div>
        )}
      </div>
      <div className="card-h">
        <span className="faint" style={{ fontSize: 12 }}>Most downtime:</span>
        {dt.perAsset.slice(0, 3).map((t) => <RefChip key={t.assetId} r={{ kind: 'asset', id: t.assetId }} label={`${t.assetId} ${t.hours.toFixed(0)} h`} />)}
        <span className="sp"><button className="btn sm ghost" onClick={() => openDrawer({ type: 'list', title: `Downtime, ${periodText(s)}`, subtitle: 'Period · table view', kpi: 'downtime' })}>Table view</button></span>
      </div>
      {scope.period === 'today' && <p className="faint" style={{ fontSize: 12, margin: 0 }}>The trend shows the last 7 days while the page period is Today.</p>}
    </section>
  );
}

// ---------------- S03: maintenance operations ----------------
function MaintenancePanel({ db }: { db: DB }) {
  const { scope, openDrawer } = useApp();
  const c = woStatusCounts(db, scope);
  const pm = pmRows(db, scope).filter((r) => r.state === 'Overdue' || r.state === 'Due today');
  const un = unassigned(db, scope);
  const pb = partsBlocked(db, scope);
  const rv = awaitingReview(db, scope);
  const techName = (id?: string) => db.technicians.find((t) => t.id === id)?.name ?? 'Unassigned';
  const job = (id: string) => openDrawer({ type: 'record', ref: { kind: 'workOrder', id } });
  const Row = ({ id, asset, site, status, info }: { id: string; asset: string; site: string; status: React.ReactNode; info: React.ReactNode }) => (
    <button className="mrow" onClick={() => job(id)}><span className="mono">{asset}</span><span>{siteShort(db, site)}</span><span className="mono">{id}</span><span>{status}</span><span className="muted">{info}</span></button>
  );
  return (
    <section className="card" aria-label="Maintenance operations">
      <div className="card-h"><h2>Maintenance operations</h2><span className="chip">Snapshot</span><span className="faint" style={{ fontSize: 12 }}>{c.total} open jobs. Editing and closure: Work Orders (M05).</span></div>
      <div className="pipe">{OPEN_STATUSES.map((s: WOStatus) => (
        <button key={s} className={s === 'On Hold' && c.counts[s] ? 'hot' : ''} onClick={() => openDrawer({ type: 'list', title: `Work orders: ${s}`, subtitle: 'Snapshot · drill-down', kpi: `wo:${s}` })}>
          <span className="p-n">{c.counts[s]}</span><span className="p-l"><WOBadge s={s} /></span>
        </button>))}</div>
      <div className="grid">
        <div className="span-6 sub-card">
          <h3 className="sub-h">PM today and overdue ({pm.length}){pm.length > 4 && <button className="linkbtn sp" onClick={() => openDrawer({ type: 'list', title: 'PM today and overdue', subtitle: 'Snapshot · drill-down', kpi: 'pm:overdue' })}>View all</button>}</h3>
          {pm.length ? pm.slice(0, 4).map((r) => (
            <button key={r.inst.id} className="mrow" onClick={() => openDrawer({ type: 'record', ref: { kind: 'pmInstance', id: r.inst.id } })}>
              <span className="mono">{r.asset.id}</span><span>{siteShort(db, r.asset.siteId)}</span><span className="mono">{r.openWorkOrderId ?? 'no job'}</span><span className={r.state === 'Overdue' ? 'err-t' : ''}>{r.state}</span><span className="muted">{r.openWorkOrderId ? techName(db.workOrders.find((w) => w.id === r.openWorkOrderId)?.assignedTechnicianId) : r.policyName.replace(' (demo policy)', '')}</span>
            </button>)) : <Empty>No PM due today or overdue.</Empty>}
        </div>
        <div className="span-6 sub-card">
          <h3 className="sub-h">Unassigned jobs ({un.length}){un.length > 4 && <button className="linkbtn sp" onClick={() => openDrawer({ type: 'list', title: 'Unassigned jobs', subtitle: 'Snapshot · drill-down', kpi: 'unassigned' })}>View all</button>}</h3>
          {un.length ? un.slice(0, 4).map((w) => <Row key={w.id} id={w.id} asset={w.assetId} site={w.siteId} status={<WOBadge s={w.status} />} info={`${w.priority} · ${w.type}`} />) : <Empty>Every job has a technician.</Empty>}
        </div>
        <div className="span-6 sub-card">
          <h3 className="sub-h">Parts blockers ({pb.length}){pb.length > 4 && <button className="linkbtn sp" onClick={() => openDrawer({ type: 'list', title: 'Parts blockers', subtitle: 'Snapshot · drill-down', kpi: 'parts' })}>View all</button>}</h3>
          {pb.length ? pb.slice(0, 4).map((w) => <Row key={w.id} id={w.id} asset={w.assetId} site={w.siteId} status={<WOBadge s={w.status} />} info={`${db.partRequests.filter((p) => p.workOrderId === w.id).map((p) => p.partId).join(', ')} · since ${fmtDuration((nowMs() - ms(holdSince(w))) / HOUR)}`} />) : <Empty>No parts blockers.</Empty>}
        </div>
        <div className="span-6 sub-card">
          <h3 className="sub-h">Awaiting review ({rv.length}){rv.length > 4 && <button className="linkbtn sp" onClick={() => openDrawer({ type: 'list', title: 'Awaiting review', subtitle: 'Snapshot · drill-down', kpi: 'review' })}>View all</button>}</h3>
          {rv.length ? rv.slice(0, 4).map((w) => <Row key={w.id} id={w.id} asset={w.assetId} site={w.siteId} status={<WOBadge s={w.status} />} info={techName(w.assignedTechnicianId)} />) : <Empty>No reviews pending.</Empty>}
          <p className="faint" style={{ fontSize: 12 }}>Equipment stays unavailable until an authorized reviewer releases it (M08).</p>
        </div>
      </div>
    </section>
  );
}

// ---------------- S04: technician workload and planning ----------------
function WorkloadPanel({ db }: { db: DB }) {
  const { scope, openDrawer, requestAction, user } = useApp();
  const ros = rosterCounts(db, scope);
  const wl = workload(db, scope);
  const jobs = unassigned(db, scope);
  const [jobId, setJobId] = useState('');
  const [allT, setAllT] = useState(false);
  const sel = db.workOrders.find((w) => w.id === (jobId || jobs[0]?.id));
  const cands = sel ? candidatesFor(db, sel) : [];
  const props = db.proposals.filter((p) => p.status === 'Awaiting approval' && scope.siteIds.includes(db.workOrders.find((w) => w.id === p.workOrderId)?.siteId ?? ''));
  return (
    <section className="card" aria-label="Technician workload and planning">
      <div className="card-h"><h2><Users size={16} /> Technician workload and planning</h2><span className="chip">Snapshot · today's shift</span><span className="faint" style={{ fontSize: 12 }}>Full calendar and scheduling: Planning (M06). No performance scores.</span></div>
      <div className="roster">
        {[['On shift', ros.onShift], ['Occupied', ros.occupied], ['Available', ros.available], ['Off shift', ros.offShift]].map(([l, n]) => <div key={l as string} className="r-cell"><span className="k-val">{n}</span><span className="k-label">{l}</span></div>)}
        <div className="r-cell"><span className="k-val">{ros.bookedMinutes}</span><span className="k-label">of {ros.capacityMinutes} shift min booked</span></div>
      </div>
      <div className="grid">
        <div className="span-7">
          <div className="tbl-wrap"><table className="tbl">
            <thead><tr><th>Technician</th><th>Site</th><th>State</th><th>Booked vs capacity</th><th>Flag</th></tr></thead>
            <tbody>{wl.slice(0, allT ? wl.length : 6).map((x) => (
              <tr key={x.tech.id} className="click" tabIndex={0} onClick={() => openDrawer({ type: 'record', ref: { kind: 'technician', id: x.tech.id } })}>
                <td>{x.tech.name}<div className="faint" style={{ fontSize: 11 }}>{x.tech.skills.join(' ')}</div></td><td>{siteShort(db, x.tech.siteId)}</td><td>{x.state}</td>
                <td style={{ minWidth: 140 }}><Meter value={x.bookedMinutes} max={Math.max(1, x.capacityMinutes)} /><span className="mono faint" style={{ fontSize: 11 }}>{x.bookedMinutes} / {x.capacityMinutes} min</span></td>
                <td>{x.flag ? <span className={`badge ${x.flag === 'Over capacity' || x.flag === 'Certification expired' ? 'sev-Medium' : 'sev-Low'}`}>{x.flag}</span> : '—'}</td>
              </tr>))}</tbody>
          </table></div>
          {wl.length > 6 && <button className="linkbtn more-link" onClick={() => setAllT(!allT)}>{allT ? 'Show fewer technicians' : `View all ${wl.length} technicians`}</button>}
        </div>
        <div className="span-5 sub-card">
          <h3>Qualified candidates for a job</h3>
          {jobs.length === 0 ? <Empty>No unassigned jobs in scope.</Empty> : <>
            <select className="select" value={sel?.id} onChange={(e) => setJobId(e.target.value)} aria-label="Job to plan">{jobs.map((w) => <option key={w.id} value={w.id}>{w.id} · {w.assetId} · {w.title}</option>)}</select>
            <ul className="cands">{cands.filter((c) => c.tech.siteId === sel!.siteId || c.eligible).slice(0, 4).map((c) => (
              <li key={c.tech.id} className={c.eligible ? 'ok' : 'bad'}>
                <span><b>{c.tech.name}</b> <span className="faint">{c.tech.grade}</span><br /><span className="faint" style={{ fontSize: 12 }}>{c.eligible ? `${c.bookedMinutes}/${c.capacityMinutes} min booked${c.warnings.length ? ` · ${c.warnings.join('; ')}` : ''}` : c.reasons.join('; ')}</span></span>
                {c.eligible && <button className="btn sm" disabled={!can(user.role, 'assignment.propose')} title={can(user.role, 'assignment.propose') ? undefined : 'Your role cannot propose assignments'} onClick={() => requestAction({ input: { actionType: 'submit_assignment_proposal', target: { kind: 'workOrder', id: sel!.id }, params: { technicianId: c.tech.id } }, title: sel!.id })}>Propose</button>}
              </li>))}</ul>
            <p className="faint" style={{ fontSize: 12 }}>Shown: same-site technicians and any eligible ones. Eligibility = site, skill, shift and certification (KB-PM-004 §3).</p>
          </>}
          {props.length > 0 && <><h3>Awaiting approval</h3>{props.map((p) => (
            <div key={p.id} className="card-h"><RefChip r={{ kind: 'proposal', id: p.id }} /><span>{db.technicians.find((t) => t.id === p.technicianId)?.name} → {p.workOrderId}</span>
              <span className="sp"><button className="btn sm primary" disabled={!can(user.role, 'assignment.approve')} title={can(user.role, 'assignment.approve') ? undefined : 'Requires a supervisor or maintenance manager'} onClick={() => requestAction({ input: { actionType: 'approve_assignment', target: { kind: 'proposal', id: p.id } }, title: p.id })}>Review</button></span></div>))}</>}
        </div>
      </div>
    </section>
  );
}

// ---------------- S05: commitments ----------------
function CommitmentsPanel({ db }: { db: DB }) {
  const { scope, openDrawer } = useApp();
  const rows = commitments(db, scope);
  const [allC, setAllC] = useState(false);
  return (
    <section className="card" aria-label="Customer service commitments">
      <div className="card-h"><h2>Customer service commitments</h2><span className="chip">Demo example values</span><span className="faint" style={{ fontSize: 12 }}>Due within 48 h or overdue. No penalty calculation.</span></div>
      {rows.length === 0 ? <Empty>No commitments due in the next 48 hours.</Empty> : (
        <div className="tbl-wrap"><table className="tbl">
          <thead><tr><th>State</th><th>Customer</th><th>Site</th><th>Job</th><th>Due</th><th className="num">Remaining</th><th>Owner</th></tr></thead>
          <tbody>{rows.slice(0, allC ? rows.length : 5).map((c) => (
            <tr key={c.wo.id} className="click" tabIndex={0} onClick={() => openDrawer({ type: 'record', ref: { kind: 'workOrder', id: c.wo.id } })}>
              <td><span className={`badge ${c.state === 'Overdue' ? 'sev-Critical' : c.state === 'At risk' ? 'sev-High' : c.state === 'Due soon' ? 'sev-Medium' : 'sev-Low'}`}>{c.state}</span></td>
              <td>{db.customers.find((x) => x.id === c.wo.customerId)?.name}</td><td>{siteShort(db, c.wo.siteId)}</td>
              <td className="mono">{c.wo.id}<div className="faint" style={{ fontSize: 11 }}>{c.wo.status}</div></td><td className="mono">{fmtDateTime(c.wo.slaDueAt)}</td>
              <td className="num mono">{c.hoursLeft < 0 ? <span className="err-t">{fmtDuration(-c.hoursLeft)} over</span> : fmtDuration(c.hoursLeft)}</td><td>{c.owner.name}</td>
            </tr>))}</tbody>
        </table></div>
      )}
      {rows.length > 5 && <button className="linkbtn more-link" onClick={() => setAllC(!allC)}>{allC ? 'Show fewer' : `View all ${rows.length} commitments`}</button>}
    </section>
  );
}

// ---------------- S06: integration status and activity ----------------
function FleetPanel({ db }: { db: DB }) {
  const f = fleetStatus(db);
  const { openDrawer } = useApp();
  const stale = db.assets.filter((a) => a.lifecycle === 'Active' && isTelemetryStale(db, a));
  return (
    <section className={`card ${f.connection.health === 'Down' ? 'down' : ''}`} aria-label="Fleet integration status">
      <div className="card-h"><h2>Fleet integration</h2><SimTag>Simulated connector</SimTag><span className={`sp badge ${f.connection.health === 'Healthy' ? 'st-Available' : 'sev-Critical'}`}>{f.connection.health}</span></div>
      <dl className="kv">
        <dt>Last sync</dt><dd>{fmtDateTime(f.connection.lastSyncAt)} ({f.freshnessHours != null ? fmtDuration(f.freshnessHours) : '—'} ago)</dd>
        <dt>Events recorded</dt><dd>{f.recorded}</dd>
        <dt>Duplicates rejected</dt><dd>{f.duplicates}</dd>
        <dt>Failed imports</dt><dd>{f.failed}</dd>
        <dt>Pending</dt><dd>{f.pending}</dd>
        <dt>Stale assets (&gt;24 h)</dt><dd>{stale.length ? stale.map((a) => <RefChip key={a.id} r={{ kind: 'asset', id: a.id }} />) : 'None'}</dd>
      </dl>
      <p className="faint" style={{ fontSize: 12, margin: 0 }}>{f.connection.note}</p>
      <div className="feed" style={{ marginTop: 8 }}>{f.runs.slice(0, 4).map((r) => (
        <div key={r.id} className="feed-row"><time>{fmtTime(r.at)}</time><span><b>{r.ruleId}</b> {r.outcome}: <span className="muted">{r.detail}</span></span></div>))}</div>
      <button className="btn sm ghost" onClick={() => openDrawer({ type: 'list', title: 'Stale fleet data', subtitle: 'Snapshot', kpi: 'assets:all' })} hidden>All</button>
    </section>
  );
}

const FEED_ACTIONS = ['Incident opened from fleet alert', 'Fleet event recorded', 'Duplicate fleet event ignored', 'Fleet event rejected', 'Work order draft created', 'Assignment proposal submitted', 'Assignment approved', 'Follow-up requested', 'Exception acknowledged', 'Exception dismissed', 'Exception owner assigned', 'Availability changed', 'Briefing generated', 'Gateway outage simulated', 'Gateway restored', 'Release attempt rejected'];
export function ActivityFeed({ db, limit }: { db: DB; limit?: number }) {
  const { openDrawer } = useApp();
  const seeded = [
    ...db.workOrders.flatMap((w) => w.history.slice(-1).map((h) => ({ at: h.at, text: `${w.id} ${h.to}${h.note ? `: ${h.note}` : ''}`, ref: { kind: 'workOrder' as const, id: w.id }, src: 'Work order' }))),
    ...db.faults.filter((f) => f.status !== 'Resolved').map((f) => ({ at: f.reportedAt, text: `Fault received on ${f.assetId}: ${f.symptom}`, ref: { kind: 'fault' as const, id: f.id }, src: f.source })),
    ...db.automationRuns.map((r) => ({ at: r.at, text: `${r.ruleId} ${r.outcome}: ${r.detail}`, ref: undefined, src: 'Automation' })),
    ...db.reviews.map((r) => ({ at: r.submittedAt, text: `${r.workOrderId} submitted for review`, ref: { kind: 'review' as const, id: r.id }, src: 'Quality' })),
    ...db.audit.filter((a) => FEED_ACTIONS.includes(a.action)).map((a) => ({ at: a.at, text: `${a.action}: ${a.detail}`, ref: ['workOrder', 'asset', 'fault', 'followUp', 'proposal', 'telemetry'].includes(a.entity) ? { kind: a.entity as 'workOrder', id: a.entityId } : undefined, src: `${a.via}${a.agent ? ` · ${a.agent}` : ''}` })),
  ].filter((e) => e.at <= nowISO()).sort((a, b) => b.at.localeCompare(a.at));
  const rows = limit ? seeded.slice(0, limit) : seeded.slice(0, 200);
  return (
    <section className="card" aria-label="Recent operational activity">
      <div className="card-h"><h2>Recent activity</h2><span className="faint" style={{ fontSize: 12 }}>Faults, drafts, assignments, parts, reviews, telemetry, agent proposals and outcomes</span>{limit && <span className="sp"><a className="btn sm" href="#operations-activity">Activity and audit log</a></span>}</div>
      <div className="feed">{rows.map((e, i) => (
        <div key={i} className={`feed-row ${e.ref ? 'click' : ''}`} onClick={() => e.ref && openDrawer({ type: 'record', ref: e.ref })} role={e.ref ? 'button' : undefined} tabIndex={e.ref ? 0 : undefined}>
          <time>{fmtDateTime(e.at)}</time><span>{e.text} <span className="faint">· {e.src}</span></span>
        </div>))}</div>
    </section>
  );
}

export const _c = { ChevronDown, BriefingCard, Kpis, ActionQueue, ReadinessPanel, MaintenancePanel, WorkloadPanel, CommitmentsPanel, FleetPanel, ReadinessFunnel, WoDonut, TopDowntime };
