import { KeySquare } from 'lucide-react';
import { useState } from 'react';
import { DAY, HOUR, fmtDateTime, ms, nowMs } from '../../../domain/clock';
import { authorityOf } from '../../../domain/quality';
import { can } from '../../../domain/rbac';
import { affected, rentalState, rentalVisible, type RentalState } from '../../../domain/rental';
import { useDb } from '../../app-state';
import { Empty } from '../../components/primitives';
import { PageTitle, custName, siteName, typeName } from '../equipment/common';
import { useAct } from '../customers/Accounts';
import { replacementPlan } from '../../../ai/mcp-rental';
import { DemandLink, Lanes, NoAccess, RentalLink, RnBadge, RnStrip, RnTabs, ivText, newKey, useRentalAccess } from './common';

const GROUPS: Record<string, RentalState[]> = {
  active: ['Active', 'Return due', 'Overdue return', 'Affected by fault', 'Replacement pending'],
  overdue: ['Overdue return'],
  upcoming: ['Confirmed reservation', 'Handover due'],
  review: ['Returned, awaiting review'],
  closed: ['Closed', 'Cancelled'],
};

/** S05: rental assignments by state. */
export function RnRentals({ filter }: { filter?: string }) {
  const db = useDb();
  const user = useRentalAccess();
  const [f, setF] = useState(filter && GROUPS[filter] ? filter : 'live');
  if (!user) return <NoAccess />;
  const all = db.rentals.filter((r) => rentalVisible(db, user, r) && (r.status !== 'Closed' || ms(r.end) > nowMs() - 7 * DAY)).map((r) => ({ r, s: rentalState(db, r) }));
  const rows = all.filter(({ s }) => (f === 'live' ? !GROUPS.closed.includes(s) : GROUPS[f].includes(s))).sort((a, b) => ms(a.r.start) - ms(b.r.start));
  const count = (k: string) => all.filter(({ s }) => (k === 'live' ? !GROUPS.closed.includes(s) : GROUPS[k].includes(s))).length;
  return (
    <div className="page eq bd">
      <PageTitle icon={<KeySquare size={20} strokeWidth={1.5} />} title="Rental assignments" sub="Confirmed reservations, units on hire, overdue returns and returns awaiting review. Planned and actual times are kept separately." />
      <RnTabs current="rental/rentals" />
      <RnStrip />
      <div className="seg rn-seg" role="tablist" aria-label="Rental filter">{[['live', 'All live'], ['upcoming', 'Upcoming'], ['active', 'On hire'], ['overdue', 'Overdue'], ['review', 'Return review'], ['closed', 'Closed (7 days)']].map(([k, l]) =>
        <button key={k} role="tab" aria-pressed={f === k} onClick={() => setF(k)}>{l} ({count(k)})</button>)}</div>
      {rows.length ? <div className="tbl-wrap"><table className="tbl"><thead><tr><th>Rental</th><th>Unit</th><th>Customer · site</th><th>Planned window</th><th>Actual</th><th>State</th><th>Demand</th></tr></thead>
        <tbody>{rows.map(({ r, s }) => <tr key={r.id}><td><RentalLink id={r.id} /></td><td><a className="chip ref" href={`#equipment/${r.assetId}`}>{r.assetId}</a></td>
          <td>{custName(db, r.customerId)}<div className="faint">{siteName(db, r.siteId)}</div></td>
          <td className="faint">{ivText(r.start, r.end)}{r.originalEnd && r.originalEnd !== r.end && <div>originally to {fmtDateTime(r.originalEnd)}</div>}</td>
          <td className="faint">{r.handedOverAt ? `Out ${fmtDateTime(r.handedOverAt)}` : '—'}{r.returnedAt && <div>Back {fmtDateTime(r.returnedAt)}</div>}</td>
          <td><RnBadge s={s} /></td><td>{r.demandId ? <DemandLink id={r.demandId} /> : '—'}</td></tr>)}</tbody></table></div> : <Empty>No rentals match this filter.</Empty>}
    </div>
  );
}

