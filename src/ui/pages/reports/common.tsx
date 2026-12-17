import { BarChart3, BookOpen, CalendarClock, History, LayoutDashboard, Sparkles } from 'lucide-react';
import type { ReactNode } from 'react';
import { can } from '../../../domain/rbac';
import { fmtMetric, metricOf } from '../../../domain/reporting';
import type { ReportRow, ReportRun, User } from '../../../domain/types';
import { useApp } from '../../app-state';
import { DemoBadge, TabsNav } from '../equipment/common';

const I = { size: 14, strokeWidth: 1.6 };
export const RP_TABS: { route: string; label: string; icon: ReactNode }[] = [
  { route: 'reports', label: 'Executive dashboard', icon: <LayoutDashboard {...I} /> },
  { route: 'reports/library', label: 'Library & builder', icon: <BarChart3 {...I} /> },
  { route: 'reports/ask', label: 'Ask AI', icon: <Sparkles {...I} /> },
  { route: 'reports/history', label: 'Runs & publications', icon: <History {...I} /> },
  { route: 'reports/schedules', label: 'Schedules', icon: <CalendarClock {...I} /> },
  { route: 'reports/metrics', label: 'Metric definitions', icon: <BookOpen {...I} /> },
];
export const RpTabs = ({ current, counts }: { current: string; counts?: Partial<Record<string, number>> }) =>
  <TabsNav label="Reporting sections" current={current} items={RP_TABS.map((t) => ({ ...t, count: counts?.[t.route] || undefined }))} primary={4} />;
export const RpStrip = () => <DemoBadge note="Reporting demo: every figure is calculated from synthetic shared records by the governed metric catalog. Not TCT performance, targets or SLAs. The Reporting Agent is simulated; delivery is in-app only." />;
export function useReportAccess(): User | null { const { user } = useApp(); return can(user.role, 'report.view') ? user : null; }
export const NoAccess = () => <div className="page eq bd"><div className="callout warn">Internal reporting is for operational roles. Customers see approved service reports in the customer portal.</div></div>;
export const RunLink = ({ id }: { id: string }) => <a className="chip ref" href={`#reports/run/${id}`}>{id}</a>;
export const StatusBadge = ({ s }: { s: string }) => <span className={`badge ${s === 'Complete' || s === 'Published' || s === 'Active' ? 'st-Available' : s === 'Approved' ? 'sev-Low' : s === 'Draft' || s === 'Paused' ? 'sev-Medium' : 'sev-High'}`}>{s}</span>;

/** Deep link for a source record id behind a metric value. */
export function refHref(id: string) {
  if (id.startsWith('WO-')) return `#work-orders/${id}`;
  if (/^F-\d/.test(id)) return `#breakdowns/${id}`;
  if (id.startsWith('RNT-')) return `#rental/rental/${id}`;
  if (id.startsWith('CMT-')) return `#customers/commitment/${id}`;
  if (id.startsWith('PMI-')) return `#preventive/occurrences/${id}`;
  if (id.startsWith('PR-')) return '#inventory/requests';
  if (id.startsWith('RR-')) return `#reports/run/${id}`;
  if (/^[A-Z]{2,4}-\d{3}$/.test(id)) return `#equipment/${id}`;
  return undefined;
}
export const Ref = ({ id }: { id: string }) => { const h = refHref(id); return h ? <a className="chip ref" href={h}>{id}</a> : <span className="chip">{id}</span>; };

export const valueText = (r: ReportRow) => `${fmtMetric(r.value, r.unit)}${r.num !== undefined && r.den !== undefined && r.value !== null ? ` (${r.num}/${r.den})` : ''}`;
export const totalOf = (run: ReportRun, id: string) => run.rows.find((r) => r.metricId === id && r.group === 'all');
export const labelOf = (id: string) => metricOf(id)?.label ?? id;

export function download(name: string, mime: string, content: string) {
  const url = URL.createObjectURL(new Blob([content], { type: mime }));
  const a = document.createElement('a'); a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
