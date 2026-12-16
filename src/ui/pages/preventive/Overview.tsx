import { CalendarClock, PlayCircle, Sparkles } from 'lucide-react';
import { useState } from 'react';
import { DAY, fmtDateTime, fmtDay, isoDay, ms, nowMs, riyadhDayStart } from '../../../domain/clock';
import { PERIODS, type PeriodId } from '../../../domain/metrics';
import { occurrences, pmMetrics } from '../../../domain/pm';
import { can, siteScope } from '../../../domain/rbac';
import { ActionError } from '../../../services/errors';
import { runPmEvaluation } from '../../../services/pm';
import { useApp, useDb } from '../../app-state';
import { Empty } from '../../components/primitives';
import { PageTitle, siteName } from '../equipment/common';
import { AssetLink, DueBadge, OccLink, PmFilterBar, PmStrip, PmTabs, usePmFilters } from './common';

function Bars({ rows, max, label }: { rows: { key: string; label: string; value: number; color?: string; href?: string }[]; max?: number; label: string }) {
  const m = max ?? Math.max(1, ...rows.map((r) => r.value));
  return (
    <div role="img" aria-label={`${label}: ${rows.map((r) => `${r.label} ${r.value}`).join(', ')}`} style={{ display: 'grid', gap: 6 }}>
      {rows.map((r) => (
        <div key={r.key} style={{ display: 'grid', gridTemplateColumns: '110px 1fr 28px', alignItems: 'center', gap: 8, fontSize: 12.5 }}>
          {r.href ? <a href={r.href}>{r.label}</a> : <span>{r.label}</span>}
          <div style={{ background: 'var(--bg-hover)', borderRadius: 4, height: 10 }}><div style={{ width: `${(r.value / m) * 100}%`, height: '100%', borderRadius: 4, background: r.color ?? 'var(--chart-1)' }} /></div>
          <span className="mono" style={{ textAlign: 'end' }}>{r.value}</span>
        </div>
      ))}
    </div>
  );
}

