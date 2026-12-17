import { ClipboardCheck, Gauge, ListChecks } from 'lucide-react';
import { useState } from 'react';
import { fmtDateTime, nowMs } from '../../../domain/clock';
import { eligibleReviewers, inspectionGaps, qualityMetrics, releaseAssessment, reviewState } from '../../../domain/quality';
import { can, siteScope } from '../../../domain/rbac';
import { latestSubmission } from '../../../domain/workorders';
import { useApp, useDb } from '../../app-state';
import { Empty } from '../../components/primitives';
import { PageTitle, siteName } from '../equipment/common';
import { who, WoLink } from '../workorders/common';
import { ageText, AssetLink, OutcomeBadge, QStrip, QTabs, ReviewLink } from './common';

const kpi = (label: string, v: string | number, sub: string, href?: string) => href
  ? <a className="kpi" href={href}><div className="k-label">{label}</div><div className="k-val">{v}</div><div className="k-sub">{sub}</div></a>
  : <div className="kpi"><div className="k-label">{label}</div><div className="k-val">{v}</div><div className="k-sub">{sub}</div></div>;

/** S01: quality and release workspace. Every number comes from current records. */
export function QWorkspace() {
  const db = useDb();
  const { user } = useApp();
  const m = qualityMetrics(db, user);
  const band = (lo: number, hi: number) => m.pending.filter((w) => m.ageH(w) >= lo && m.ageH(w) < hi).length;
  const firstPass = db.woSubmissions.filter((s) => s.version === 1 && s.outcome !== 'Pending');
  const fpAccepted = firstPass.filter((s) => s.outcome === 'Accepted' || s.outcome === 'Verified (demo fixture)').length;
  return (
    <div className="page eq bd">
      <PageTitle icon={<Gauge size={20} strokeWidth={1.5} />} title={`${m.pending.length} reviews pending · ${m.assetsAwaiting.length} assets awaiting authorized release`} sub={`Snapshot ${fmtDateTime(new Date(nowMs()).toISOString())} (demo clock, Asia/Riyadh). Review counts are jobs; release counts are distinct assets.`} />
      <QTabs current="quality" counts={{ 'quality/queue': m.pending.length, 'quality/release': m.assetsAwaiting.length }} />
      <QStrip />
      <section className="kpis eq-kpis" aria-label="Quality summary">
        {kpi('Pending reviews', m.pending.length, `${m.overdue.length} older than the 12 h example target`, '#quality/queue')}
        {kpi('Correction required', m.corrections.length, `${m.openFindings.length} open finding(s)`, '#quality/queue?f=correction')}
        {kpi('Accepted, awaiting release', m.accepted.length, 'Jobs whose current version is accepted', '#quality/release')}
        {kpi('Assets awaiting release', m.assetsAwaiting.length, `${m.blocked.length} with a blocked gate`, '#quality/release')}
        {kpi('Active equipment holds', m.holds.length, m.holds.map((h) => h.assetId).join(', ') || 'None', '#quality/release')}
        {kpi('Released (7 days)', m.released.length, 'Distinct release records, simulated', '#quality/history')}
      </section>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(320px, 1fr))', gap: 12 }}>
        <section className="card" aria-label="Queue aging">
          <h2 className="card-title">Pending review aging</h2>
          <ul className="blist">
            <li><span>Under 4 h</span><b>{band(0, 4)}</b></li><li><span>4–12 h</span><b>{band(4, 12)}</b></li><li><span>12–24 h</span><b>{band(12, 24)}</b></li><li><span>Over 24 h</span><b>{band(24, 1e9)}</b></li>
          </ul>
          <p className="faint" style={{ fontSize: 12 }}>Age runs from the current submission receipt. Superseded versions are not counted. First-pass acceptance: {firstPass.length ? `${fpAccepted}/${firstPass.length} decided first submissions` : 'not enough history'}.</p>
        </section>
        <section className="card" aria-label="Release blockers">
          <h2 className="card-title">Assets blocked at the release gate</h2>
          {m.blocked.length ? <ul className="blist">{m.blocked.map((a) => { const g = releaseAssessment(db, a.id).gates.filter((x) => x.state === 'Blocked'); return <li key={a.id}><span><AssetLink id={a.id} /> {g[0]?.label}{g.length > 1 ? ` (+${g.length - 1} more)` : ''}</span><a className="btn" href={`#quality/release/${a.id}`}>Open gate</a></li>; })}</ul> : <Empty>No asset is blocked.</Empty>}
        </section>
        <section className="card" aria-label="AI summary">
          <h2 className="card-title">Quality Agent summary <span className="badge sim">Simulated</span></h2>
          <p style={{ fontSize: 13 }}>{m.pending.length ? `${m.pending.length} submission(s) wait for review; ${m.pending.filter((w) => reviewState(db, w).open.length).length} still carry an open finding. ` : 'No submission waits for review. '}{m.blocked.length ? `${m.blocked.length} asset(s) cannot be released yet; each gate names its owner.` : ''}</p>
          <p className="faint" style={{ fontSize: 12 }}>Operational summary only. It is not a safety assessment and never ranks speed above quality.</p>
        </section>
      </div>
    </div>
  );
}

