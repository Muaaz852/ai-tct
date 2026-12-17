import { ClipboardList, Plus, Sparkles } from 'lucide-react';
import { useState } from 'react';
import { draftDemand, explainCandidates } from '../../../ai/rental-agent';
import { DAY, HOUR, fmtDateTime, ms, nowMs } from '../../../domain/clock';
import { can, siteScope } from '../../../domain/rbac';
import { candidatesFor, demandProgress, demandVisible, rentalState } from '../../../domain/rental';
import type { EquipmentTypeId } from '../../../domain/types';
import { useApp, useDb } from '../../app-state';
import { Empty } from '../../components/primitives';
import { PageTitle, custName, siteName, typeName } from '../equipment/common';
import { useAct } from '../customers/Accounts';
import { DemandBadge, DemandLink, GateList, Lanes, NoAccess, RentalLink, ResultBadge, RnBadge, RnStrip, RnTabs, fromLocal, ivText, newKey, toLocal, useRentalAccess } from './common';

/** S03: demand list with requested, allocated, handed-over and remaining units. */
export function RnDemands({ filter }: { filter?: string }) {
  const db = useDb();
  const user = useRentalAccess();
  const [f, setF] = useState(filter ?? 'open');
  if (!user) return <NoAccess />;
  const rows = db.rentalDemands.filter((d) => demandVisible(db, user, d) && ms(d.end) > nowMs() - 2 * DAY).map((d) => ({ d, p: demandProgress(db, d) }))
    .filter(({ p }) => f === 'all' || (f === 'open' ? !['Fulfilled', 'Rejected', 'Cancelled'].includes(p.state) : p.state === f)).sort((a, b) => ms(a.d.start) - ms(b.d.start));
  return (
    <div className="page eq bd">
      <PageTitle icon={<ClipboardList size={20} strokeWidth={1.5} />} title="Rental demand & allocation" sub="Internal and customer-portal demand. Allocation is confirmed per unit by a coordinator; partial coverage stays visible."
        actions={can(user.role, 'rental.demand') ? <a className="btn primary" href="#rental/demand/new"><Plus size={14} /> New demand</a> : undefined} />
      <RnTabs current="rental/demand" />
      <RnStrip />
      <div className="seg rn-seg" role="tablist" aria-label="Demand filter">{[['open', 'Open'], ['Submitted', 'To review'], ['Awaiting Allocation', 'Awaiting allocation'], ['Partially Allocated', 'Partial'], ['all', 'All recent']].map(([k, l]) =>
        <button key={k} role="tab" aria-pressed={f === k} onClick={() => setF(k)}>{l}</button>)}</div>
      {rows.length ? <div className="tbl-wrap"><table className="tbl"><thead><tr><th>Demand</th><th>Customer · site</th><th>Need</th><th>Window</th><th>Status</th><th>Allocated / handed over / remaining</th><th>Source</th></tr></thead>
        <tbody>{rows.map(({ d, p }) => <tr key={d.id}><td><DemandLink id={d.id} /></td><td>{custName(db, d.customerId)}<div className="faint">{siteName(db, d.siteId)}</div></td>
          <td>{d.quantity} × {typeName(db, d.typeId)}{d.modelIds?.length ? <div className="faint">{d.modelIds.join(', ')}</div> : null}</td><td className="faint">{ivText(d.start, d.end)}</td>
          <td><DemandBadge s={p.state} /></td><td className="mono">{p.allocated} / {p.handedOver} / {p.remaining}</td><td>{d.source}{d.aiDrafted && <span className="badge sim" style={{ marginInlineStart: 4 }}>AI draft</span>}</td></tr>)}</tbody></table></div>
        : <Empty>No demand matches this filter.</Empty>}
    </div>
  );
}

