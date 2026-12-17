import { ArrowLeftRight, BookOpen } from 'lucide-react';
import { useState } from 'react';
import { fmtDateTime } from '../../../domain/clock';
import { ledgerCheck, partOf, storeOf } from '../../../domain/inventory';
import { can, siteScope } from '../../../domain/rbac';
import { recordCount, startCount } from '../../../services/inventory';
import { useApp, useDb } from '../../app-state';
import { Empty } from '../../components/primitives';
import { PageTitle, siteName } from '../equipment/common';
import { errText, who, WoLink } from '../workorders/common';
import { InvStrip, InvTabs, PartLink } from './common';

/** S08–S09: transfers (request → approve → dispatch → receive) and synthetic receipts. */
export function InvTransfers() {
  const db = useDb();
  const { user, requestAction } = useApp();
  const sites = siteScope(user, db);
  const rows = db.invTransfers.filter((t) => sites.includes(storeOf(db, t.fromStoreId)?.siteId ?? '') || sites.includes(storeOf(db, t.toStoreId)?.siteId ?? '')).slice().reverse();
  const go = (actionType: 'inv_transfer_approve' | 'inv_transfer_dispatch' | 'inv_transfer_receive', t: typeof rows[number], label: string, params: Record<string, unknown> = {}) =>
    requestAction({ title: `${t.id} · ${label}`, input: { actionType, target: { kind: 'invTransfer', id: t.id }, params } });
  const receipts = db.invReceipts.filter((r) => sites.includes(storeOf(db, r.storeId)?.siteId ?? '')).slice().reverse();
  return (
    <div className="page eq bd">
      <PageTitle icon={<ArrowLeftRight size={20} strokeWidth={1.5} />} title={`${rows.filter((t) => !['Received', 'Cancelled'].includes(t.status)).length} open transfers`} sub="Approval reserves source stock; dispatch moves it into transit; receipt adds it at the destination. Receipt never reserves, issues or resumes a job." />
      <InvTabs current="inventory/transfers" />
      <InvStrip />
      <section className="card" aria-label="Transfers">
        {rows.length ? <div className="tbl-wrap"><table className="tbl"><thead><tr><th>Transfer</th><th>Part</th><th>Route</th><th>Qty · received</th><th>Request</th><th>Requested</th><th>Status</th><th></th></tr></thead><tbody>
          {rows.map((t) => { const from = storeOf(db, t.fromStoreId); const to = storeOf(db, t.toStoreId); const open = t.qty - t.receivedQty;
            return <tr key={t.id}><td className="mono">{t.id}</td><td><PartLink id={t.partId} /> {partOf(db, t.partId)?.name}</td><td style={{ fontSize: 12 }}>{siteName(db, from?.siteId ?? '')} → {siteName(db, to?.siteId ?? '')}<div className="faint">Transit: {t.transitEstimate}</div></td>
              <td className="mono">{t.qty} · {t.receivedQty}</td><td>{t.requestId ? <span className="mono">{t.requestId}</span> : '—'}</td><td style={{ fontSize: 12 }}>{who(db, t.requestedBy)}<div className="faint">{fmtDateTime(t.requestedAt)}</div></td>
              <td><span className={`badge ${t.status === 'Received' ? 'st-Available' : t.status === 'Cancelled' ? 'sev-Medium' : 'sev-Low'}`}>{t.status}</span>{t.discrepancy && <div className="err-t" style={{ fontSize: 11 }}>{t.discrepancy}</div>}</td>
              <td><div style={{ display: 'flex', gap: 4 }}>
                {t.status === 'Requested' && can(user.role, 'inv.approve') && <button className="btn sm" onClick={() => go('inv_transfer_approve', t, 'Approve transfer')}>Approve</button>}
                {t.status === 'Approved' && can(user.role, 'inv.stores') && <button className="btn sm" onClick={() => go('inv_transfer_dispatch', t, 'Dispatch')}>Dispatch</button>}
                {(t.status === 'In Transit' || t.status === 'Partially Received') && can(user.role, 'inv.stores') && <button className="btn sm" onClick={() => go('inv_transfer_receive', t, 'Receive', { qty: open, condition: 'Eligible' })}>Receive</button>}
              </div></td></tr>; })}
        </tbody></table></div> : <Empty>No transfers.</Empty>}
        <p className="faint" style={{ fontSize: 12 }}>Approvers need a current stores-approval authority record and cannot approve their own request.</p>
      </section>
      <section className="card" aria-label="Receipts">
        <h2 className="card-title">Synthetic receipts</h2>
        {receipts.length ? <div className="tbl-wrap"><table className="tbl"><thead><tr><th>Receipt</th><th>Part</th><th>Source</th><th>Expected · received</th><th>Condition</th><th>By</th></tr></thead><tbody>
          {receipts.map((r) => <tr key={r.id}><td className="mono">{r.id}</td><td><PartLink id={r.partId} /></td><td style={{ fontSize: 12 }}>{r.source}</td><td className="mono">{r.expectedQty} · {r.receivedQty}</td><td>{r.condition}{r.serial ? ` · SN ${r.serial}` : ''}{r.lot ? ` · lot ${r.lot}` : ''}</td><td style={{ fontSize: 12 }}>{who(db, r.by)} · {fmtDateTime(r.at)}</td></tr>)}
        </tbody></table></div> : <Empty>No receipts yet. Record one from a part profile (Catalog → part → Record receipt).</Empty>}
      </section>
    </div>
  );
}

