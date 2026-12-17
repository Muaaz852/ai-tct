import { ArrowLeftRight, BookOpen, ClipboardList, Gauge, PackageSearch, ScanLine, ShoppingCart } from 'lucide-react';
import type { ReactNode } from 'react';
import type { Balance } from '../../../domain/inventory';
import type { User } from '../../../domain/types';
import { useApp } from '../../app-state';
import { DemoBadge, TabsNav } from '../equipment/common';

const I = { size: 14, strokeWidth: 1.6 };
export const INV_TABS: { route: string; label: string; icon: ReactNode; roles?: User['role'][] }[] = [
  { route: 'inventory', label: 'Overview', icon: <Gauge {...I} /> },
  { route: 'inventory/requests', label: 'Requests & picking', icon: <ClipboardList {...I} /> },
  { route: 'inventory/shortages', label: 'Shortages & purchasing', icon: <ShoppingCart {...I} /> },
  { route: 'inventory/catalog', label: 'Catalog & stock', icon: <PackageSearch {...I} /> },
  { route: 'inventory/transfers', label: 'Transfers & receipts', icon: <ArrowLeftRight {...I} /> },
  { route: 'inventory/counts', label: 'Counts & ledger', icon: <BookOpen {...I} /> },
  { route: 'inventory/scan', label: 'Stores scan', icon: <ScanLine {...I} />, roles: ['storekeeper', 'admin', 'maint_manager', 'supervisor'] },
];
export function InvTabs({ current, counts }: { current: string; counts?: Partial<Record<string, number>> }) {
  const { user } = useApp();
  return <TabsNav label="Inventory sections" current={current} items={INV_TABS.filter((t) => !t.roles || t.roles.includes(user.role)).map((t) => ({ ...t, count: counts?.[t.route] }))} primary={5} />;
}
export function InvStrip() {
  return <DemoBadge note="Parts, stock, receipts, suppliers and history are synthetic demo fixtures. Every quantity is recalculated from the demo movement ledger. The Inventory Agent and forecasts are simulated. Purchase requests are internal only: no order, payment, supplier message or ERP posting." />;
}
export const PartLink = ({ id }: { id: string }) => <a className="chip ref" href={`#inventory/part/${id}`}>{id}</a>;
export const qtyCells = (b: Balance) => <><td className="mono">{b.physical}</td><td className="mono">{b.eligible}</td><td className="mono">{b.reserved}</td><td className="mono"><b>{b.available}</b></td><td className={`mono ${b.restricted ? 'err-t' : ''}`}>{b.restricted}</td><td className="mono">{b.inTransitIn || '—'}</td></>;
export const QTY_HEAD = <><th title="All stock at the store, any condition">Physical</th><th title="Eligible condition, TCT owned">Eligible</th><th title="Committed to jobs or transfers">Reserved</th><th title="Eligible minus reserved">Available</th><th title="Quarantine, inspection pending or damaged">Restricted</th><th>In transit in</th></>;
export const ReqBadge = ({ s }: { s: string }) => <span className={`badge ${s === 'Issued' ? 'st-Available' : s === 'Reserved' ? 'sev-Low' : s === 'Released' ? 'sev-Medium' : 'sev-High'}`}>{s}</span>;
export const kpi = (label: string, v: string | number, sub: string, href?: string) => href
  ? <a className="kpi" href={href}><div className="k-label">{label}</div><div className="k-val">{v}</div><div className="k-sub">{sub}</div></a>
  : <div className="kpi"><div className="k-label">{label}</div><div className="k-val">{v}</div><div className="k-sub">{sub}</div></div>;