export default function PmOverview() {
  const db = useDb();
  const { user, openDrawer, toast } = useApp();
  const [f, setF, filters] = usePmFilters();
  const [period, setPeriod] = useState<PeriodId>('30d');
  const m = pmMetrics(db, user, filters, period);
  const open = occurrences(db, user, { ...filters, state: 'Open' });
  const sites = siteScope(user, db);
  const link = (state: string) => `#preventive/due/${state}`;
  const today = riyadhDayStart(nowMs());
  const attention = open.filter((o) => ['Overdue', 'Due today', 'Needs data'].includes(o.state)).slice(0, 8);
  const age = (lo: number, hi: number) => m.overdue.filter((r) => { const d = Math.round((today - riyadhDayStart(ms(r.inst.dueAt))) / DAY); return d >= lo && d <= hi; }).length;
  const days = Array.from({ length: 14 }, (_, k) => isoDay(nowMs() + k * DAY));
  const dueByDay = days.map((d) => ({ key: d, label: fmtDay(Date.parse(`${d}T12:00:00+03:00`)), value: open.filter((o) => o.state !== 'Needs data' && o.inst.dueBasis !== 'estimate' && isoDay(ms(o.inst.dueAt)) === d).length }));
  const byPolicy = [...new Set(open.map((o) => o.policy?.code ?? 'Legacy'))].map((c) => ({ key: c, label: c.replace('PM-DEMO-', ''), value: open.filter((o) => (o.policy?.code ?? 'Legacy') === c && ['Overdue', 'Due today', 'Upcoming'].includes(o.state)).length })).filter((x) => x.value);
  const byType = db.equipmentTypes.map((t) => ({ key: t.id, label: t.name.split(' ')[0], value: open.filter((o) => o.asset.typeId === t.id && ['Overdue', 'Due today', 'Upcoming'].includes(o.state)).length })).filter((x) => x.value);
  const evalRun = () => {
    try { const s = runPmEvaluation(user); toast('ok', `Evaluation: ${s.jobsDrafted.length} job draft(s), ${s.notified} notification(s), ${s.noOps} no-op(s), ${s.exceptionsRaised} exception(s) raised.`); }
    catch (e) { toast('err', e instanceof ActionError ? e.message : String(e)); }
  };
  const lastRun = [...db.pmRuns].reverse().find((r) => r.ruleId === 'AR-23' && r.outcome === 'Evaluated');
  const pct = m.compliance.pct;
  const headline = `${m.dueToday.length} due today, ${m.overdue.length} overdue.`;

  return (
    <div className="page eq bd">
      <PageTitle icon={<CalendarClock size={20} strokeWidth={1.5} />} title={<>{headline} <span className="muted-serif">{m.upcoming.length} upcoming within 15 days.</span></>}
        sub="Plan routine servicing so equipment stays ready and nothing becomes overdue."
        actions={<>
          <button className="btn" onClick={() => openDrawer({ type: 'copilot', question: 'What preventive maintenance needs attention today?' })}><Sparkles size={15} />Ask Copilot</button>
          {can(user.role, 'pm.evaluate') && <button className="btn primary" onClick={evalRun} title="Simulated scheduler: runs the daily evaluation now"><PlayCircle size={15} />Run demo evaluation</button>}
        </>} />
      <PmTabs current="preventive" counts={{ 'preventive/due': m.overdue.length + m.dueToday.length, 'preventive/exceptions': db.pmExceptions.filter((e) => e.status === 'Open').length }} />
      <PmStrip />
      <PmFilterBar f={f} set={setF} />

      <section className="kpis eq-kpis" aria-label="PM summary">
        <a className="kpi" href={link('today')}><div className="k-label">Due today</div><div className="k-val">{m.dueToday.length}</div><div className="k-sub">Incomplete, due on the Riyadh day {fmtDay(nowMs())}</div></a>
        <a className="kpi" href={link('overdue')}><div className="k-label">Overdue</div><div className="k-val">{m.overdue.length}</div><div className="k-sub">Due before today; stays overdue until a verified completion</div></a>
        <a className="kpi" href={link('upcoming')}><div className="k-label">Upcoming</div><div className="k-val">{m.upcoming.length}</div><div className="k-sub">Within the 15-day demo horizon</div></a>
        <a className="kpi" href={link('scheduled')}><div className="k-label">Scheduled or assigned</div><div className="k-val">{m.scheduled.length}</div><div className="k-sub">Occurrences · {m.jobCount} distinct job(s) among {m.activeCount} active</div></a>
        <a className="kpi" href={link('needs-planning')}><div className="k-label">Awaiting resource planning</div><div className="k-val">{m.needsPlanning.length}</div><div className="k-sub">Due or overdue with no slot or technician</div></a>
        <a className="kpi" href={link('parts')}><div className="k-label">Parts-blocked</div><div className="k-val">{m.partsBlocked.length}</div><div className="k-sub">Linked job on hold or short of parts</div></a>
        <a className="kpi" href={link('review')}><div className="k-label">Awaiting review</div><div className="k-val">{m.awaitingReview.length}</div><div className="k-sub">Submitted; review and release are M08</div></a>
        <a className="kpi" href={link('needs-data')}><div className="k-label">Needs data</div><div className="k-val">{m.needsData.length}</div><div className="k-sub">Counted apart from the due, overdue and upcoming figures</div></a>
        <div className="kpi">
          <div className="k-label">On-time compliance
            <select className="select" aria-label="Compliance period" style={{ marginInlineStart: 8, height: 22, fontSize: 11 }} value={period} onChange={(e) => setPeriod(e.target.value as PeriodId)}>{PERIODS.filter((p) => p.id !== 'today' && p.id !== 'custom').map((p) => <option key={p.id} value={p.id}>{p.label}</option>)}</select></div>
          <div className="k-val">{pct == null ? 'N/A' : `${pct.toFixed(0)}%`}</div>
          <div className="k-sub">{m.compliance.den ? `${m.compliance.num} on time of ${m.compliance.den} due in the period` : 'No instances were due in the period (no denominator)'}</div>
        </div>
      </section>

      <div className="grid-2" style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(300px, 1fr))', gap: 12, marginTop: 12 }}>
        <section className="card" aria-label="Site distribution"><div className="card-h"><h2>Due and overdue by site</h2></div>
          <Bars label="Open occurrences by site" rows={sites.flatMap((s) => {
            const r = occurrences(db, user, { ...filters, siteIds: [s], state: 'Open' });
            return [{ key: `${s}o`, label: `${siteName(db, s).replace('Demo ', '')} overdue`, value: r.filter((x) => x.state === 'Overdue').length, color: 'var(--warning)', href: link('overdue') },
              { key: `${s}d`, label: `${siteName(db, s).replace('Demo ', '')} today`, value: r.filter((x) => x.state === 'Due today').length, color: 'var(--info)', href: link('today') },
              { key: `${s}u`, label: `${siteName(db, s).replace('Demo ', '')} upcoming`, value: r.filter((x) => x.state === 'Upcoming').length, href: link('upcoming') }];
          })} /></section>
        <section className="card" aria-label="By category and policy"><div className="card-h"><h2>Active by category and policy</h2></div>
          <Bars label="By category" rows={byType} /><div style={{ height: 10 }} /><Bars label="By policy" rows={byPolicy} /></section>
        <section className="card" aria-label="Upcoming workload"><div className="card-h"><h2>Confirmed due dates, next 14 days</h2></div>
          <Bars label="Confirmed due dates by day" rows={dueByDay} />
          <p className="faint" style={{ fontSize: 12 }}>Meter-driven occurrences without a confirmed date are not placed on a day. Estimates are never counted here.</p></section>
        <section className="card" aria-label="Overdue age"><div className="card-h"><h2>Overdue age</h2></div>
          {m.overdue.length ? <Bars label="Overdue age" rows={[{ key: 'a', label: '1–2 days', value: age(1, 2), color: 'var(--warning)' }, { key: 'b', label: '3–5 days', value: age(3, 5), color: 'var(--warning)' }, { key: 'c', label: '6+ days', value: age(6, 999), color: 'var(--critical)' }]} /> : <Empty>Nothing overdue in this scope.</Empty>}
          <p className="faint" style={{ fontSize: 12 }}>Compliance trend is shown only where history exists: {m.compliance.den} instance(s) due in the selected period.</p></section>
      </div>

      <section className="card" style={{ marginTop: 12 }} aria-label="Attention list">
        <div className="card-h"><h2>Needs attention</h2><span className="faint" style={{ fontSize: 12 }}>Last evaluation {lastRun ? fmtDateTime(lastRun.at) : 'n/a'} · fleet data source: simulated · meter freshness per asset on the occurrence</span></div>
        {attention.length ? <div className="tbl-wrap"><table className="tbl"><thead><tr><th>Occurrence</th><th>Asset</th><th>State</th><th>Policy</th><th>Remaining</th><th>Job</th><th>Next action</th></tr></thead><tbody>
          {attention.map((o) => (
            <tr key={o.inst.id}><td><OccLink id={o.inst.id} /></td><td><AssetLink id={o.asset.id} /></td><td><DueBadge s={o.state} /></td><td>{o.policy?.code.replace('PM-DEMO-', '') ?? 'Legacy'}</td><td>{o.rem.text}</td><td>{o.job?.id ?? '—'}</td>
              <td>{o.state === 'Needs data' ? 'Resolve the data gap (Exceptions)' : o.job ? `Progress ${o.job.id} (${o.work})` : 'Preview a job draft'}</td></tr>))}
        </tbody></table></div> : <Empty>No PM item needs attention in this scope.</Empty>}
        <p style={{ margin: '8px 0 0' }}><a className="btn sm" href="#preventive/due">Open the due board</a> <a className="btn sm ghost" href="#preventive/exceptions">PM exceptions ({db.pmExceptions.filter((e) => e.status === 'Open').length})</a></p>
      </section>
    </div>
  );
}
