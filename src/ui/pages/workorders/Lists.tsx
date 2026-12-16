import { Download, PlayCircle, Sparkles, Wrench } from 'lucide-react';
import { DAY, fmtDateTime, fmtDay, ms, nowMs } from '../../../domain/clock';
import { can } from '../../../domain/rbac';
import type { WOStatus } from '../../../domain/types';
import { BOARD_COLUMNS, isOverdue, nextAction, openHold, queryWorkOrders, woMetrics } from '../../../domain/workorders';
import { runWoEscalations } from '../../../services/workorders';
import { useApp, useDb } from '../../app-state';
import { Empty, WOBadge } from '../../components/primitives';
import { downloadCsv, PageTitle, siteName } from '../equipment/common';
import { Bars, errText, PriBadge, StatusCell, techName, useWoFilters, WoFilterBar, WoLink, WoStrip, WoTabs } from './common';

/** S01: work order overview. Snapshot counts are current state; closed counts are for the stated period. */
export function WoOverview() {
  const db = useDb();
  const { user, openDrawer, toast } = useApp();
  const [f, setF, filters] = useWoFilters();
  const range = { start: nowMs() - 30 * DAY, end: nowMs() };
  const m = woMetrics(db, user, { ...filters, status: undefined }, range);
  const kpi = (label: string, n: number, sub: string, href: string, cls = '') => <a className={`kpi ${cls}`} href={href}><div className="k-label">{label}</div><div className="k-val">{n}</div><div className="k-sub">{sub}</div></a>;
  const urgent = m.open.filter((w) => isOverdue(w) || w.priority === 'P1' || w.status === 'On Hold').sort((a, b) => a.priority.localeCompare(b.priority) || ms(a.dueAt) - ms(b.dueAt)).slice(0, 8);
  const escalate = () => { try { const r = runWoEscalations(user); toast('ok', `Overdue check: ${r.sent} escalation(s) sent, ${r.skipped} already notified.`); } catch (e) { toast('err', errText(e)); } };
  return (
    <div className="page eq bd">
      <PageTitle icon={<Wrench size={20} strokeWidth={1.5} />} title={<>{m.open.length} open jobs. <span className="muted-serif">{m.overdue.length} overdue, {m.onHold.length} on hold, {m.awaitingReview.length} awaiting review.</span></>}
        sub="Every maintenance job from request to verified closure, with tasks, labor, parts, evidence and audit in one record."
        actions={<>
          <button className="btn" onClick={() => openDrawer({ type: 'copilot', question: 'Which jobs are blocked and what is needed to unblock them?' })}><Sparkles size={15} />Ask Copilot</button>
          {can(user.role, 'notify.escalate') && <button className="btn" onClick={escalate} title="Simulated scheduler: rule AR-34, one notification per overdue job"><PlayCircle size={15} />Run overdue check</button>}
          {can(user.role, 'wo.createDraft') && <a className="btn primary" href="#work-orders/new">New job</a>}
        </>} />
      <WoTabs current="work-orders" counts={{ 'work-orders/blockers': m.onHold.length, 'work-orders/reviews': m.awaitingReview.length }} />
      <WoStrip />
      <WoFilterBar f={f} set={setF} hideStatus />
      <section className="kpis eq-kpis" aria-label="Job summary (current snapshot)">
        {kpi('Draft', m.draft.length, 'Need triage: priority, scope, template', '#work-orders/list?status=Draft')}
        {kpi('Triaged', m.triaged.length, 'Ready to assign', '#work-orders/list?status=Triaged')}
        {kpi('Assigned', m.assigned.length, 'Waiting for the technician to start', '#work-orders/list?status=Assigned')}
        {kpi('In progress', m.inProgress.length, 'Includes correction required', '#work-orders/list?status=In Progress')}
        {kpi('On hold', m.onHold.length, `${m.partsBlocked.length} waiting for parts`, '#work-orders/blockers', m.onHold.length ? 'warn' : '')}
        {kpi('Awaiting review', m.awaitingReview.length, 'Submitted; quality review fixture or correction', '#work-orders/reviews')}
        {kpi('Overdue', m.overdue.length, 'Open past due target; target never moves', '#work-orders/list?overdue=1', m.overdue.length ? 'alert' : '')}
        <div className="kpi"><div className="k-label">Closed, last 30 days</div><div className="k-val">{m.closedInRange.length}</div><div className="k-sub">{m.turnaroundAvgHours == null ? 'No closures in the period' : `Avg ${m.turnaroundAvgHours.toFixed(1)} h created to closed · ${m.laborHoursClosed.toFixed(1)} h labor`}</div></div>
      </section>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(320px, 1fr))', gap: 12, marginTop: 12 }}>
        <section className="card" aria-label="Jobs by status">
          <div className="card-h"><h2>Jobs by lifecycle state</h2><span className="faint" style={{ fontSize: 12 }}>All {m.total} visible jobs</span></div>
          <Bars label="Jobs by status" rows={m.statusCounts.map((s) => ({ key: s.status, label: s.status, value: s.count, href: `#work-orders/list?status=${s.status}`, color: s.status === 'On Hold' ? 'var(--warning)' : undefined }))} />
        </section>
        <section className="card" aria-label="Needs attention">
          <div className="card-h"><h2>Needs attention</h2><span className="faint" style={{ fontSize: 12 }}>P1, overdue or on hold</span></div>
          {urgent.length ? <ul className="blist">{urgent.map((w) => <li key={w.id}><span><WoLink id={w.id} /> <PriBadge p={w.priority} /> <WOBadge s={w.status} /> {w.assetId} · {w.title}<div className="faint" style={{ fontSize: 12 }}>Next: {nextAction(db, w)}{isOverdue(w) ? ` · overdue since ${fmtDateTime(w.dueAt)}` : ''}</div></span></li>)}</ul> : <Empty>Nothing urgent in your scope.</Empty>}
        </section>
      </div>
    </div>
  );
}

