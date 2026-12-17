import { BarChart3, CalendarRange, ClipboardList, Gauge, KeySquare, Sparkles } from 'lucide-react';
import type { ReactNode } from 'react';
import { DAY, HOUR, fmtDate, fmtDateTime } from '../../../domain/clock';
import { can } from '../../../domain/rbac';
import { blocksFor, type BlockType, type Gate, type RentalState } from '../../../domain/rental';
import type { DB, User } from '../../../domain/types';
import { useApp } from '../../app-state';
import { DemoBadge, TabsNav } from '../equipment/common';

const I = { size: 14, strokeWidth: 1.6 };
export const RN_TABS: { route: string; label: string; icon: ReactNode }[] = [
  { route: 'rental', label: 'Command center', icon: <Gauge {...I} /> },
  { route: 'rental/availability', label: 'Availability', icon: <CalendarRange {...I} /> },
  { route: 'rental/demand', label: 'Demand & allocation', icon: <ClipboardList {...I} /> },
  { route: 'rental/rentals', label: 'Rentals', icon: <KeySquare {...I} /> },
  { route: 'rental/analytics', label: 'Utilization & forecast', icon: <BarChart3 {...I} /> },
  { route: 'rental/assistant', label: 'Fleet assistant', icon: <Sparkles {...I} /> },
];
export function RnTabs({ current, counts }: { current: string; counts?: Partial<Record<string, number>> }) {
  return <TabsNav label="Rental and fleet sections" current={current} items={RN_TABS.map((t) => ({ ...t, count: counts?.[t.route] || undefined }))} primary={5} />;
}
export function RnStrip() {
  return <DemoBadge note="Rental demo: fictional customers, bookings, eligibility and checklists. No price, contract, deposit, penalty or invoice exists. Allocation uses a deterministic evaluator; the Fleet Agent is simulated and cannot book, extend or release. Handover and release are simulated, not authorization to use real equipment." />;
}
export function useRentalAccess(): User | null {
  const { user } = useApp();
  return can(user.role, 'rental.view') ? user : null;
}
export const NoAccess = () => <div className="page eq bd"><div className="callout warn">Rental and fleet availability is for internal roles. Customers see their own confirmed rentals in the customer portal.</div></div>;

