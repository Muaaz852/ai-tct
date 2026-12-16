import { AlertOctagon, AlertTriangle, ArrowDownCircle, CheckCircle2, Circle, CircleDot, Clock, FlaskConical, Info, Lock, ShieldCheck, Wrench } from 'lucide-react';
import type { ReactNode } from 'react';
import type { Availability, RecordRef, WOStatus } from '../../domain/types';
import type { Severity } from '../../services/exceptions';
import { useApp } from '../app-state';

const SEV_ICON: Record<Severity, ReactNode> = {
  Critical: <AlertOctagon size={13} strokeWidth={2} />,
  High: <AlertTriangle size={13} strokeWidth={2} />,
  Medium: <Info size={13} strokeWidth={2} />,
  Low: <Circle size={11} strokeWidth={2} />,
};
export function SeverityBadge({ s }: { s: Severity }) {
  return <span className={`badge sev-${s}`}>{SEV_ICON[s]}{s}</span>;
}

const AV_ICON: Record<Availability, ReactNode> = {
  Available: <CheckCircle2 size={13} strokeWidth={2} />,
  'In Use': <CircleDot size={13} strokeWidth={2} />,
  Maintenance: <Wrench size={13} strokeWidth={2} />,
  Breakdown: <ArrowDownCircle size={13} strokeWidth={2} />,
  'Awaiting Authorized Release': <ShieldCheck size={13} strokeWidth={2} />,
};
export const avClass = (a: Availability) => `st-${a.replace(/\s/g, '')}`;
export function AvailabilityBadge({ a }: { a: Availability }) {
  return <span className={`badge ${avClass(a)}`}>{AV_ICON[a]}{a === 'Awaiting Authorized Release' ? 'Awaiting release' : a}</span>;
}
export const AV_COLOR: Record<Availability, string> = {
  Available: 'var(--st-available)', 'In Use': 'var(--st-inuse)', Maintenance: 'var(--st-maint)', Breakdown: 'var(--st-unavail)', 'Awaiting Authorized Release': 'var(--st-release)',
};

export function WOBadge({ s }: { s: WOStatus }) {
  return <span className={`badge wo-badge ${s.replace(/\s/g, '')}`}>{s === 'On Hold' ? <Clock size={12} /> : null}{s}</span>;
}

/** Clickable reference to any shared record; opens its drill-down. */
export function RefChip({ r, label }: { r: RecordRef; label?: string }) {
  const { openDrawer } = useApp();
  return (
    <button className="chip ref" onClick={(e) => { e.stopPropagation(); openDrawer({ type: 'record', ref: r }); }} title={`Open ${r.kind} ${r.id}`}>
      {label ?? r.id}
    </button>
  );
}
export function CiteChip({ chunkId }: { chunkId: string }) {
  const { openDrawer } = useApp();
  const [doc, rest] = chunkId.split('@');
  const [rev, n] = (rest ?? '').split('#');
  return (
    <button className="chip cite" onClick={(e) => { e.stopPropagation(); openDrawer({ type: 'record', ref: { kind: 'knowledge', id: chunkId } }); }} title="Open cited source passage">
      {doc} rev {rev} §{n}
    </button>
  );
}

export function SimTag({ children = 'Simulated AI' }: { children?: ReactNode }) {
  return <span className="chip sim"><FlaskConical size={11} strokeWidth={2} />{children}</span>;
}
export function InternalTag({ children = 'Internal' }: { children?: ReactNode }) {
  return <span className="chip internal"><Lock size={11} strokeWidth={2} />{children}</span>;
}
export function PendingTag({ module }: { module: string }) {
  return <span className="chip pending" title={`Full workflow delivered in ${module}`}>{module} pending</span>;
}

export function StackBar({ parts, total }: { parts: { key: string; value: number; color: string; label: string }[]; total: number }) {
  return (
    <div className="stack" role="img" aria-label={parts.map((p) => `${p.label} ${p.value}`).join(', ')}>
      {parts.filter((p) => p.value > 0).map((p) => (
        <span key={p.key} style={{ width: `${(p.value / Math.max(1, total)) * 100}%`, background: p.color }} title={`${p.label}: ${p.value}`} />
      ))}
    </div>
  );
}

export function Meter({ value, max = 1 }: { value: number; max?: number }) {
  const pct = Math.min(100, (value / Math.max(max, 0.0001)) * 100);
  return <div className={`meter ${value > max ? 'over' : value > max * 0.85 ? 'high' : ''}`}><span style={{ width: `${isFinite(pct) ? pct : 100}%` }} /></div>;
}

export function Empty({ children }: { children: ReactNode }) {
  return <div className="empty"><CheckCircle2 size={18} />{children}</div>;
}

export function Fact({ l, children }: { l: string; children: ReactNode }) {
  return <div className="fact"><div className="f-l">{l}</div><div className="f-v">{children}</div></div>;
}