/** Reads `?status=…&overdue=1` from the hash so overview links land on a filtered list. */
function useQueryPreset(set: (p: Record<string, unknown>) => void) {
  const q = location.hash.split('?')[1];
  if (!q) return;
  const sp = new URLSearchParams(q);
  history.replaceState(null, '', location.hash.split('?')[0]);
  set({ status: sp.get('status') ?? 'all', overdue: sp.get('overdue') === '1', woType: 'all', priority: 'all', technicianId: 'all', source: 'all', q: '' });
}

/** S02: list view. */
export function WoList() {
  const db = useDb();
  const { user } = useApp();
  const [f, setF, filters] = useWoFilters();
  useQueryPreset(setF);
  const rows = queryWorkOrders(db, user, filters).sort((a, b) => a.priority.localeCompare(b.priority) || ms(a.dueAt) - ms(b.dueAt));
  const exportCsv = () => downloadCsv('work-orders-demo.csv', [['Job', 'Type', 'Priority', 'Status', 'Asset', 'Site', 'Technician', 'Due', 'Source', 'Next action'],
    ...rows.map((w) => [w.id, w.type, w.priority, w.status, w.assetId, siteName(db, w.siteId), techName(db, w.assignedTechnicianId), w.dueAt, w.source ?? 'Manual request', nextAction(db, w)])]);
  return (
    <div className="page eq bd">
      <PageTitle icon={<Wrench size={20} strokeWidth={1.5} />} title={<>{rows.length} job{rows.length === 1 ? '' : 's'} <span className="muted-serif">match the filters</span></>}
        actions={<><button className="btn" onClick={exportCsv}><Download size={15} />Export CSV</button>{can(user.role, 'wo.createDraft') && <a className="btn primary" href="#work-orders/new">New job</a>}</>} />
      <WoTabs current="work-orders/list" />
      <WoStrip />
      <WoFilterBar f={f} set={setF} />
      <section className="card" aria-label="Jobs">
        {rows.length ? <div className="tbl-wrap"><table className="tbl"><thead><tr><th>Job</th><th>Priority</th><th>Status</th><th>Asset</th><th>Site</th><th>Type · source</th><th>Technician</th><th>Due</th><th>Next action</th></tr></thead><tbody>
          {rows.map((w) => (
            <tr key={w.id}>
              <td><WoLink id={w.id} /><div className="faint" style={{ fontSize: 11, maxWidth: 220 }}>{w.title}</div></td>
              <td><PriBadge p={w.priority} /></td>
              <td><StatusCell w={w} />{w.status === 'On Hold' && <div className="faint" style={{ fontSize: 11 }}>{openHold(db, w.id)?.reason ?? w.holdReason}</div>}</td>
              <td><a className="chip ref" href={`#equipment/${w.assetId}`}>{w.assetId}</a></td>
              <td>{siteName(db, w.siteId).replace('Demo ', '')}</td>
              <td>{w.type}<div className="faint" style={{ fontSize: 11 }}>{w.source ?? 'Manual request'}{w.faultId ? ` · ${w.faultId}` : ''}{w.pmInstanceId ? ` · ${w.pmInstanceId}` : ''}</div></td>
              <td>{techName(db, w.assignedTechnicianId)}</td>
              <td className={isOverdue(w) ? 'err-t' : ''}>{fmtDay(ms(w.dueAt))}</td>
              <td style={{ fontSize: 12 }}>{nextAction(db, w)}</td>
            </tr>))}
        </tbody></table></div> : <Empty>No jobs match these filters. Clear a filter or widen the site.</Empty>}
      </section>
    </div>
  );
}

