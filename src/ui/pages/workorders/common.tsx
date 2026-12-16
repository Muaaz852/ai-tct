import { AlertTriangle, ClipboardCheck, ClipboardList, FilePlus2, History, KanbanSquare, LayoutList, Smartphone, Wrench } from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import { siteScope } from '../../../domain/rbac';
import type { DB, Priority, User, WorkOrder } from '../../../domain/types';
import { isOverdue, PRIORITY_LABEL, type WoFilters } from '../../../domain/workorders';
import { WO_TYPES } from '../../../services/workorders';
import { useApp, useDb } from '../../app-state';
import { WOBadge } from '../../components/primitives';
import { DemoBadge, TabsNav } from '../equipment/common';

const I = { size: 14, strokeWidth: 1.6 };
export const WO_TABS: { route: string; label: string; icon: ReactNode; roles?: User['role'][]; hide?: User['role'][] }[] = [
  { route: 'work-orders', label: 'Overview', icon: <Wrench {...I} /> },
  { route: 'work-orders/list', label: 'Jobs', icon: <LayoutList {...I} /> },
  { route: 'work-orders/board', label: 'Board', icon: <KanbanSquare {...I} /> },
  { route: 'work-orders/assigned', label: 'My jobs', icon: <Smartphone {...I} />, roles: ['technician', 'supervisor'] },
  { route: 'work-orders/new', label: 'New job', icon: <FilePlus2 {...I} />, hide: ['technician', 'storekeeper', 'quality', 'ops_manager'] },
  { route: 'work-orders/blockers', label: 'Blockers', icon: <AlertTriangle {...I} /> },
  { route: 'work-orders/reviews', label: 'Review queue', icon: <ClipboardCheck {...I} /> },
  { route: 'work-orders/history', label: 'History & reports', icon: <History {...I} /> },
  { route: 'work-orders/templates', label: 'Templates & automation', icon: <ClipboardList {...I} /> },
];
export const woTabsFor = (role: User['role']) => WO_TABS.filter((t) => (!t.roles || t.roles.includes(role)) && !t.hide?.includes(role));
export function WoTabs({ current, counts }: { current: string; counts?: Partial<Record<string, number>> }) {
  const { user } = useApp();
  return <TabsNav label="Work order sections" current={current} items={woTabsFor(user.role).map((t) => ({ ...t, count: counts?.[t.route] }))} primary={5} />;
}
export function WoStrip() { return <DemoBadge note="Jobs, templates, labor and evidence are synthetic demo fixtures. Review references are labeled fixtures (M08 owns release); stores actions are M09 fixtures. AI, RAG and MCP are simulated." />; }

