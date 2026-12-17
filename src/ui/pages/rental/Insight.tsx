import { BarChart3, Bot } from 'lucide-react';
import { useState } from 'react';
import { invoke } from '../../../ai/mcp';
import { askFleet, type FleetAnswer } from '../../../ai/rental-agent';
import { fmtDate } from '../../../domain/clock';
import { siteScope } from '../../../domain/rbac';
import { fleetForecast, rentalPool, utilization } from '../../../domain/rental';
import type { EquipmentTypeId } from '../../../domain/types';
import { useApp, useDb } from '../../app-state';
import { PageTitle, typeName } from '../equipment/common';
import { kpi } from '../inventory/common';
import { NoAccess, RnStrip, RnTabs, useRentalAccess } from './common';

const Bars = ({ rows, label }: { rows: { k: string; v: number }[]; label: string }) => {
  const max = Math.max(1, ...rows.map((r) => r.v));
  return <div className="rn-bars" role="img" aria-label={`${label}: ${rows.map((r) => `${r.k} ${r.v}`).join(', ')}`}>
    {rows.map((r) => <div key={r.k} className="rn-bar"><span className="rn-bar-v">{r.v}</span><span className="rn-bar-f" style={{ height: `${(r.v / max) * 100}%` }} /><span className="faint">{r.k}</span></div>)}</div>;
};

/** S07: utilization and demand forecast. Fleet-time utilization only; operating hours stay unknown. */
export function RnAnalytics() {
  const db = useDb();
  const user = useRentalAccess();
  const [typeId, setType] = useState<EquipmentTypeId>('GPU');
  if (!user) return <NoAccess />;
  const u = utilization(db, user);
  const f = fleetForecast(db, user, typeId);
  const types = [...new Set(rentalPool(db, siteScope(user, db)).map((a) => a.typeId))] as EquipmentTypeId[];
  return (
    <div className="page eq bd">
      <PageTitle icon={<BarChart3 size={20} strokeWidth={1.5} />} title="Utilization & demand forecast" sub="Calculated from synthetic assignment and demand history. No revenue, price or saving figures." />
      <RnTabs current="rental/analytics" />
      <RnStrip />
      <section className="kpis eq-kpis" aria-label="Utilization">
        {kpi(`Fleet-time utilization (${u.days} d)`, u.pct === null ? '—' : `${u.pct.toFixed(1)}%`, `${u.assignedDays.toFixed(1)} assigned of ${u.denominatorDays.toFixed(0)} pool unit-days`)}
        {kpi('Pool units', u.poolSize, 'Approved rental pool in your scope')}
        {kpi('Average assignment', u.avgAssignmentHours === null ? '—' : `${u.avgAssignmentHours.toFixed(1)} h`, `${u.sample} closed assignments`)}
        {kpi('Operational utilization', 'Unknown', u.operational.replace(/^Unknown: /, ''))}
      </section>
      <section className="card" aria-label="Forecast">
        <h2 className="card-title">Demand forecast
          <label style={{ marginInlineStart: 'auto', fontSize: 12 }}>Class <select className="select" value={typeId} onChange={(e) => setType(e.target.value as EquipmentTypeId)}>{types.map((t) => <option key={t} value={t}>{typeName(db, t)}</option>)}</select></label></h2>
        {f.available ? <p style={{ fontSize: 14 }}>About <b>{f.estimateUnitDays}</b> unit-days of new {typeId} demand next week (range {f.range[0]}–{f.range[1]}; backtest error {f.backtestMAE}). <span className="badge sim">Statistical estimate</span></p>
          : <div className="callout warn">{f.reason}</div>}
        <div className="rn-grid">
          <div><h3 style={{ fontSize: 13 }}>Requested unit-days per week (last 8)</h3><Bars label="Weekly demand" rows={f.history.map((h) => ({ k: fmtDate(h.weekStart).slice(0, 6), v: h.unitDays }))} /></div>
          <div><h3 style={{ fontSize: 13 }}>Units free all day (next 7 days, of {f.poolUnits})</h3><Bars label="Daily free capacity" rows={f.capacity.map((c) => ({ k: fmtDate(c.day).slice(0, 6), v: c.freeUnits }))} /></div>
        </div>
        <p style={{ fontSize: 12.5 }}><b>Known reviewed demand (14 days):</b> {f.known.length ? f.known.map((k) => `${k.id} ${k.quantity} unit(s), ${k.remaining} unallocated`).join(' · ') : 'None'}</p>
        <p className="faint" style={{ fontSize: 11.5 }}>Method: {f.method}. {f.assumptions.join('. ')}.{f.available ? ` ${f.uncertainty}` : ''}</p>
      </section>
    </div>
  );
}

const EXAMPLES = ['Find an available GPU for RD-001', 'Can I extend RNT-0012 until tomorrow?', 'RNT-0014 broke down, what replacement can we offer?', 'Which returns are overdue?', 'Forecast GPU demand', 'What is the turnaround buffer between rentals?'];
/** S08: Fleet assistant. Every fact comes from an M12 MCP tool call; it never books or releases. */
export function RnAssistant() {
  const { user } = useApp();
  const ok = useRentalAccess();
  const [q, setQ] = useState(EXAMPLES[0]);
  const [ans, setAns] = useState<FleetAnswer | null>(null);
  if (!ok) return <NoAccess />;
  const ask = (text: string) => { setQ(text); setAns(askFleet(text, (t, a) => invoke(user, t, a ?? {}, 'fleet'))); };
  return (
    <div className="page eq bd">
      <PageTitle icon={<Bot size={20} strokeWidth={1.5} />} title="Fleet assistant" sub="Simulated Fleet Agent over typed MCP tools. It explains, drafts and previews; people confirm." />
      <RnTabs current="rental/assistant" />
      <RnStrip />
      <section className="card" aria-label="Ask">
        <form onSubmit={(e) => { e.preventDefault(); if (q.trim()) ask(q.trim()); }} style={{ display: 'flex', gap: 8 }}>
          <input className="input" aria-label="Question" value={q} onChange={(e) => setQ(e.target.value)} style={{ flex: 1 }} /><button className="btn primary">Ask</button></form>
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 8 }}>{EXAMPLES.map((x) => <button key={x} className="btn sm" onClick={() => ask(x)}>{x}</button>)}</div>
      </section>
      {ans && <section className="card" aria-live="polite" aria-label="Answer">
        <h2 className="card-title">Answer <span className={`badge ${ans.status === 'answered' ? 'st-Available' : ans.status === 'limited' ? 'sev-Medium' : 'sev-High'}`}>{ans.status}</span></h2>
        <p style={{ fontSize: 14 }}><b>{ans.summary}</b></p>
        {ans.facts.length > 0 && <ul style={{ fontSize: 13, paddingInlineStart: 18 }}>{ans.facts.map((x, i) => <li key={i}>{x}</li>)}</ul>}
        {ans.citations.length > 0 && <p className="faint" style={{ fontSize: 12 }}>Sources: {ans.citations.join(' · ')}</p>}
        {ans.suggest && <a className="btn" href={ans.suggest.href}>{ans.suggest.label}</a>}
        <p className="faint" style={{ fontSize: 11 }}>Tools called: {ans.toolCalls.join(', ') || 'none'}. {ans.limitations.join(' ')}</p>
      </section>}
    </div>
  );
}
