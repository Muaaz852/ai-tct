import { TabsNav } from '../equipment/common';
import { Activity, AlertOctagon, AlertTriangle, Circle, ClipboardList, Info, LifeBuoy, ListChecks, PlusCircle, Radio, Repeat2, ShieldAlert } from 'lucide-react';
import type { ReactNode } from 'react';
import { incidentState, incPriority } from '../../../domain/incidents';
import type { DB, Fault, IncidentPriority, IncidentState } from '../../../domain/types';
import { useApp } from '../../app-state';

export const BD_TABS: { route: string; label: string; icon: ReactNode; internal?: boolean }[] = [
  { route: 'breakdowns', label: 'Incident queue', icon: <ClipboardList size={14} strokeWidth={1.6} />, internal: true },
  { route: 'breakdowns/new', label: 'Report a fault', icon: <PlusCircle size={14} strokeWidth={1.6} /> },
  { route: 'breakdowns/events', label: 'Fleet events', icon: <Radio size={14} strokeWidth={1.6} />, internal: true },
  { route: 'breakdowns/triage', label: 'Triage & escalations', icon: <ListChecks size={14} strokeWidth={1.6} />, internal: true },
  { route: 'breakdowns/recovery', label: 'Recovery', icon: <LifeBuoy size={14} strokeWidth={1.6} />, internal: true },
  { route: 'breakdowns/repeat-faults', label: 'Repeat faults', icon: <Repeat2 size={14} strokeWidth={1.6} />, internal: true },
  { route: 'breakdowns/activity', label: 'Activity', icon: <Activity size={14} strokeWidth={1.6} />, internal: true },
];
/** Roles that only report and follow their own reports (customer, technician, storekeeper). */
export const isReporterOnly = (role: string) => ['customer', 'technician', 'storekeeper'].includes(role);

export function BdTabs({ current, counts }: { current: string; counts?: Partial<Record<string, number>> }) {
  const { user } = useApp();
  const tabs = BD_TABS.filter((t) => !isReporterOnly(user.role) || !t.internal || t.route === 'breakdowns');
  return <TabsNav label="Breakdown sections" current={current} items={tabs.map((t) => ({ route: t.route, icon: t.icon, label: t.route === 'breakdowns' && isReporterOnly(user.role) ? 'My reports' : t.label, count: counts?.[t.route] }))} />;
}

const PR_ICON: Record<IncidentPriority, ReactNode> = {
  Critical: <AlertOctagon size={12} strokeWidth={2} />, High: <AlertTriangle size={12} strokeWidth={2} />, Medium: <Info size={12} strokeWidth={2} />, Low: <Circle size={10} strokeWidth={2} />,
};
export function PriorityBadge({ p, proposed }: { p: IncidentPriority; proposed?: boolean }) {
  return <span className={`badge pr-${p}${proposed ? ' proposed' : ''}`} title={proposed ? 'Provisional: not yet confirmed by a supervisor' : undefined}>{PR_ICON[p]}{p}{proposed ? ' (provisional)' : ''}</span>;
}
export function StateBadge({ s }: { s: IncidentState }) {
  return <span className={`badge ist ist-${s.replace(/[^A-Za-z]/g, '')}`}>{s}</span>;
}
export function IncidentBadges({ db, f }: { db: DB; f: Fault }) {
  return <><PriorityBadge p={incPriority(f)} proposed={!f.triagedAt && f.status !== 'Resolved'} /> <StateBadge s={incidentState(db, f)} /></>;
}
export function Restricted({ what = 'This incident' }: { what?: string }) {
  return (
    <div className="page eq"><div className="card" role="alert"><h2 style={{ margin: 0 }}><ShieldAlert size={18} /> Not available</h2>
      <p className="muted">{what} is not available to your account. No details are shown.</p><a className="btn" href="#breakdowns">Back</a></div></div>
  );
}
export const userName = (db: DB, id?: string) => db.users.find((u) => u.id === id)?.name ?? (id ? id : '—');