export const WoLink = ({ id }: { id: string }) => <a className="chip ref" href={`#work-orders/${id}`}>{id}</a>;
export const PriBadge = ({ p }: { p: Priority }) => <span className={`badge ${p === 'P1' ? 'sev-Critical' : p === 'P2' ? 'sev-High' : p === 'P3' ? 'sev-Medium' : 'sev-Low'}`} title={PRIORITY_LABEL[p]}>{p}</span>;
export const StatusCell = ({ w }: { w: WorkOrder }) => <><WOBadge s={w.status} />{isOverdue(w) && <span className="badge sev-High" style={{ marginInlineStart: 4 }}>Overdue</span>}</>;
export const techName = (db: DB, id?: string) => db.technicians.find((t) => t.id === id)?.name ?? (id ? id : 'Unassigned');
export const who = (db: DB, id?: string) => db.users.find((u) => u.id === id)?.name ?? db.technicians.find((t) => t.id === id)?.name ?? (id === 'SYSTEM' ? 'Automation' : id ?? '—');
export const hoursText = (min: number) => `${(min / 60).toFixed(1)} h`;
export const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Session-persisted UI filters (AC: filters survive navigation; site scope enforced). */
export interface WoUiFilters { siteId: string; woType: string; priority: string; status: string; technicianId: string; source: string; overdue: boolean; q: string }
const DEF: WoUiFilters = { siteId: 'all', woType: 'all', priority: 'all', status: 'open', technicianId: 'all', source: 'all', overdue: false, q: '' };
const KEY = 'tct-gse-demo:wo-filters:v1';
export function useWoFilters(): [WoUiFilters, (p: Partial<WoUiFilters>) => void, WoFilters] {
  const { user } = useApp();
  const db = useDb();
  const [f, set] = useState<WoUiFilters>(() => { try { return { ...DEF, ...JSON.parse(sessionStorage.getItem(KEY) ?? '{}') }; } catch { return DEF; } });
  useEffect(() => { try { sessionStorage.setItem(KEY, JSON.stringify(f)); } catch { /* ignore */ } }, [f]);
  const allowed = siteScope(user, db);
  const siteId = f.siteId !== 'all' && !allowed.includes(f.siteId) ? 'all' : f.siteId;
  const all = (v: string) => (v === 'all' ? undefined : v);
  const filters: WoFilters = {
    siteIds: siteId === 'all' ? undefined : [siteId], woType: all(f.woType) as WoFilters['woType'], priority: all(f.priority) as Priority | undefined,
    status: all(f.status) as WoFilters['status'], technicianId: all(f.technicianId), source: all(f.source), overdue: f.overdue || undefined, q: f.q || undefined,
  };
  return [{ ...f, siteId }, (p) => set((c) => ({ ...c, ...p })), filters];
}
export const STATUS_OPTIONS = ['open', 'terminal', 'Draft', 'Triaged', 'Assigned', 'In Progress', 'On Hold', 'Awaiting Review', 'Correction Required', 'Closed', 'Cancelled'];
export function WoFilterBar({ f, set, hideStatus }: { f: WoUiFilters; set: (p: Partial<WoUiFilters>) => void; hideStatus?: boolean }) {
  const db = useDb();
  const { user } = useApp();
  const sites = siteScope(user, db);
  const dirty = JSON.stringify({ ...f }) !== JSON.stringify(DEF);
  return (
    <div className="filters" role="group" aria-label="Job filters" style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', margin: '8px 0' }}>
      <input className="input" style={{ maxWidth: 220 }} placeholder="Search job, asset, incident…" aria-label="Search jobs" value={f.q} onChange={(e) => set({ q: e.target.value })} />
      {sites.length > 1 && <select className="select" aria-label="Site" value={f.siteId} onChange={(e) => set({ siteId: e.target.value })}><option value="all">All sites</option>{sites.map((s) => <option key={s} value={s}>{db.sites.find((x) => x.id === s)?.name}</option>)}</select>}
      {!hideStatus && <select className="select" aria-label="Status" value={f.status} onChange={(e) => set({ status: e.target.value })}><option value="all">Any status</option>{STATUS_OPTIONS.map((s) => <option key={s} value={s}>{s === 'open' ? 'All open' : s === 'terminal' ? 'Closed or cancelled' : s}</option>)}</select>}
      <select className="select" aria-label="Job type" value={f.woType} onChange={(e) => set({ woType: e.target.value })}><option value="all">All types</option>{WO_TYPES.map((t) => <option key={t}>{t}</option>)}</select>
      <select className="select" aria-label="Priority" value={f.priority} onChange={(e) => set({ priority: e.target.value })}><option value="all">All priorities</option>{Object.entries(PRIORITY_LABEL).map(([k, v]) => <option key={k} value={k}>{k} · {v}</option>)}</select>
      {user.role !== 'technician' && <select className="select" aria-label="Technician" value={f.technicianId} onChange={(e) => set({ technicianId: e.target.value })}><option value="all">Any technician</option>{db.technicians.filter((t) => sites.includes(t.siteId)).map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}</select>}
      <select className="select" aria-label="Source" value={f.source} onChange={(e) => set({ source: e.target.value })}><option value="all">Any source</option>{['Manual request', 'Incident', 'PM occurrence', 'Service request', 'Inspection', 'Follow-up'].map((s) => <option key={s}>{s}</option>)}</select>
      <label style={{ display: 'flex', gap: 4, alignItems: 'center', fontSize: 13 }}><input type="checkbox" checked={f.overdue} onChange={(e) => set({ overdue: e.target.checked })} />Overdue only</label>
      {dirty ? <button className="btn sm ghost" onClick={() => set(DEF)}>Clear filters</button> : null}
    </div>
  );
}

export function Bars({ rows, label }: { rows: { key: string; label: string; value: number; href?: string; color?: string }[]; label: string }) {
  const m = Math.max(1, ...rows.map((r) => r.value));
  return (
    <div role="img" aria-label={`${label}: ${rows.map((r) => `${r.label} ${r.value}`).join(', ')}`} style={{ display: 'grid', gap: 6 }}>
      {rows.map((r) => (
        <div key={r.key} style={{ display: 'grid', gridTemplateColumns: '150px 1fr 28px', alignItems: 'center', gap: 8, fontSize: 12.5 }}>
          {r.href ? <a href={r.href}>{r.label}</a> : <span>{r.label}</span>}
          <div style={{ background: 'var(--bg-hover)', borderRadius: 4, height: 10 }}><div style={{ width: `${(r.value / m) * 100}%`, height: '100%', borderRadius: 4, background: r.color ?? 'var(--chart-1)' }} /></div>
          <span className="mono" style={{ textAlign: 'end' }}>{r.value}</span>
        </div>
      ))}
    </div>
  );
}

export function Denied({ id }: { id: string }) {
  return <div className="page eq"><div className="card" role="alert"><h2>Not available</h2><p className="muted">{id} does not exist, is outside your site or customer scope, or is not assigned to you. No details are shown.</p><a className="btn" href="#work-orders">Back to work orders</a></div></div>;
}