/** S03b: new internal demand, with an optional AI draft from free text (fields stay editable). */
export function RnNewDemand() {
  const db = useDb();
  const { user, requestAction } = useApp();
  const sites = siteScope(user, db);
  const [text, setText] = useState('');
  const [draft, setDraft] = useState<ReturnType<typeof draftDemand> | null>(null);
  const [f, setF] = useState({ customerId: '', siteId: sites[0] ?? '', typeId: '', quantity: '1', start: toLocal(new Date(nowMs() + 3 * HOUR).toISOString()), end: toLocal(new Date(nowMs() + 7 * HOUR).toISOString()), purpose: '', original: '' });
  if (!can(user.role, 'rental.demand') || user.role === 'customer') return <NoAccess />;
  const set = (p: Partial<typeof f>) => setF({ ...f, ...p });
  const custs = db.customers.filter((c) => db.customerSites.some((cs) => cs.customerId === c.id && cs.siteId === f.siteId && cs.status === 'Active'));
  const runDraft = () => { const d = draftDemand(text); setDraft(d); set({ typeId: d.typeId ?? f.typeId, quantity: String(d.quantity), siteId: d.siteId && sites.includes(d.siteId) ? d.siteId : f.siteId, start: d.start ? toLocal(d.start) : f.start, end: d.end ? toLocal(d.end) : f.end, purpose: d.purpose, original: text }); };
  return (
    <div className="page eq bd">
      <PageTitle icon={<Plus size={20} strokeWidth={1.5} />} title="New rental demand" sub="Records a need only. Nothing is reserved until a coordinator confirms units on the allocation screen." />
      <RnTabs current="rental/demand" />
      <RnStrip />
      <section className="card" aria-label="AI draft">
        <h2 className="card-title"><Sparkles size={14} /> Draft from a message <span className="badge sim">Simulated Fleet Agent</span></h2>
        <label className="full">Paste the request<textarea className="input" rows={2} value={text} placeholder="e.g. Need two baggage tractors tomorrow 6am to 6pm at site A for a charter" onChange={(e) => setText(e.target.value)} /></label>
        <button className="btn" disabled={text.trim().length < 5} onClick={runDraft}>Draft fields</button>
        {draft && <p className="faint" style={{ fontSize: 12 }}>Filled what was clear. {draft.uncertain.length ? <b>Check: {draft.uncertain.join(', ')}.</b> : 'Review every field before submitting.'} {draft.notes.join(' ')}</p>}
      </section>
      <section className="card form-grid" aria-label="Demand fields">
        <label>Site<select className="select" value={f.siteId} onChange={(e) => set({ siteId: e.target.value, customerId: '' })}>{sites.map((s) => <option key={s} value={s}>{siteName(db, s)}</option>)}</select></label>
        <label>Customer (active at this site)<select className="select" value={f.customerId} onChange={(e) => set({ customerId: e.target.value })}><option value="">Choose…</option>{custs.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</select></label>
        <label>Equipment class<select className="select" value={f.typeId} onChange={(e) => set({ typeId: e.target.value })}><option value="">Choose…</option>{db.equipmentTypes.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}</select></label>
        <label>Quantity<input className="input" type="number" min={1} max={10} value={f.quantity} onChange={(e) => set({ quantity: e.target.value })} /></label>
        <label>Start (Riyadh)<input className="input" type="datetime-local" value={f.start} onChange={(e) => set({ start: e.target.value })} /></label>
        <label>End (Riyadh)<input className="input" type="datetime-local" value={f.end} onChange={(e) => set({ end: e.target.value })} /></label>
        <label className="full">Purpose<input className="input" value={f.purpose} onChange={(e) => set({ purpose: e.target.value })} placeholder="e.g. Charter turnaround, stand 14" /></label>
        <div className="full"><button className="btn primary" onClick={() => requestAction({ title: 'Submit rental demand', input: { actionType: 'rnt_demand_submit', target: { kind: 'new', id: 'rental-demand' } as never,
          params: { customerId: f.customerId, siteId: f.siteId, typeId: f.typeId, quantity: Number(f.quantity), start: fromLocal(f.start), end: fromLocal(f.end), purpose: f.purpose, original: f.original || undefined, aiDrafted: !!draft, submitKey: newKey('dem') } } })}>Review and submit…</button></div>
      </section>
    </div>
  );
}

/** S04: demand detail and allocation workspace. The evaluator ranks; a coordinator selects and confirms. */
export function RnDemand({ id }: { id: string }) {
  const db = useDb();
  const user = useRentalAccess();
  const act = useAct();
  const [pick, setPick] = useState<string[]>([]);
  if (!user) return <NoAccess />;
  const d = db.rentalDemands.find((x) => x.id === id);
  if (!d || !demandVisible(db, user, d)) return <div className="page eq bd"><RnTabs current="rental/demand" /><Empty>Demand {id} not found in your scope.</Empty></div>;
  const p = demandProgress(db, d);
  const c = candidatesFor(db, { customerId: d.customerId, siteId: d.siteId, typeId: d.typeId as EquipmentTypeId, modelIds: d.modelIds, start: d.start, end: d.end }, siteScope(user, db));
  const ex = explainCandidates(c, Math.max(1, p.remaining));
  const canAlloc = can(user.role, 'rental.allocate');
  const toggle = (a: string) => setPick(pick.includes(a) ? pick.filter((x) => x !== a) : [...pick, a]);
  return (
    <div className="page eq bd">
      <PageTitle icon={<ClipboardList size={20} strokeWidth={1.5} />} title={<>{d.id} · {d.quantity} × {typeName(db, d.typeId)} <DemandBadge s={p.state} /></>} sub={`${custName(db, d.customerId)} at ${siteName(db, d.siteId)} · ${ivText(d.start, d.end)} · ${d.source}`}
        actions={d.status === 'Submitted' && canAlloc ? <button className="btn primary" onClick={() => act('Review rental demand', 'rnt_demand_review', { kind: 'rentalDemand', id: d.id }, { decision: 'approve' })}>Review…</button> : undefined} />
      <RnTabs current="rental/demand" />
      <RnStrip />
      <div className="rn-grid">
        <section className="card" aria-label="Requirement">
          <h2 className="card-title">Requirement</h2>
          <dl className="kv">
            <dt>Purpose</dt><dd>{d.purpose}</dd>
            <dt>Requested</dt><dd>{d.requested.quantity} × {d.requested.typeId}, {ivText(d.requested.start, d.requested.end)}</dd>
            <dt>Approved</dt><dd>{d.status === 'Submitted' ? 'Not reviewed yet' : `${d.quantity} × ${d.typeId}${d.modelIds?.length ? ` (${d.modelIds.join(', ')})` : ''}`}</dd>
            <dt>Coverage</dt><dd className="mono">{p.allocated} allocated · {p.handedOver} handed over · {p.remaining} remaining</dd>
            {d.original && <><dt>Original text</dt><dd>“{d.original}”{d.aiDrafted && <span className="badge sim" style={{ marginInlineStart: 4 }}>AI-drafted fields</span>}</dd></>}
          </dl>
          {p.rentals.length > 0 && <><h3 style={{ fontSize: 13 }}>Assignments</h3><ul className="blist">{p.rentals.map((r) => <li key={r.id}><span><RentalLink id={r.id} /> {r.assetId} <RnBadge s={rentalState(db, r)} /></span></li>)}</ul></>}
          <h3 style={{ fontSize: 13 }}>History</h3><ul className="timeline">{d.history.map((h, i) => <li key={i}><span className="tl-at">{fmtDateTime(h.at)}</span>{h.note}</li>)}</ul>
        </section>
        {p.remaining > 0 && <section className="card" aria-label="Fleet Agent explanation">
          <h2 className="card-title">Ranking explanation <span className="badge sim">Simulated</span></h2>
          <p style={{ fontSize: 13 }}><b>{ex.summary}</b></p>
          <ul style={{ fontSize: 12.5, paddingInlineStart: 18 }}>{ex.lines.map((l) => <li key={l}>{l}</li>)}</ul>
          <p className="faint" style={{ fontSize: 11 }}>Eligibility comes from the deterministic evaluator (policy KB-RNT-001 rev 2); the score only orders eligible units: site match +40, PM headroom (days, max 30), minus days assigned in the last 30.</p>
        </section>}
      </div>
      {d.status === 'Reviewed' && p.remaining === 0 && <div className="callout">Fully allocated: every requested unit has a confirmed assignment above.</div>}
      {d.status === 'Reviewed' && p.remaining > 0 && <section className="card" aria-label="Candidates">
        <h2 className="card-title">Candidates for {ivText(d.start, d.end)}</h2>
        {c.eligible.length ? <div className="tbl-wrap"><table className="tbl"><thead><tr><th></th><th>Unit</th><th>Result</th><th>Score</th><th>Why</th></tr></thead>
          <tbody>{c.eligible.map((x) => <tr key={x.assetId}><td><input type="checkbox" aria-label={`Select ${x.assetId}`} disabled={!canAlloc || p.remaining === 0} checked={pick.includes(x.assetId)} onChange={() => toggle(x.assetId)} /></td>
            <td><a className="chip ref" href={`#equipment/${x.assetId}`}>{x.assetId}</a></td><td><ResultBadge r="Eligible" /></td><td className="mono">{x.score}</td><td className="faint">{x.scoreParts?.map((s) => `${s.label} ${s.points >= 0 ? '+' : ''}${s.points}`).join(' · ')}</td></tr>)}</tbody></table></div>
          : <div className="callout warn">No eligible unit for this window. {p.remaining} unit(s) remain unmet; do not force a booking. Options: change the window, ask for another class, or escalate the shortage.</div>}
        {canAlloc && p.remaining > 0 && <div style={{ display: 'flex', gap: 8, marginTop: 8, alignItems: 'center' }}>
          <button className="btn primary" disabled={!pick.length} onClick={() => act(`Reserve ${pick.join(', ')} for ${d.id}`, 'rnt_reserve', { kind: 'rentalDemand', id: d.id }, { assetIds: pick, key: newKey('rsv') })}>Preview reservation ({pick.length} of {p.remaining})…</button>
          <span className="faint" style={{ fontSize: 12 }}>The evaluator runs again at confirmation; a unit taken meanwhile is rejected.</span></div>}
        {c.conditional.length > 0 && <><h3 style={{ fontSize: 13 }}>Conditional (needs action before it can be booked)</h3>
          {c.conditional.map((x) => <details key={x.assetId}><summary><b>{x.assetId}</b> <ResultBadge r="Conditional" /></summary><GateList gates={x.gates} onlyIssues /></details>)}</>}
        {c.blocked.length > 0 && <><h3 style={{ fontSize: 13 }}>Blocked</h3>
          {c.blocked.map((x) => <details key={x.assetId}><summary><b>{x.assetId}</b> <ResultBadge r="Blocked" /> <span className="faint">{x.gates.filter((g) => g.state === 'Blocked').map((g) => g.label).join(', ')}</span></summary><GateList gates={x.gates} /></details>)}</>}
        {c.noRights.length > 0 && <p className="faint" style={{ fontSize: 12 }}>Not offered (no approved rental rights for this customer/site): {c.noRights.map((x) => x.assetId).join(', ')}.</p>}
        <h3 style={{ fontSize: 13 }}>Calendar for these units</h3>
        <Lanes db={db} assetIds={[...c.eligible, ...c.conditional, ...c.blocked].map((x) => x.assetId)} from={ms(d.start) - DAY} days={3} />
      </section>}
    </div>
  );
}
