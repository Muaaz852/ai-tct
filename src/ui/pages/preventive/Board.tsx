import { ClipboardList } from 'lucide-react';
import type { ActionType } from '../../../domain/types';
import { useState } from 'react';
import { fmtDay, ms } from '../../../domain/clock';
import { blockedByParts, occurrences, pmMetrics, type PmOcc } from '../../../domain/pm';
import { can } from '../../../domain/rbac';
import { equivalentPmJob } from '../../../services/pm';
import { useApp, useDb } from '../../app-state';
import { Empty } from '../../components/primitives';
import { PageTitle, siteName } from '../equipment/common';
import { AssetLink, DueBadge, OccLink, PmFilterBar, PmStrip, PmTabs, PolicyLink, targetText, usePmFilters, WoLink, WorkBadge } from './common';

const VIEWS: [string, string][] = [['upcoming', 'Upcoming'], ['today', 'Due today'], ['overdue', 'Overdue'], ['needs-data', 'Needs data / review'], ['in-progress', 'In progress'], ['completed', 'Completed'], ['open', 'All open']];
const EXTRA: Record<string, string> = { scheduled: 'Scheduled or assigned', 'needs-planning': 'Awaiting resource planning', parts: 'Parts-blocked', review: 'Awaiting review' };

export default function PmDueBoard({ initial }: { initial?: string }) {
  const db = useDb();
  const { user, requestAction, openDrawer } = useApp();
  const [f, setF, filters] = usePmFilters();
  const [view, setView] = useState(initial || 'open');
  const [sel, setSel] = useState<string[]>([]);
  const m = pmMetrics(db, user, filters);
  const all = occurrences(db, user, { ...filters, state: 'all' });
  const pick = (o: PmOcc) => {
    switch (view) {
      case 'upcoming': return o.state === 'Upcoming';
      case 'today': return o.state === 'Due today';
      case 'overdue': return o.state === 'Overdue';
      case 'needs-data': return o.state === 'Needs data';
      case 'in-progress': return o.inst.status === 'Scheduled' && o.work === 'In progress';
      case 'completed': return o.inst.status === 'Completed';
      case 'scheduled': return m.scheduled.some((x) => x.inst.id === o.inst.id);
      case 'needs-planning': return m.needsPlanning.some((x) => x.inst.id === o.inst.id);
      case 'parts': return m.partsBlocked.some((x) => x.inst.id === o.inst.id);
      case 'review': return m.awaitingReview.some((x) => x.inst.id === o.inst.id);
      default: return o.inst.status === 'Scheduled' && o.state !== 'Later';
    }
  };
  const rows = all.filter(pick).sort((a, b) => (view === 'completed' ? ms(b.inst.completedAt ?? b.inst.dueAt) - ms(a.inst.completedAt ?? a.inst.dueAt) : ms(a.inst.dueAt) - ms(b.inst.dueAt)));
  const count = (v: string) => all.filter((o) => ({ upcoming: o.state === 'Upcoming', today: o.state === 'Due today', overdue: o.state === 'Overdue', 'needs-data': o.state === 'Needs data', 'in-progress': o.inst.status === 'Scheduled' && o.work === 'In progress', completed: o.inst.status === 'Completed', open: o.inst.status === 'Scheduled' && o.state !== 'Later' } as Record<string, boolean>)[v]).length;
  const priority = (o: PmOcc) => (o.state === 'Overdue' ? 'High' : o.state === 'Due today' ? 'Medium' : o.state === 'Needs data' ? 'Review' : 'Low');
  const why = (o: PmOcc) => (o.state === 'Overdue' ? `Overdue ${o.rem.days != null ? -o.rem.days : ''} d (policy target missed)` : o.state === 'Due today' ? 'Due on the local day' : o.state === 'Needs data' ? 'Due cannot be confirmed' : 'Within the horizon');
  const constraint = (o: PmOcc) => [blockedByParts(db, o) && 'Parts', o.asset.availability !== 'Available' && o.asset.availability !== 'In Use' && o.asset.availability, o.inst.needsData && 'Data gap'].filter(Boolean).join(', ') || '—';
  const owner = (o: PmOcc) => db.technicians.find((t) => t.id === (o.job?.assignedTechnicianId ?? o.inst.plannedSlot?.technicianId))?.name ?? (o.job ? 'Unassigned' : '—');
  const eligible = sel.map((id) => rows.find((r) => r.inst.id === id)).filter(Boolean) as PmOcc[];
  const bulkOk = eligible.filter((o) => !equivalentPmJob(db, o.inst) && o.state !== 'Needs data' && o.inst.status === 'Scheduled');
  const bulkSkip = eligible.filter((o) => !bulkOk.includes(o));
  const reasonSkip = (o: PmOcc) => (equivalentPmJob(db, o.inst) ? `${equivalentPmJob(db, o.inst)!.id} already covers it` : o.state === 'Needs data' ? 'Due state unknown' : 'Not open');
  const toggle = (id: string) => setSel((s) => (s.includes(id) ? s.filter((x) => x !== id) : [...s, id]));
  const act = (o: PmOcc, actionType: ActionType, title: string) => requestAction({ input: { actionType, target: { kind: 'pmInstance', id: o.inst.id } }, title: `${o.inst.id} · ${title}` });

  return (
    <div className="page eq bd">
      <PageTitle icon={<ClipboardList size={20} strokeWidth={1.5} />} title={<>Due and overdue board <span className="muted-serif">{rows.length} shown.</span></>}
        sub="Due status, work state and planned slot are separate. A manual change cannot mark an overdue item complete or move its due date." />
      <PmTabs current="preventive/due" />
      <PmStrip />
      <nav className="tabs" aria-label="Board views" style={{ marginTop: 4 }}>
        {VIEWS.map(([v, l]) => <button key={v} className="tab" aria-current={view === v ? 'page' : undefined} onClick={() => { setView(v); setSel([]); }}>{l}<span className="tab-n">{count(v)}</span></button>)}
        {EXTRA[view] && <button className="tab" aria-current="page">{EXTRA[view]}<span className="tab-n">{rows.length}</span></button>}
      </nav>
      <PmFilterBar f={f} set={setF} show={['site', 'type', 'policy', 'trigger', 'q']} />

      {eligible.length > 0 && (
        <div className="callout" role="region" aria-label="Bulk job preview" style={{ marginBottom: 8 }}>
          <b>{eligible.length} selected.</b> Eligible for a draft job: {bulkOk.map((o) => o.inst.id).join(', ') || 'none'}. Skipped: {bulkSkip.map((o) => `${o.inst.id} (${reasonSkip(o)})`).join('; ') || 'none'}.
          <div style={{ marginTop: 6, display: 'flex', gap: 6, flexWrap: 'wrap' }}>
            {can(user.role, 'wo.createPmDraft') && bulkOk.map((o) => <button key={o.inst.id} className="btn sm" onClick={() => act(o, 'pm_create_job_draft', 'Draft job')}>Preview draft for {o.inst.id}</button>)}
            <span className="faint" style={{ fontSize: 12 }}>Each draft is previewed and confirmed on its own. No blind bulk action.</span>
            <button className="btn sm ghost" onClick={() => setSel([])}>Clear selection</button>
          </div>
        </div>
      )}

      <section className="card" aria-label="Occurrences">
        {rows.length ? <div className="tbl-wrap"><table className="tbl"><thead><tr>
          <th><span className="sr-only">Select</span></th><th>Priority</th><th>Occurrence</th><th>Asset</th><th>Site</th><th>Policy</th><th>Trigger target</th><th>Reading</th><th>Remaining</th><th>Owner</th><th>Planned slot</th><th>Job</th><th>Work state</th><th>Constraint</th><th>Actions</th></tr></thead><tbody>
          {rows.map((o) => (
            <tr key={o.inst.id} className={o.inst.status === 'Completed' ? 'dim' : ''}>
              <td>{o.inst.status === 'Scheduled' && <input type="checkbox" aria-label={`Select ${o.inst.id}`} checked={sel.includes(o.inst.id)} onChange={() => toggle(o.inst.id)} />}</td>
              <td><DueBadge s={o.state} /><div className="faint" style={{ fontSize: 11 }} title="Recommendation: derived from due state, constraints and policy (KB-PM-005)">{priority(o)} · {why(o)}</div></td>
              <td><OccLink id={o.inst.id} /><div className="faint" style={{ fontSize: 11 }}>{o.inst.completedAt ? `Completed ${fmtDay(ms(o.inst.completedAt))}` : o.inst.ackAt ? 'Acknowledged' : ''}</div></td>
              <td><AssetLink id={o.asset.id} /><div className="faint" style={{ fontSize: 11 }}>{o.asset.model}</div></td>
              <td>{siteName(db, o.asset.siteId).replace('Demo ', '')}<div className="faint" style={{ fontSize: 11 }}>{db.customers.find((c) => c.id === o.asset.customerId)?.name ?? 'Pool'}</div></td>
              <td><PolicyLink p={o.policy} /></td>
              <td>{targetText(o.inst)}<div className="faint" style={{ fontSize: 11 }}>{o.inst.dueBasis === 'estimate' ? 'Estimate' : o.inst.dueBasis === 'meter' ? 'Meter reached' : 'Confirmed date'}</div></td>
              <td className="mono">{o.asset.meterHours != null ? `${o.asset.meterHours} ${o.inst.meterUnit ?? 'h'}` : 'n/a'}</td>
              <td>{o.rem.text}</td><td>{owner(o)}</td>
              <td>{o.inst.plannedSlot ? `${fmtDay(ms(o.inst.plannedSlot.start))} (${o.inst.plannedSlot.status})` : '—'}</td>
              <td><WoLink id={o.job?.id} /></td><td><WorkBadge s={o.work} /></td><td>{constraint(o)}</td>
              <td><div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                <a className="btn sm" href={`#preventive/occurrences/${o.inst.id}`}>View</a>
                {o.inst.status === 'Scheduled' && can(user.role, 'pm.acknowledge') && !o.inst.ackAt && ['Overdue', 'Due today'].includes(o.state) && <button className="btn sm" onClick={() => act(o, 'pm_acknowledge', 'Acknowledge')}>Acknowledge</button>}
                {o.inst.status === 'Scheduled' && !o.job && o.state !== 'Needs data' && can(user.role, 'wo.createPmDraft') && <button className="btn sm" onClick={() => act(o, 'pm_create_job_draft', 'Draft job')}>Preview job</button>}
                {o.inst.status === 'Scheduled' && can(user.role, 'assignment.propose') && <button className="btn sm" onClick={() => act(o, 'pm_plan_slot', 'Propose slot')}>Plan slot</button>}
                {o.inst.status === 'Scheduled' && o.state === 'Needs data' && <button className="btn sm" onClick={() => openDrawer({ type: 'copilot', question: `Show the next service requirement for ${o.asset.id}` })}>Why?</button>}
              </div></td>
            </tr>))}
        </tbody></table></div> : <Empty>No occurrences in this view for the current filters.</Empty>}
      </section>
    </div>
  );
}