/** S06: rental detail with the governed lifecycle actions. */
export function RnRental({ id }: { id: string }) {
  const db = useDb();
  const user = useRentalAccess();
  const act = useAct();
  if (!user) return <NoAccess />;
  const r = db.rentals.find((x) => x.id === id);
  if (!r || !rentalVisible(db, user, r)) return <div className="page eq bd"><RnTabs current="rental/rentals" /><Empty>Rental {id} not found in your scope.</Empty></div>;
  const a = db.assets.find((x) => x.id === r.assetId)!;
  const s = rentalState(db, r);
  const hs = db.handovers.filter((h) => h.rentalId === r.id);
  const target = { kind: 'rental' as const, id: r.id };
  const field = can(user.role, 'rental.field'), alloc = can(user.role, 'rental.allocate'), review = can(user.role, 'rental.review');
  const plan = r.status === 'On hire' && affected(db, a.id) && !r.replacedBy ? replacementPlan(db, user, r.id) : null;
  const relAuth = authorityOf(db, user.id, 'Release', a);
  return (
    <div className="page eq bd">
      <PageTitle icon={<KeySquare size={20} strokeWidth={1.5} />} title={<>{r.id} · {r.assetId} <RnBadge s={s} /></>} sub={`${typeName(db, a.typeId)} for ${custName(db, r.customerId)} at ${siteName(db, r.siteId)} · ${ivText(r.start, r.end)}`} />
      <RnTabs current="rental/rentals" />
      <RnStrip />
      <section className="card rn-actions" aria-label="Actions">
        {r.status === 'Booked' && field && <button className="btn primary" onClick={() => act(`Hand over ${r.assetId}`, 'rnt_handover', target, {})}>Record handover…</button>}
        {r.status === 'Booked' && alloc && <button className="btn" onClick={() => act(`Cancel ${r.id}`, 'rnt_cancel', target, { reason: '' })}>Cancel reservation…</button>}
        {r.status === 'On hire' && field && <button className="btn primary" onClick={() => act(`Record return of ${r.assetId}`, 'rnt_return', target, {})}>Record return…</button>}
        {(r.status === 'On hire' || r.status === 'Booked') && alloc && <button className="btn" onClick={() => act(`Extend ${r.id}`, 'rnt_extend', target, { newEnd: new Date(ms(r.end) + 4 * HOUR).toISOString(), reason: '' })}>Extend…</button>}
        {plan && alloc && <button className="btn" onClick={() => act(`Replace ${r.assetId} on ${r.id}`, 'rnt_replace', target, { assetId: plan.options[0]?.assetId ?? '', key: newKey('rpl') })}>Reserve replacement…</button>}
        {r.status === 'Returned' && review && <button className="btn primary" onClick={() => act(`Review return of ${r.assetId}`, 'rnt_return_review', target, { decision: relAuth ? 'accept' : 'maintenance' })}>Review return…</button>}
        {r.status === 'Returned' && review && !relAuth && <span className="faint" style={{ fontSize: 12 }}>You can route to maintenance; returning to the pool needs M08 release authority for {a.typeId} at {a.siteId}.</span>}
        {!['Booked', 'On hire', 'Returned'].includes(r.status) && <span className="faint">No open actions; this rental is {r.status.toLowerCase()}.</span>}
      </section>
      {plan && <section className="card" aria-label="Replacement plan">
        <h2 className="card-title">Replacement plan <span className="badge sim">Simulated Fleet Agent</span></h2>
        <p style={{ fontSize: 13 }}><b>{plan.summary}</b>{plan.original.source && <> Source: {plan.original.source}.</>}</p>
        <ul style={{ fontSize: 12.5, paddingInlineStart: 18 }}>{plan.lines.map((l) => <li key={l}>{l}</li>)}</ul>
        <p className="faint" style={{ fontSize: 11 }}>{plan.limitations.join(' ')}</p>
      </section>}
      <div className="rn-grid">
        <section className="card" aria-label="Assignment">
          <h2 className="card-title">Assignment</h2>
          <dl className="kv">
            <dt>Planned</dt><dd>{ivText(r.start, r.end)}{r.originalEnd && r.originalEnd !== r.end && <div className="faint">Original end {fmtDateTime(r.originalEnd)}</div>}</dd>
            <dt>Actual</dt><dd>{r.handedOverAt ? `Handed over ${fmtDateTime(r.handedOverAt)}` : 'Not handed over'}{r.returnedAt && ` · returned ${fmtDateTime(r.returnedAt)}`}</dd>
            <dt>Unit state</dt><dd><a className="chip ref" href={`#equipment/${a.id}`}>{a.id}</a> {a.availability}</dd>
            <dt>Demand</dt><dd>{r.demandId ? <DemandLink id={r.demandId} /> : 'Direct booking (seed)'}</dd>
            {r.replaces && <><dt>Replaces</dt><dd><RentalLink id={r.replaces} /></dd></>}
            {r.replacedBy && <><dt>Replaced by</dt><dd><RentalLink id={r.replacedBy} /></dd></>}
            {r.confirmedBy && <><dt>Confirmed by</dt><dd>{db.users.find((u) => u.id === r.confirmedBy)?.name} · {fmtDateTime(r.confirmedAt)}</dd></>}
            {r.review && <><dt>Return review</dt><dd>{r.review.decision} by {db.users.find((u) => u.id === r.review!.by)?.name}: {r.review.note}{r.review.workOrderId && <> · <a className="chip ref" href={`#work-orders/${r.review.workOrderId}`}>{r.review.workOrderId}</a></>}</dd></>}
            {r.cancelReason && <><dt>Cancelled</dt><dd>{r.cancelReason}</dd></>}
          </dl>
          <h3 style={{ fontSize: 13 }}>History</h3>
          {r.history?.length ? <ul className="timeline">{r.history.map((h, i) => <li key={i}><span className="tl-at">{fmtDateTime(h.at)}</span>{h.note}</li>)}</ul> : <Empty>No history yet.</Empty>}
        </section>
        <section className="card" aria-label="Handover and return records">
          <h2 className="card-title">Handover and return</h2>
          {hs.length ? hs.map((h) => <div key={h.id} className="rn-ho"><b>{h.kind} {h.id}</b> <span className="faint">{fmtDateTime(h.at)} by {db.users.find((u) => u.id === h.by)?.name ?? h.by}</span>
            <div style={{ fontSize: 12.5 }}>Scanned {h.scannedCode}{h.meterHours !== undefined && ` · meter ${h.meterHours} h`} · {h.condition}</div>
            <div className="faint" style={{ fontSize: 12 }}>{h.checklist.map((c) => `${c.item}: ${c.result}`).join(' · ')}</div>
            <div className="faint" style={{ fontSize: 12 }}>Evidence: {h.evidence.join(', ')}{h.acknowledgedBy && ` · received by ${h.acknowledgedBy}`}{h.discrepancy && ` · discrepancy: ${h.discrepancy}`}</div></div>)
            : <Empty>No handover recorded yet.</Empty>}
          <p className="faint" style={{ fontSize: 11 }}>Synthetic evidence; acknowledgments are not legal signatures. Checklist HRC-01 is a generic demo checklist, not an OEM procedure.</p>
        </section>
      </div>
      <section className="card" aria-label="Unit calendar"><h2 className="card-title">{a.id} calendar</h2><Lanes db={db} assetIds={[a.id]} from={Math.min(ms(r.start), nowMs()) - DAY} days={7} /></section>
    </div>
  );
}