export const RentalLink = ({ id }: { id: string }) => <a className="chip ref" href={`#rental/rental/${id}`}>{id}</a>;
export const DemandLink = ({ id }: { id: string }) => <a className="chip ref" href={`#rental/demand/${id}`}>{id}</a>;
const RCLS: Record<RentalState, string> = { 'Confirmed reservation': 'sev-Low', 'Handover due': 'sev-Medium', Active: 'st-In-Use', 'Return due': 'sev-Medium', 'Overdue return': 'sev-High', 'Affected by fault': 'sev-High', 'Replacement pending': 'sev-Medium', 'Returned, awaiting review': 'sev-Medium', Closed: 'sim', Cancelled: 'sim' };
export const RnBadge = ({ s }: { s: RentalState }) => <span className={`badge ${RCLS[s]}`}>{s}</span>;
export const DemandBadge = ({ s }: { s: string }) => <span className={`badge ${s === 'Allocated' || s === 'Fulfilled' ? 'st-Available' : s === 'Partially Allocated' || s === 'Submitted' ? 'sev-Medium' : s === 'Awaiting Allocation' ? 'sev-High' : s === 'Fulfillment In Progress' ? 'sev-Low' : 'sim'}`}>{s}</span>;
export const ResultBadge = ({ r }: { r: 'Eligible' | 'Blocked' | 'Conditional' }) => <span className={`badge ${r === 'Eligible' ? 'st-Available' : r === 'Conditional' ? 'sev-Medium' : 'sev-High'}`}>{r}</span>;
const GICON: Record<Gate['state'], string> = { Pass: '✓', Blocked: '✕', Conditional: '!' };
export function GateList({ gates, onlyIssues }: { gates: Gate[]; onlyIssues?: boolean }) {
  const list = onlyIssues ? gates.filter((g) => g.state !== 'Pass') : gates;
  return <ul className="rn-gates">{list.map((g) => <li key={g.label} className={`g-${g.state}`}><span aria-hidden>{GICON[g.state]}</span> <b>{g.label}</b> <span className="faint">({g.state})</span>: {g.detail}{g.owner && g.state !== 'Pass' ? <span className="faint"> · owner: {g.owner}</span> : null}{g.ref ? <> · {refLink(g.ref)}</> : null}</li>)}</ul>;
}
export const refLink = (r: { kind: string; id: string }) => {
  const href = r.kind === 'rental' ? `#rental/rental/${r.id}` : r.kind === 'workOrder' ? `#work-orders/${r.id}` : r.kind === 'hold' ? '#quality/release' : r.kind === 'pmInstance' ? `#preventive/occurrences/${r.id}` : r.kind === 'fault' ? `#breakdowns/${r.id}` : `#equipment/${r.id}`;
  return <a className="chip ref" href={href}>{r.id}</a>;
};
export const toLocal = (iso?: string | null) => (iso ? new Date(Date.parse(iso) + 3 * HOUR).toISOString().slice(0, 16) : '');
export const fromLocal = (v: string) => (v ? new Date(`${v}:00+03:00`).toISOString() : '');
export const newKey = (p = 'k') => `${p}-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
export const ivText = (s: string, e: string) => `${fmtDateTime(s)} – ${fmtDateTime(e)}`;

const BCOLOR: Record<BlockType, string> = { 'Confirmed rental': 'var(--accent)', 'Active assignment': 'var(--ok, #2f7d4f)', 'Overdue return': 'var(--critical)', 'Return review': '#a06a1f', Maintenance: '#7a5c99', Hold: '#b04a3a', 'Planned PM': '#5b7fa6', Unknown: 'var(--text-3)' };
/** Calendar lanes per asset (days view). Open-ended blocks run to the edge and are labelled "no confirmed end". */
export function Lanes({ db, assetIds, from, days }: { db: DB; assetIds: string[]; from: number; days: number }) {
  const to = from + days * DAY, span = to - from;
  const ticks = Array.from({ length: days }, (_, i) => from + i * DAY);
  return (
    <div className="rn-lanes" role="table" aria-label={`Availability calendar, ${days} days from ${fmtDate(new Date(from).toISOString())} (Riyadh)`}>
      <div role="row" className="rn-lane head"><span role="columnheader">Unit</span>
        <span role="columnheader" className="rn-track">{ticks.map((t) => <span key={t} style={{ left: `${((t - from) / span) * 100}%` }}>{new Date(t + 3 * HOUR).toISOString().slice(5, 10)}</span>)}</span></div>
      {assetIds.map((id) => {
        const a = db.assets.find((x) => x.id === id)!;
        const bl = blocksFor(db, id).filter((b) => (b.end ?? to) > from && b.start < to);
        return <div role="row" key={id} className="rn-lane"><span role="rowheader"><a href={`#equipment/${id}`}><b>{id}</b></a><div className="faint">{a.siteId} · {a.availability}</div></span>
          <span role="cell" className="rn-track">
            {bl.map((b, i) => {
              const s = Math.max(b.start, from), e = Math.min(b.end ?? to, to);
              const text = `${b.type}: ${b.label} (${fmtDateTime(new Date(b.start).toISOString())} – ${b.end === null ? 'no confirmed end' : fmtDateTime(new Date(b.end).toISOString())})`;
              return <a key={i} href={refLink(b.ref).props.href} title={text} aria-label={text} className={b.hard ? '' : 'soft'} style={{ left: `${((s - from) / span) * 100}%`, width: `${Math.max(1, ((e - s) / span) * 100)}%`, background: BCOLOR[b.type] }}>{b.type === 'Planned PM' ? 'PM' : b.ref.id}</a>;
            })}
            {!bl.length && <span className="faint rn-free">No known block</span>}
          </span></div>;
      })}
      <p className="faint" style={{ fontSize: 11.5 }}>Amber: confirmed rental · green: active assignment · red: overdue return (custody outstanding) · brown: returned, awaiting review · purple: maintenance · rust: hold · blue striped: PM due (conditional). Bars reaching the right edge have no confirmed end. A unit without a block is not a promise of readiness. Times in Riyadh.</p>
    </div>
  );
}
