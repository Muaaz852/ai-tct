import { ClipboardCheck, Gauge, History, ListChecks, Settings2, ShieldCheck } from 'lucide-react';
import type { ReactNode } from 'react';
import type { GateState } from '../../../domain/quality';
import type { User } from '../../../domain/types';
import { useApp } from '../../app-state';
import { DemoBadge, TabsNav } from '../equipment/common';

const I = { size: 14, strokeWidth: 1.6 };
export const Q_TABS: { route: string; label: string; icon: ReactNode; roles?: User['role'][] }[] = [
  { route: 'quality', label: 'Workspace', icon: <Gauge {...I} /> },
  { route: 'quality/queue', label: 'Review queue', icon: <ListChecks {...I} /> },
  { route: 'quality/inspections', label: 'Inspections', icon: <ClipboardCheck {...I} /> },
  { route: 'quality/release', label: 'Release gate', icon: <ShieldCheck {...I} /> },
  { route: 'quality/history', label: 'Release history', icon: <History {...I} /> },
  { route: 'quality/admin', label: 'Templates & authority', icon: <Settings2 {...I} />, roles: ['quality', 'maint_manager', 'admin', 'supervisor'] },
];
export function QTabs({ current, counts }: { current: string; counts?: Partial<Record<string, number>> }) {
  const { user } = useApp();
  return <TabsNav label="Quality sections" current={current} items={Q_TABS.filter((t) => !t.roles || t.roles.includes(user.role)).map((t) => ({ ...t, count: counts?.[t.route] }))} primary={6} />;
}
export function QStrip() {
  return <DemoBadge note="Templates, authority records, checklists and evidence are fictional demo fixtures with no real inspection limits. The Quality Agent is a simulated adapter (no live model or vision). Any release here is SIMULATED and is not authorization to use real equipment." />;
}
export const AssetLink = ({ id }: { id: string }) => <a className="chip ref" href={`#equipment/${id}`}>{id}</a>;
export const ReviewLink = ({ id }: { id: string }) => <a className="chip ref" href={`#quality/review/${id}`}>{id}</a>;
export const GateBadge = ({ s }: { s: GateState }) => <span className={`badge ${s === 'Satisfied' ? 'st-Available' : s === 'Blocked' ? 'sev-High' : s === 'Unknown' ? 'sev-Medium' : 'sev-Low'}`}>{s}</span>;
export const OutcomeBadge = ({ o }: { o: string }) => <span className={`badge ${/Accepted|Verified|Observed as required|Resolved/.test(o) ? 'st-Available' : /Pending|Not applicable|Dismissed/.test(o) ? 'sev-Medium' : 'sev-High'}`}>{o}</span>;
export const ageText = (h: number) => (h < 1 ? `${Math.round(h * 60)} min` : h < 48 ? `${h.toFixed(1)} h` : `${Math.round(h / 24)} d`);