const QKEY = 'tct-gse-demo:quality-filter';
/** S03: review queue with assignment. Filters survive opening a review and coming back. */
export function QQueue() {
  const db = useDb();
  const { user, requestAction } = useApp();
  const [f, setF] = useState<{ q: string; status: string; site: string }>(() => { try { return { q: '', status: 'open', site: 'all', ...JSON.parse(sessionStorage.getItem(QKEY) ?? '{}') }; } catch { return { q: '', status: 'open', site: 'all' }; } });
  const set = (p: Partial<typeof f>) => { const n = { ...f, ...p }; setF(n); sessionStorage.setItem(QKEY, JSON.stringify(n)); };
  const sites = siteScope(user, db);
  const m = qualityMetrics(db, user);
  const rows = db.workOrders.filter((w) => sites.includes(w.siteId) && (f.site === 'all' || w.siteId === f.site) && db.reviews.some((r) => r.workOrderId === w.id))
    .filter((w) => f.status === 'all' || (f.status === 'open' ? ['Awaiting Review', 'Correction Required'].includes(w.status) : f.status === 'correction' ? w.status === 'Correction Required' : w.status === 'Awaiting Review'))
    .filter((w) => !f.q || `${w.id} ${w.assetId} ${w.title}`.toLowerCase().includes(f.q.toLowerCase()))
    .sort((a, b) => m.ageH(b) - m.ageH(a));
  return (
    <div className="page eq bd">
      <PageTitle icon={<ListChecks size={20} strokeWidth={1.5} />} title="Review queue" sub="Oldest current submission first. Priority basis is shown; the AI never overrides technical priority. Only eligible reviewers can be assigned." />
      <QTabs current="quality/queue" />
      <QStrip />
      <section className="card" aria-label="Queue">
        <div className="filters" style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'end' }}>
          <label>Search<input className="input" placeholder="Job or asset" value={f.q} onChange={(e) => set({ q: e.target.value })} /></label>
          <label>Status<select className="select" value={f.status} onChange={(e) => set({ status: e.target.value })}><option value="open">Open</option><option value="pending">Awaiting review</option><option value="correction">Correction required</option><option value="all">All with a review</option></select></label>
          <label>Site<select className="select" value={f.site} onChange={(e) => set({ site: e.target.value })}><option value="all">All sites in scope</option>{sites.map((s) => <option key={s} value={s}>{siteName(db, s)}</option>)}</select></label>
        </div>
        {rows.length ? <div className="tbl-wrap"><table className="tbl"><thead><tr><th>Review</th><th>Asset / job</th><th>Version · age</th><th>Inspection</th><th>Assigned</th><th>Evidence completeness</th><th>Blockers</th><th>Status</th><th></th></tr></thead><tbody>
          {rows.map((w) => { const s = reviewState(db, w); const gaps = s.ins ? inspectionGaps(db, s.ins) : ['No inspection']; const elig = s.rv ? eligibleReviewers(db, s.rv).filter((c) => c.eligible) : [];
            return <tr key={w.id}>
              <td className="mono">{s.rv?.id}</td>
              <td><ReviewLink id={w.id} /> <AssetLink id={w.assetId} /><div className="faint" style={{ fontSize: 11 }}>{siteName(db, w.siteId)}</div></td>
              <td>{s.sub ? `v${s.sub.version} · ${ageText(m.ageH(w))}` : '—'}</td>
              <td style={{ fontSize: 12 }}>{s.ins ? `${s.ins.templateId} rev ${s.ins.templateRevision}` : '—'}</td>
              <td>{who(db, s.rv?.assignedTo)}{can(user.role, 'quality.assign') && w.status === 'Awaiting Review' && <select className="select" aria-label={`Assign reviewer for ${w.id}`} value="" onChange={(e) => e.target.value && requestAction({ title: `${w.id} · Assign quality reviewer`, input: { actionType: 'q_assign', target: { kind: 'workOrder', id: w.id }, params: { reviewerId: e.target.value } } })} style={{ marginInlineStart: 6, maxWidth: 140 }}><option value="">Assign…</option>{elig.map((c) => <option key={c.user.id} value={c.user.id}>{c.user.name}</option>)}</select>}{s.rv && !elig.length && <div className="err-t" style={{ fontSize: 11 }}>No eligible reviewer: escalate to supervisor</div>}</td>
              <td style={{ fontSize: 12 }} className={gaps.length ? 'err-t' : ''}>{gaps.length ? `${gaps.length} gap(s)` : 'Complete (not a pass)'}</td>
              <td style={{ fontSize: 12 }}>{s.open.length ? `${s.open.length} open finding(s)` : 'None'}{s.stale ? ' · stale revision' : ''}</td>
              <td>{s.sub ? <OutcomeBadge o={w.status === 'Correction Required' ? 'Correction required' : s.sub.outcome} /> : '—'}</td>
              <td><a className="btn" href={`#quality/review/${w.id}`}>Open</a></td>
            </tr>; })}
        </tbody></table></div> : <Empty>No reviews match these filters.</Empty>}
        <p className="faint" style={{ fontSize: 12 }}>Priority basis: age of the current submission (example 12 h target). Evidence completeness is separate from pass/fail and from any technical determination.</p>
      </section>
    </div>
  );
}