/** S10: cycle counts with independent adjustment approval, plus the immutable ledger. */
export function InvCounts() {
  const db = useDb();
  const { user, requestAction, toast } = useApp();
  const [entry, setEntry] = useState<Record<string, { n: string; reason: string }>>({});
  const [part, setPart] = useState('');
  const sites = siteScope(user, db);
  const stores = can(user.role, 'inv.stores');
  const counts = db.counts.filter((c) => sites.includes(c.siteId)).slice().reverse();
  const buckets = db.buckets.filter((b) => sites.includes(b.siteId) && b.qty > 0);
  const mv = db.movements.filter((m) => sites.includes(m.siteId) && (!part || m.partId === part)).slice(-40).reverse();
  const bad = ledgerCheck(db).filter((x) => sites.includes(x.b.siteId));
  const tryIt = (fn: () => unknown, ok: string) => { try { fn(); toast('ok', ok); } catch (e) { toast('err', errText(e)); } };
  return (
    <div className="page eq bd">
      <PageTitle icon={<BookOpen size={20} strokeWidth={1.5} />} title={`${counts.filter((c) => c.status === 'Counted').length} count variances to review`} sub="Counts freeze a snapshot. Counters do not see the expected quantity. An adjustment needs an independent approver; movements after the snapshot are reconciled, not overwritten." />
      <InvTabs current="inventory/counts" />
      <InvStrip />
      <section className={`card ${bad.length ? 'warn' : ''}`} aria-label="Ledger integrity">
        <h2 className="card-title">Ledger integrity</h2>
        <p style={{ fontSize: 13 }}>{bad.length ? `${bad.length} bucket(s) disagree with their movement history: ${bad.map((x) => `${x.b.id} ${x.b.qty} vs ${x.ledger}`).join(', ')}.` : `All ${db.buckets.filter((b) => sites.includes(b.siteId)).length} buckets in scope equal the sum of their movements.`}</p>
      </section>
      <section className="card" aria-label="Counts">
        <div className="card-h"><h2>Cycle counts</h2>{stores && <select className="select" aria-label="Start a count" value="" onChange={(e) => e.target.value && tryIt(() => startCount(user, e.target.value), 'Count opened')} style={{ maxWidth: 260 }}><option value="">Start a count…</option>{buckets.map((b) => <option key={b.id} value={b.id}>{b.partId} · {b.siteId} {b.bin} ({b.condition})</option>)}</select>}</div>
        {counts.length ? <div className="tbl-wrap"><table className="tbl"><thead><tr><th>Count</th><th>Part · bin</th><th>Snapshot</th><th>Expected</th><th>Counted</th><th>Status</th><th></th></tr></thead><tbody>
          {counts.map((c) => { const e = entry[c.id] ?? { n: '', reason: '' };
            return <tr key={c.id}><td className="mono">{c.id}</td><td><PartLink id={c.partId} /> {c.siteId} {c.bin}</td><td style={{ fontSize: 12 }}>{fmtDateTime(c.snapshotAt)}</td>
              <td className="mono">{c.status === 'Open' ? <span className="faint">hidden (blind)</span> : c.expected}</td>
              <td>{c.status === 'Open' && stores ? <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}><input className="input" aria-label={`Counted quantity for ${c.id}`} type="number" min={0} style={{ width: 70 }} value={e.n} onChange={(ev) => setEntry({ ...entry, [c.id]: { ...e, n: ev.target.value } })} /><input className="input" aria-label="Variance reason" placeholder="Reason if different" value={e.reason} onChange={(ev) => setEntry({ ...entry, [c.id]: { ...e, reason: ev.target.value } })} /><button className="btn sm" disabled={e.n === ''} onClick={() => tryIt(() => recordCount(user, c.id, Number(e.n), e.reason), 'Count recorded')}>Record</button></div>
                : <span className="mono">{c.counted ?? '—'}</span>}{c.countedBy && <div className="faint" style={{ fontSize: 11 }}>{who(db, c.countedBy)}{c.reason ? ` · ${c.reason}` : ''}</div>}</td>
              <td><span className={`badge ${c.status === 'Matched' || c.status === 'Adjusted' ? 'st-Available' : c.status === 'Counted' ? 'sev-High' : 'sev-Medium'}`}>{c.status}</span></td>
              <td>{c.status === 'Counted' && can(user.role, 'inv.approve') && <button className="btn sm" onClick={() => requestAction({ title: `${c.id} · Review adjustment`, input: { actionType: 'inv_adjust', target: { kind: 'stockCount', id: c.id }, params: { decision: 'approve' } } })}>Review</button>}</td></tr>; })}
        </tbody></table></div> : <Empty>No counts.</Empty>}
      </section>
      <section className="card" aria-label="Movement ledger">
        <div className="card-h"><h2>Movement ledger</h2><select className="select" aria-label="Filter by part" value={part} onChange={(e) => setPart(e.target.value)} style={{ maxWidth: 220 }}><option value="">All parts</option>{db.parts.map((p) => <option key={p.id} value={p.id}>{p.id} · {p.name}</option>)}</select></div>
        <div className="tbl-wrap"><table className="tbl"><thead><tr><th>Movement</th><th>Type</th><th>Part</th><th>Qty</th><th>From → to</th><th>Links</th><th>By</th><th>When</th></tr></thead><tbody>
          {mv.map((m) => { const fb = db.buckets.find((b) => b.id === m.fromBucketId); const tb = db.buckets.find((b) => b.id === m.toBucketId);
            return <tr key={m.id}><td className="mono">{m.id}</td><td>{m.type}{m.synthetic ? <span className="faint"> (synthetic)</span> : ''}</td><td><PartLink id={m.partId} /></td><td className="mono">{m.qty}</td>
              <td style={{ fontSize: 12 }}>{fb ? `${fb.siteId} ${fb.bin}` : '—'} → {tb ? `${tb.siteId} ${tb.bin} (${tb.condition})` : m.type === 'Issue' ? 'job' : m.type === 'Transfer dispatch' ? 'in transit' : '—'}</td>
              <td style={{ fontSize: 12 }}>{m.workOrderId && <WoLink id={m.workOrderId} />} {[m.requestId, m.reservationId, m.transferId, m.receiptId, m.countId, m.sourceIssueId].filter(Boolean).join(' · ')}</td>
              <td style={{ fontSize: 12 }}>{who(db, m.actor)}</td><td style={{ fontSize: 12 }}>{fmtDateTime(m.at)}</td></tr>; })}
        </tbody></table></div>
        <p className="faint" style={{ fontSize: 12 }}>Movements are never edited. Corrections are new movements that reference the original.</p>
      </section>
    </div>
  );
}
