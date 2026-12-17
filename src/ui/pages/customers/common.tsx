import { BarChart3, Building2, FileSignature, Gauge, MapPin, MessageSquare, Timer } from 'lucide-react';
import type { ReactNode } from 'react';
import type { CommitmentStatus, User } from '../../../domain/types';
import { can } from '../../../domain/rbac';
import { useApp } from '../../app-state';
import { DemoBadge, TabsNav } from '../equipment/common';

const I = { size: 14, strokeWidth: 1.6 };
export const CM_TABS: { route: string; label: string; icon: ReactNode }[] = [
  { route: 'customers', label: 'Workspace', icon: <Gauge {...I} /> },
  { route: 'customers/commitments', label: 'Commitments', icon: <Timer {...I} /> },
  { route: 'customers/accounts', label: 'Customers', icon: <Building2 {...I} /> },
  { route: 'customers/sites', label: 'Sites & coverage', icon: <MapPin {...I} /> },
  { route: 'customers/agreements', label: 'Agreements', icon: <FileSignature {...I} /> },
  { route: 'customers/updates', label: 'Customer updates', icon: <MessageSquare {...I} /> },
  { route: 'customers/reports', label: 'Reports', icon: <BarChart3 {...I} /> },
];
export function CmTabs({ current, counts }: { current: string; counts?: Partial<Record<string, number>> }) {
  return <TabsNav label="Customer and site sections" current={current} items={CM_TABS.map((t) => ({ ...t, count: counts?.[t.route] }))} primary={5} />;
}
export function CmStrip() {
  return <DemoBadge note="Customers, sites, contacts, agreements and calendars are fictional demo records, not TCT contracts. Commitment status is calculated deterministically from approved demo rules. The Customer Service Agent is simulated. No email, SMS or portal message is sent; no penalty or credit is calculated." />;
}
export const CustLink = ({ id, label }: { id: string; label?: string }) => <a className="chip ref" href={`#customers/customer/${id}`}>{label ?? id}</a>;
export const CmtLink = ({ id }: { id: string }) => <a className="chip ref" href={`#customers/commitment/${id}`}>{id}</a>;
const CLS: Record<CommitmentStatus, string> = { 'On Track': 'st-Available', 'At Risk': 'sev-Medium', Overdue: 'sev-High', Met: 'st-Available', Missed: 'sev-High', Cancelled: 'sim', 'Not configured': 'sim', 'Review required': 'sev-Medium' };
export const CmtBadge = ({ s }: { s: CommitmentStatus }) => <span className={`badge ${CLS[s]}`}>{s}</span>;
export const StatusBadge = ({ s }: { s?: string }) => <span className={`badge ${s === 'Active' || s === 'Verified' || s === 'Effective' ? 'st-Available' : s === 'Draft' || s === 'Unverified' || s === 'In Review' ? 'sev-Medium' : s === 'Suspended' || s === 'Revoked' ? 'sev-High' : 'sim'}`}>{s ?? 'Active'}</span>;
export function useCmAccess(): User | null {
  const { user } = useApp();
  return can(user.role, 'cust.view') && user.role !== 'customer' ? user : null;
}
export function NoAccess() {
  return <div className="page eq bd"><div className="callout warn">Customer and site management is available to operations, maintenance, supervisor and planner roles. Customers use the M11 portal.</div></div>;
}
