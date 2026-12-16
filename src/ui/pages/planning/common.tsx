import { AlertTriangle, Bot, CalendarDays, Gauge, History, LayoutGrid, Smartphone, Users, Warehouse } from 'lucide-react';
import type { ReactNode } from 'react';
import { HOUR } from '../../../domain/clock';
import type { User } from '../../../domain/types';
import { useApp } from '../../app-state';
import { DemoBadge, TabsNav } from '../equipment/common';

const I = { size: 14, strokeWidth: 1.6 };
export const PL_TABS: { route: string; label: string; icon: ReactNode; roles?: User['role'][] }[] = [
  { route: 'planning', label: 'Overview', icon: <Gauge {...I} /> },
  { route: 'planning/dispatch', label: 'Dispatch board', icon: <LayoutGrid {...I} />, roles: ['planner', 'supervisor', 'maint_manager', 'ops_manager', 'admin'] },
  { route: 'planning/calendar', label: 'Calendar', icon: <CalendarDays {...I} /> },
  { route: 'planning/roster', label: 'Roster & skills', icon: <Users {...I} />, roles: ['planner', 'supervisor', 'maint_manager', 'ops_manager', 'admin'] },
  { route: 'planning/resources', label: 'Workshop bays', icon: <Warehouse {...I} />, roles: ['planner', 'supervisor', 'maint_manager', 'ops_manager', 'admin'] },
  { route: 'planning/assistant', label: 'AI planner', icon: <Bot {...I} />, roles: ['planner', 'supervisor', 'maint_manager', 'ops_manager', 'admin'] },
  { route: 'planning/conflicts', label: 'Conflicts & approvals', icon: <AlertTriangle {...I} />, roles: ['planner', 'supervisor', 'maint_manager', 'ops_manager', 'admin'] },
  { route: 'planning/my-shift', label: 'My shift', icon: <Smartphone {...I} />, roles: ['technician'] },
  { route: 'planning/history', label: 'Plans & history', icon: <History {...I} />, roles: ['planner', 'supervisor', 'maint_manager', 'ops_manager', 'admin'] },
];
export const plTabsFor = (role: User['role']) => PL_TABS.filter((t) => !t.roles || t.roles.includes(role));
export function PlTabs({ current, counts }: { current: string; counts?: Partial<Record<string, number>> }) {
  const { user } = useApp();
  return <TabsNav label="Planning sections" current={current} items={plTabsFor(user.role).map((t) => ({ ...t, count: counts?.[t.route] }))} primary={6} />;
}
export function PlStrip() { return <DemoBadge note="Rosters, qualifications, bays and slots are synthetic demo fixtures. Hard constraints are deterministic; ranking is a labeled heuristic. AI, RAG and MCP are simulated; external SMS is preview-only." />; }

/** datetime-local values are read as Riyadh time (the demo clock's zone). */
export const toLocal = (t: number) => new Date(t + 3 * HOUR).toISOString().slice(0, 16);
export const fromLocal = (v: string) => new Date(`${v}:00+03:00`).toISOString();
export const pct = (v: number | null) => (v == null ? 'N/A' : `${Math.round(v)}%`);
