import { ClipboardList } from 'lucide-react';
import { useState } from 'react';
import { fmtDateTime } from '../../../domain/clock';
import { balances, partOf, requestQty } from '../../../domain/inventory';
import { can, siteScope } from '../../../domain/rbac';
import type { ActionType } from '../../../domain/types';
import { useApp, useDb } from '../../app-state';
import { Empty } from '../../components/primitives';
import { PageTitle, siteName } from '../equipment/common';
import { who, WoLink } from '../workorders/common';
import { InvStrip, InvTabs, PartLink, ReqBadge } from './common';

/** S05–S07: request queue, pick list (reservations to issue) and returns. */
export function InvRequests({ job }: { job?: string }) {
  const db = useDb();
  const { user, requestAction } = useApp();
  const [show, setShow] = useState<'open' | 'all'>('open');
  const sites = siteScope(user, db);
  const stores = can(user.role, 'inv.stores');
  const reqs = db.partRequests.filter((r) => sites.includes(r.siteId) && (!job || r.workOrderId === job) && (show === 'all' || !['Issued', 'Released'].includes(r.status)));
  const picks = db.reservations.filter((r) => sites.includes(r.siteId) && r.workOrderId && (r.status === 'Active' || r.status === 'Partially Consumed') && (!job || r.workOrderId === job));
  const issues = db.movements.filter((m) => m.type === 'Issue' && sites.includes(m.siteId) && !m.synthetic && (!job || m.workOrderId === job)).map((m) => ({ m, left: m.qty - db.movements.filter((x) => x.type === 'Return' && x.sourceIssueId === m.id).reduce((a, x) => a + x.qty, 0) })).filter((x) => x.left > 0);
  const act = (actionType: ActionType, title: string, kind: 'partRequest' | 'reservation' | 'movement', id: string, params: Record<string, unknown> = {}) =>
    requestAction({ title, input: { actionType, target: { kind, id }, params } });
  return (
    <div className="page eq bd">
      <PageTitle icon={<ClipboardList size={20} strokeWidth={1.5} />} title={job ? `Parts for ${job}` : `${reqs.length} part requests`} sub="Requests come from work orders (M05) and mobile jobs (M07). A request never changes stock: stores reserve, issue and return through governed, version-checked previews." crumbs={job ? <a href="#inventory/requests">All requests</a> : undefined} />
      <InvTabs current="inventory/requests" />
      <InvStrip />
      <section className="card" aria-label="Part requests">
        <div className="card-h"><h2>Requests</h2><select className="select" aria-label="Show" value={show} onChange={(e) => setShow(e.target.value as 'open' | 'all')} style={{ maxWidth: 160 }}><option value="open">Open</option><option value="all">All</option></select></div>
        {reqs.length ? <div className="tbl-wrap"><table className="tbl"><thead><tr><th>Request</th><th>Job</th><th>Part</th><th>Qty</th><th>Reserved · issued · outstanding</th><th>Available at site</th><th>Status</th><th></th></tr></thead><tbody>
          {reqs.map((r) => { const q = requestQty(db, r); const b = balances(db, r.partId, r.siteId); const p = partOf(db, r.partId); const other = db.sites.filter((s) => s.id !== r.siteId && sites.includes(s.id) && balances(db, r.partId, s.id).available > 0);
            return <tr key={r.id}><td className="mono">{r.id}<div className="faint" style={{ fontSize: 11 }}>{fmtDateTime(r.requestedAt)} · {who(db, r.requestedBy)}</div></td><td><WoLink id={r.workOrderId} /><div className="faint" style={{ fontSize: 11 }}>{siteName(db, r.siteId)}</div></td>
              <td><PartLink id={r.partId} /> {p?.name}</td><td className="mono">{r.qty} {p?.unit}</td><td className="mono">{q.reserved} · {q.issued}{q.returned ? ` (−${q.returned} ret)` : ''} · <b className={q.outstanding ? 'err-t' : ''}>{q.outstanding}</b></td>
              <td className="mono">{b.available}{b.inTransitIn ? <span className="faint"> +{b.inTransitIn} transit</span> : ''}{other.length ? <div className="faint" style={{ fontSize: 11 }}>{other.map((s) => `${s.id}: ${balances(db, r.partId, s.id).available}`).join(', ')}</div> : null}</td>
              <td><ReqBadge s={r.status} /></td>
              <td>{stores && q.outstanding > 0 && r.status !== 'Released' && <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                {b.available > 0 && <button className="btn sm" onClick={() => act('inv_reserve', `${r.id} · Reserve stock`, 'partRequest', r.id)}>Reserve</button>}
                {other.length > 0 && <button className="btn sm" onClick={() => act('inv_transfer_request', `${r.id} · Request transfer`, 'partRequest', r.id, { fromSiteId: other[0].id })}>Transfer</button>}
                {!b.available && !other.length && <a className="btn sm ghost" href="#inventory/shortages">Purchase draft</a>}
              </div>}</td></tr>; })}
        </tbody></table></div> : <Empty>No requests match.</Empty>}
      </section>
      <section className="card" aria-label="Pick list">
        <h2 className="card-title">Pick list: reserved, ready to issue</h2>
        {picks.length ? <div className="tbl-wrap"><table className="tbl"><thead><tr><th>Reservation</th><th>Job</th><th>Part</th><th>Bin</th><th>Remaining</th><th>Since</th><th></th></tr></thead><tbody>
          {picks.map((r) => { const b = db.buckets.find((x) => x.id === r.bucketId); return <tr key={r.id}><td className="mono">{r.id}<div className="faint" style={{ fontSize: 11 }}>{r.requestId}</div></td><td><WoLink id={r.workOrderId!} /></td><td><PartLink id={r.partId} /> {partOf(db, r.partId)?.name}</td>
            <td>{b?.bin}{b?.serial ? ` · SN ${b.serial}` : ''}{b && b.condition !== 'Eligible' && <div className="err-t" style={{ fontSize: 11 }}>Bucket is {b.condition}</div>}</td><td className="mono">{r.remaining}</td><td style={{ fontSize: 12 }}>{fmtDateTime(r.createdAt)}</td>
            <td>{stores && <div style={{ display: 'flex', gap: 4 }}><button className="btn sm" onClick={() => act('inv_issue', `${r.id} · Issue to ${r.workOrderId}`, 'reservation', r.id, { workOrderId: '', scan: '' })}>Issue</button><button className="btn sm ghost" onClick={() => act('inv_release', `${r.id} · Release reservation`, 'reservation', r.id)}>Release</button></div>}</td></tr>; })}
        </tbody></table></div> : <Empty>Nothing reserved for picking.</Empty>}
        <p className="faint" style={{ fontSize: 12 }}>Issue needs the receiving job and a scanned or typed part code (and serial for serialized parts). Issue is a protected stores action: it cannot be confirmed by the AI or through MCP.</p>
      </section>
      <section className="card" aria-label="Returns">
        <h2 className="card-title">Issued, returnable</h2>
        {issues.length ? <div className="tbl-wrap"><table className="tbl"><thead><tr><th>Issue</th><th>Job</th><th>Part</th><th>Issued</th><th>Returnable</th><th>When</th><th></th></tr></thead><tbody>
          {issues.map(({ m, left }) => <tr key={m.id}><td className="mono">{m.id}</td><td>{m.workOrderId ? <WoLink id={m.workOrderId} /> : '—'}</td><td><PartLink id={m.partId} /></td><td className="mono">{m.qty}</td><td className="mono">{left}</td><td style={{ fontSize: 12 }}>{fmtDateTime(m.at)}</td>
            <td>{stores && <button className="btn sm" onClick={() => act('inv_return', `${m.id} · Record return`, 'movement', m.id, { qty: 1, condition: 'Inspection pending' })}>Return</button>}</td></tr>)}
        </tbody></table></div> : <Empty>No returnable issues.</Empty>}
        <p className="faint" style={{ fontSize: 12 }}>Returns enter restricted stock (inspection pending or damaged). Only a condition decision by an authorized reviewer makes them available again.</p>
      </section>
    </div>
  );
}
