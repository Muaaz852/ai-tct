import { Bell, Bot, Briefcase, CheckSquare, ClipboardList, HelpCircle, LayoutDashboard, MoreHorizontal, QrCode, Sun, Truck, Wifi, WifiOff } from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import { fmtTime, nowMs } from '../../../domain/clock';
import { inboxFor } from '../../../domain/mobile';
import { siteScope } from '../../../domain/rbac';
import type { User, WorkOrder } from '../../../domain/types';
import { local, onLocalChange } from '../../../services/mobile';
import { useApp, useDb } from '../../app-state';
import { WOBadge } from '../../components/primitives';

export const M = 'technicians';
export const go = (path = '') => `#${M}${path ? `/${path}` : ''}`;
const I = { size: 20, strokeWidth: 1.6 };

/** Re-render when this user's local draft queue changes. */
export function useLocal(userId: string) {
  const [, bump] = useState(0);
  useEffect(() => onLocalChange(() => bump((x) => x + 1)), []);
  return local(userId);
}

type NavItem = { path: string; label: string; icon: ReactNode; badge?: number };
function navFor(user: User, unread: number, pending: number): NavItem[] {
  if (user.role === 'technician') return [
    { path: '', label: 'Today', icon: <Sun {...I} /> }, { path: 'jobs', label: 'Jobs', icon: <Briefcase {...I} /> }, { path: 'scan', label: 'Scan', icon: <QrCode {...I} /> },
    { path: 'assistant', label: 'AI', icon: <Bot {...I} /> }, { path: 'more', label: 'More', icon: <MoreHorizontal {...I} />, badge: unread + pending }];
  if (user.role === 'customer') return [
    { path: '', label: 'Requests', icon: <ClipboardList {...I} /> }, { path: 'equipment', label: 'Equipment', icon: <Truck {...I} /> },
    { path: 'updates', label: 'Updates', icon: <Bell {...I} />, badge: unread }, { path: 'help', label: 'Help', icon: <HelpCircle {...I} /> }];
  const sup = ['supervisor', 'maint_manager', 'ops_manager', 'planner'].includes(user.role);
  return [
    { path: '', label: sup ? 'Operations' : 'Overview', icon: <LayoutDashboard {...I} /> }, { path: 'jobs', label: 'Jobs', icon: <Briefcase {...I} /> },
    ...(sup ? [{ path: 'approvals', label: 'Approvals', icon: <CheckSquare {...I} /> }] : []),
    { path: 'assistant', label: 'AI', icon: <Bot {...I} /> }, { path: 'more', label: 'More', icon: <MoreHorizontal {...I} />, badge: unread }];
}

export function MobileFrame({ title, section, children }: { title: string; section: string; children: ReactNode }) {
  const db = useDb();
  const { user } = useApp();
  const l = useLocal(user.id);
  const unread = inboxFor(db, user).filter((n) => !n.read).length;
  const pending = l.ops.filter((o) => o.status === 'Queued' || o.status === 'Conflict' || o.status === 'Upload failed').length;
  const site = siteScope(user, db).map((s) => db.sites.find((x) => x.id === s)?.name).join(', ');
  return (
    <div className="page mob-wrap">
      <div className="mob" role="region" aria-label="Mobile workspace">
        <header className="mob-head">
          <div className="row">
            <b style={{ color: 'var(--text-1)' }}>{user.name}</b><span>· {user.title.split('(')[0].trim()}</span>
            <span className="sp" style={{ marginInlineStart: 'auto' }} />
            <span className={`net ${l.offline ? 'off' : 'on'}`} role="status">{l.offline ? <WifiOff size={12} /> : <Wifi size={12} />}{l.offline ? `Offline (simulated)${pending ? ` · ${pending} queued` : ''}` : 'Online'}</span>
          </div>
          <h1>{title}</h1>
          <div className="row"><span>{site || '—'}</span><span>·</span><span>Riyadh {fmtTime(new Date(nowMs()).toISOString())}</span><span className="badge sim" style={{ height: 18 }}>Demo · simulated AI</span></div>
        </header>
        <main className="mob-body">{children}</main>
        <nav className="mob-nav" aria-label="Mobile sections">
          {navFor(user, unread, pending).map((n) => (
            <a key={n.path} href={go(n.path)} aria-current={section === n.path ? 'page' : undefined}>
              {n.icon}<span>{n.label}</span>{!!n.badge && <span className="dot" aria-label={`${n.badge} pending`}>{n.badge}</span>}
            </a>
          ))}
        </nav>
      </div>
    </div>
  );
}

export function JobCard({ w, slot: given, extra }: { w: WorkOrder; slot?: { start: string; end: string }; extra?: ReactNode }) {
  const db = useDb();
  const slot = given ?? db.planSlots.find((s) => s.workOrderId === w.id && s.status === 'Published');
  return (
    <a className="mob-card" href={go(`jobs/${w.id}`)}>
      <span className="t"><span className="mono">{w.id}</span><WOBadge s={w.status} /><span className="faint" style={{ fontSize: 12 }}>{w.priority}</span></span>
      <span>{w.title}</span>
      <span className="s">{w.assetId} · {db.sites.find((s) => s.id === w.siteId)?.name}{slot ? ` · planned ${fmtTime(slot.start)}–${fmtTime(slot.end)}` : ' · no published slot'}{w.dueAt ? ` · due ${fmtTime(w.dueAt)}` : ''}</span>
      {extra}
    </a>
  );
}

export function Chips<T extends string>({ value, options, onChange, label }: { value: T; options: [T, string][]; onChange: (v: T) => void; label: string }) {
  return <div className="mob-chips" role="group" aria-label={label}>{options.map(([v, l]) => <button key={v} type="button" aria-pressed={value === v} onClick={() => onChange(v)}>{l}</button>)}</div>;
}

export const errMsg = (e: unknown) => (e as Error)?.message ?? String(e);
