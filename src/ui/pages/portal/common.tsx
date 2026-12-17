import { Bell, FileText, Home, Inbox, PlusCircle, Sparkles, Truck } from 'lucide-react';
import type { ReactNode } from 'react';
import type { PortalStatus } from '../../../domain/portal';
import { DemoBadge, TabsNav } from '../equipment/common';

const I = { size: 14, strokeWidth: 1.6 };
const TABS: { route: string; label: string; icon: ReactNode }[] = [
  { route: 'customer-portal', label: 'Home', icon: <Home {...I} /> },
  { route: 'customer-portal/requests', label: 'My requests', icon: <Inbox {...I} /> },
  { route: 'customer-portal/new', label: 'Request service', icon: <PlusCircle {...I} /> },
  { route: 'customer-portal/equipment', label: 'Equipment', icon: <Truck {...I} /> },
  { route: 'customer-portal/reports', label: 'Reports', icon: <FileText {...I} /> },
  { route: 'customer-portal/updates', label: 'Updates', icon: <Bell {...I} /> },
  { route: 'customer-portal/help', label: 'Assistant', icon: <Sparkles {...I} /> },
];
export function PtTabs({ current, unread }: { current: string; unread?: number }) {
  return <TabsNav label="Customer portal sections" current={current} items={TABS.map((t) => ({ ...t, count: t.route.endsWith('updates') ? unread || undefined : undefined }))} primary={5} />;
}
export function PtStrip() {
  return <DemoBadge note="Customer portal demo: fictional accounts and synthetic requests. Statuses come only from recorded service events. The assistant is simulated. No email, SMS or external message is sent; downloads are demo documents." />;
}
const CLS: Record<PortalStatus, string> = {
  Received: 'sim', 'Under Review': 'sim', 'Information Needed': 'sev-High', 'Service Planned': 'sev-Low', 'Work In Progress': 'sev-Medium',
  'Waiting for Update': 'sev-Medium', 'Quality Review': 'sev-Low', 'Service Completed': 'st-Available', 'Cancelled / Withdrawn': 'sim',
};
export const PtStatus = ({ s }: { s: PortalStatus }) => <span className={`badge ${CLS[s]}`}>{s}</span>;