/** S02: inspection registry. A printable reference, never a release certificate. */
export function QInspections() {
  const db = useDb();
  const { user } = useApp();
  const sites = siteScope(user, db);
  const rows = db.inspections.filter((i) => sites.includes(i.siteId));
  return (
    <div className="page eq bd">
      <PageTitle icon={<ClipboardCheck size={20} strokeWidth={1.5} />} title={`${rows.length} inspections`} sub="Inspections are created from their job (technician starts the checklist in the mobile app or job page) using the current approved template. One inspection per job; duplicates are refused." />
      <QTabs current="quality/inspections" />
      <QStrip />
      <section className="card" aria-label="Inspection registry">
        {rows.length ? <div className="tbl-wrap"><table className="tbl"><thead><tr><th>Inspection</th><th>Asset / job</th><th>Category</th><th>Template</th><th>Recorded by</th><th>Submitted</th><th>State</th><th>Unresolved</th></tr></thead><tbody>
          {rows.map((i) => { const w = db.workOrders.find((x) => x.id === i.workOrderId)!; const g = inspectionGaps(db, i); const s = latestSubmission(db, w.id);
            return <tr key={i.id}><td className="mono">{i.id}</td><td><AssetLink id={i.assetId} /> <WoLink id={i.workOrderId} /></td><td>{i.kind}</td><td>{i.templateId} rev {i.templateRevision}</td><td>{who(db, i.submittedBy ?? i.assignedTo)}</td><td>{i.submittedAt ? fmtDateTime(i.submittedAt) : '—'} {s ? <span className="faint">(v{i.forSubmission})</span> : ''}</td><td>{i.state}</td>
              <td style={{ fontSize: 12 }} className={g.length ? 'err-t' : ''}>{g.length ? g.join('; ') : db.qFindings.filter((f) => f.workOrderId === w.id && f.status === 'Open').length ? 'Open finding' : 'None'}</td></tr>; })}
        </tbody></table></div> : <Empty>No inspections in your scope.</Empty>}
      </section>
    </div>
  );
}
