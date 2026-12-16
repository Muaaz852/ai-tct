import { DemoBadge, TabsNav } from '../equipment/common';
import { AlertTriangle, CalendarClock, CalendarDays, ClipboardList, FileText, History, Link2, Workflow } from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import { fmtDay, ms } from '../../../domain/clock';
import { dueState, remaining, type PmDueState, type PmFilters, type PmOcc, type WorkState } from '../../../domain/pm';
import { siteScope } from '../../../domain/rbac';
import type { DB, PMInstance, PMPolicyDef } from '../../../domain/types';
import { useApp, useDb } from '../../app-state';

export const PM_TABS: { route: string; label: string; icon: ReactNode }[] = [
  { route: 'preventive', label: 'Overview', icon: <CalendarClock size={14} strokeWidth={1.6} /> },
  { route: 'preventive/policies', label: 'Policies', icon: <FileText size={14} strokeWidth={1.6} /> },
  { route: 'preventive/enrollments', label: 'Enrollments', icon: <Link2 size={14} strokeWidth={1.6} /> },
  { route: 'preventive/due', label: 'Due board', icon: <ClipboardList size={14} strokeWidth={1.6} /> },
  { route: 'preventive/calendar', label: 'Calendar', icon: <CalendarDays size={14} strokeWidth={1.6} /> },
  { route: 'preventive/history', label: 'Service history', icon: <History size={14} strokeWidth={1.6} /> },
  { route: 'preventive/exceptions', label: 'Exceptions & approvals', icon: <AlertTriangle size={14} strokeWidth={1.6} /> },
  { route: 'preventive/automation', label: 'Automation', icon: <Workflow size={14} strokeWidth={1.6} /> },
];
export function PmTabs({ current, counts }: { current: string; counts?: Partial<Record<string, number>> }) {
  return <TabsNav label="Preventive maintenance sections" current={current} items={PM_TABS.map((t) => ({ ...t, count: counts?.[t.route] }))} />;
}
export function PmStrip() { return <DemoBadge note="Intervals are synthetic demo fixtures, not OEM or TCT recommendations. Scheduler, AI, RAG and MCP are simulated." />; }

const DUE_CLASS: Record<PmDueState, string> = { Overdue: 'sev-High', 'Due today': 'sev-Medium', Upcoming: 'sev-Low', Later: 'sev-Low', 'Needs data': 'sev-Medium', Completed: 'st-Available', Cancelled: 'sev-Low' };
export const DueBadge = ({ s }: { s: PmDueState }) => <span className={`badge ${DUE_CLASS[s]}`}>{s}</span>;
export const WorkBadge = ({ s }: { s: WorkState }) => <span className="badge sev-Low">{s}</span>;
const POL_CLASS: Record<PMPolicyDef['state'], string> = { Approved: 'st-Available', Draft: 'sev-Low', 'Pending approval': 'sev-Medium', Rejected: 'sev-High', Superseded: 'sev-Low' };
export const PolicyBadge = ({ s }: { s: PMPolicyDef['state'] }) => <span className={`badge ${POL_CLASS[s]}`}>{s}</span>;
export const OccLink = ({ id, label }: { id: string; label?: string }) => <a className="chip ref" href={`#preventive/occurrences/${id}`}>{label ?? id}</a>;
export const WoLink = ({ id }: { id?: string }) => {
  const { openDrawer } = useApp();
  return id ? <button className="chip ref" onClick={(e) => { e.stopPropagation(); openDrawer({ type: 'record', ref: { kind: 'workOrder', id } }); }}>{id}</button> : <span className="faint">No job</span>;
};
export const AssetLink = ({ id }: { id: string }) => <a className="chip ref" href={`#equipment/${id}`}>{id}</a>;
export const PolicyLink = ({ p }: { p?: PMPolicyDef }) => (p ? <a className="chip ref" href={`#preventive/policies/${encodeURIComponent(p.id)}`} title={p.name}>{p.code} r{p.revision}</a> : <span className="faint">Legacy</span>);