/** S02: board view. Columns are lifecycle states; moving a job happens only through a governed preview in the workspace (no drag-and-drop status edits). */
export function WoBoard() {
  const db = useDb();
  const { user } = useApp();
  const [f, setF, filters] = useWoFilters();
  const rows = queryWorkOrders(db, user, { ...filters, status: undefined });
  const cols: WOStatus[] = f.status === 'terminal' ? ['Closed', 'Cancelled'] : BOARD_COLUMNS.filter((s) => f.status === 'all' || !['Closed', 'Cancelled'].includes(s));
  return (
    <div className="page eq bd">
      <PageTitle icon={<Wrench size={20} strokeWidth={1.5} />} title="Job board" sub="Grouped by lifecycle state. Open a card to act; every status change goes through a preview with checks." />
      <WoTabs current="work-orders/board" />
      <WoStrip />
      <WoFilterBar f={f} set={setF} />
      <div style={{ display: 'grid', gridAutoFlow: 'column', gridAutoColumns: 'minmax(220px, 1fr)', gap: 10, overflowX: 'auto', paddingBottom: 8 }} role="list" aria-label="Board columns">
        {cols.map((s) => {
          const items = rows.filter((w) => w.status === s || (s === 'Awaiting Review' && w.status === 'Completed by Technician')).sort((a, b) => a.priority.localeCompare(b.priority) || ms(a.dueAt) - ms(b.dueAt));
          return (
            <section key={s} className="card" role="listitem" aria-label={`${s}: ${items.length}`} style={{ padding: 10, minHeight: 120 }}>
              <div className="card-h" style={{ marginBottom: 6 }}><h3 style={{ fontSize: 13 }}>{s}</h3><span className="sp mono faint">{items.length}</span></div>
              <div style={{ display: 'grid', gap: 6 }}>
                {items.map((w) => (
                  <a key={w.id} href={`#work-orders/${w.id}`} className="card" style={{ padding: 8, display: 'block', color: 'inherit', textDecoration: 'none', borderColor: isOverdue(w) ? 'var(--critical)' : undefined }}>
                    <div style={{ display: 'flex', gap: 4, alignItems: 'center', flexWrap: 'wrap' }}><b className="mono" style={{ fontSize: 12 }}>{w.id}</b><PriBadge p={w.priority} />{isOverdue(w) && <span className="badge sev-High">Overdue</span>}</div>
                    <div style={{ fontSize: 12.5, margin: '2px 0' }}>{w.assetId} · {w.title}</div>
                    <div className="faint" style={{ fontSize: 11 }}>{techName(db, w.assignedTechnicianId)}{w.status === 'On Hold' ? ` · ${openHold(db, w.id)?.reason ?? w.holdReason}` : ''}</div>
                  </a>))}
                {!items.length && <span className="faint" style={{ fontSize: 12 }}>None</span>}
              </div>
            </section>);
        })}
      </div>
    </div>
  );
}