/** Target column: confirmed date, meter target or estimate, labeled honestly. */
export function targetText(i: PMInstance): ReactNode {
  if (i.needsData && i.dueBasis !== 'date') return <span className="faint">Unknown (needs data)</span>;
  const parts: string[] = [];
  if (i.dueBasis === 'estimate') parts.push(`est. ${fmtDay(ms(i.dueAt))} (not confirmed)`);
  else parts.push(i.dueBasis === 'meter' ? `reached ${fmtDay(ms(i.dueAt))}` : fmtDay(ms(i.dueAt)));
  if (i.targetMeter != null) parts.push(`${i.targetMeter} ${i.meterUnit ?? 'h'}`);
  return <>{parts.join(' · ')}</>;
}
export const remText = (db: DB, i: PMInstance) => remaining(db, i).text;
export const stateOf = (i: PMInstance) => dueState(i);

const KEY = 'tct-gse-demo:pm-filters:v1';
export interface PmUiFilters { siteId: string; typeId: string; policyCode: string; trigger: string; q: string }
const DEF: PmUiFilters = { siteId: 'all', typeId: 'all', policyCode: 'all', trigger: 'all', q: '' };
export function usePmFilters(): [PmUiFilters, (p: Partial<PmUiFilters>) => void, PmFilters] {
  const { user } = useApp();
  const db = useDb();
  const [f, set] = useState<PmUiFilters>(() => { try { return { ...DEF, ...JSON.parse(sessionStorage.getItem(KEY) ?? '{}') }; } catch { return DEF; } });
  useEffect(() => { try { sessionStorage.setItem(KEY, JSON.stringify(f)); } catch { /* ignore */ } }, [f]);
  const allowed = siteScope(user, db);
  const siteId = f.siteId !== 'all' && !allowed.includes(f.siteId) ? 'all' : f.siteId;
  const filters: PmFilters = { siteIds: siteId === 'all' ? undefined : [siteId], typeId: f.typeId === 'all' ? undefined : f.typeId, policyCode: f.policyCode === 'all' ? undefined : f.policyCode, trigger: f.trigger === 'all' ? undefined : f.trigger, q: f.q || undefined };
  return [{ ...f, siteId }, (p) => set((c) => ({ ...c, ...p })), filters];
}
export function PmFilterBar({ f, set, show = ['site', 'type', 'policy', 'trigger'] }: { f: PmUiFilters; set: (p: Partial<PmUiFilters>) => void; show?: string[] }) {
  const db = useDb();
  const { user } = useApp();
  const sites = siteScope(user, db);
  const codes = [...new Set(db.pmDefs.map((p) => p.code))];
  const dirty = f.siteId !== 'all' || f.typeId !== 'all' || f.policyCode !== 'all' || f.trigger !== 'all' || f.q;
  return (
    <div className="filters" role="group" aria-label="PM filters" style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', margin: '8px 0' }}>
      {show.includes('site') && <select className="select" aria-label="Site" value={f.siteId} onChange={(e) => set({ siteId: e.target.value })}><option value="all">All sites</option>{sites.map((s) => <option key={s} value={s}>{db.sites.find((x) => x.id === s)?.name}</option>)}</select>}
      {show.includes('type') && <select className="select" aria-label="Equipment category" value={f.typeId} onChange={(e) => set({ typeId: e.target.value })}><option value="all">All categories</option>{db.equipmentTypes.filter((t) => db.pmInstances.some((i) => db.assets.find((a) => a.id === i.assetId)?.typeId === t.id)).map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}</select>}
      {show.includes('policy') && <select className="select" aria-label="Policy" value={f.policyCode} onChange={(e) => set({ policyCode: e.target.value })}><option value="all">All policies</option>{codes.map((c) => <option key={c} value={c}>{c}</option>)}</select>}
      {show.includes('trigger') && <select className="select" aria-label="Trigger" value={f.trigger} onChange={(e) => set({ trigger: e.target.value })}><option value="all">All triggers</option>{['Calendar date', 'Date or meter', 'Meter reached', 'Meter (estimate)'].map((t) => <option key={t}>{t}</option>)}</select>}
      {show.includes('q') && <input className="input" style={{ maxWidth: 220 }} placeholder="Search occurrence, asset…" aria-label="Search" value={f.q} onChange={(e) => set({ q: e.target.value })} />}
      {dirty ? <button className="btn sm ghost" onClick={() => set(DEF)}>Clear filters</button> : null}
    </div>
  );
}
export const hasJob = (o: PmOcc) => !!o.job && o.job.status !== 'Cancelled';
export const userName = (db: DB, id?: string) => db.users.find((u) => u.id === id)?.name ?? db.technicians.find((t) => t.id === id)?.name ?? (id ?? '—');
