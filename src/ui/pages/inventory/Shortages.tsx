import { ScanLine, ShoppingCart } from 'lucide-react';
import { useState } from 'react';
import { fmtDateTime } from '../../../domain/clock';
import { balances, invMetrics, partOf } from '../../../domain/inventory';
import { can, siteScope } from '../../../domain/rbac';
import { purchaseDraft, shortageOutlook } from '../../../ai/inventory-agent';
import { createPurchaseDraft, procurementGap } from '../../../services/inventory';
import { useApp, useDb } from '../../app-state';
import { Empty } from '../../components/primitives';
import { PageTitle, siteName } from '../equipment/common';
import { errText, who, WoLink } from '../workorders/common';
import { InvStrip, InvTabs, PartLink } from './common';

/** S11–S12: shortages, AI-drafted internal purchase requests (human saves and submits), and the forecast outlook. */
export function InvShortages() {
  const db = useDb();
  const { user, requestAction, toast } = useApp();
  const [horizon, setHorizon] = useState(1);
  const m = invMetrics(db, user);
  const sites = siteScope(user, db);
  const stores = can(user.role, 'inv.stores');
  const prs = db.purchaseRequests.filter((p) => sites.includes(p.siteId)).slice().reverse();
  const outlook = shortageOutlook(db, user, horizon);
  const saveDraft = (requestId: string) => { const d = purchaseDraft(db, requestId, user); if (!d) return; try { const pr = createPurchaseDraft(user, { partId: d.partId, siteId: d.siteId, qty: d.qty, sourceRequestIds: [requestId], justification: d.justification, aiDrafted: true }); toast('ok', `${pr.id} saved as draft. Review it, then submit for internal approval.`); } catch (e) { toast('err', errText(e)); } };
  return (
    <div className="page eq bd">
      <PageTitle icon={<ShoppingCart size={20} strokeWidth={1.5} />} title={`${m.shortages.length} shortages · ${m.openPrs.length} internal purchase requests`} sub="Transfers from permitted sites come first. Purchase requests are internal only: cost, quote and lead time stay Unknown and no order, payment or supplier message is created." />
      <InvTabs current="inventory/shortages" />
      <InvStrip />
      <section className="card" aria-label="Shortages">
        <h2 className="card-title">Shortages</h2>
        {m.shortages.length ? <div className="tbl-wrap"><table className="tbl"><thead><tr><th>Request</th><th>Job</th><th>Part</th><th>Outstanding</th><th>Job site</th><th>Other sites</th><th>Inbound · internal requests</th><th></th></tr></thead><tbody>
          {m.shortages.map((s) => { const gap = procurementGap(db, { partId: s.r.partId, siteId: s.r.siteId, sourceRequestIds: [s.r.id] });
            return <tr key={s.r.id}><td className="mono">{s.r.id}</td><td><WoLink id={s.r.workOrderId} /><div className="faint" style={{ fontSize: 11 }}>{s.w?.status}{s.w?.holdReason ? ` · ${s.w.holdReason}` : ''}</div></td><td><PartLink id={s.r.partId} /> {s.part?.name}</td><td className="mono err-t">{s.outstanding}</td>
              <td className="mono">{s.here} avail</td><td style={{ fontSize: 12 }}>{s.elsewhere.map((e) => `${siteName(db, e.siteId)}: ${e.available}`).join(', ') || <span className="faint">None</span>}</td><td style={{ fontSize: 12 }}>{s.inbound || 0} in transit{s.prs.length ? ` · ${s.prs.join(', ')}` : ''}</td>
              <td>{stores && <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                {s.here > 0 && <button className="btn sm" onClick={() => requestAction({ title: `${s.r.id} · Reserve stock`, input: { actionType: 'inv_reserve', target: { kind: 'partRequest', id: s.r.id }, params: {} } })}>Reserve</button>}
                {s.elsewhere.length > 0 && <button className="btn sm" onClick={() => requestAction({ title: `${s.r.id} · Request transfer`, input: { actionType: 'inv_transfer_request', target: { kind: 'partRequest', id: s.r.id }, params: { fromSiteId: s.elsewhere[0].siteId } } })}>Transfer</button>}
                {gap > 0 && !s.prs.length && <button className="btn sm ghost" title="Inventory Agent drafts a gap-based justification; you review before submitting" onClick={() => saveDraft(s.r.id)}>Draft purchase request <span className="badge sim">AI</span></button>}
              </div>}</td></tr>; })}
        </tbody></table></div> : <Empty>No open shortages.</Empty>}
      </section>
      <section className="card" aria-label="Internal purchase requests">
        <h2 className="card-title">Internal purchase requests</h2>
        {prs.length ? <div className="tbl-wrap"><table className="tbl"><thead><tr><th>Request</th><th>Part · site</th><th>Qty · current gap</th><th>Justification</th><th>Cost · lead time</th><th>Drafted</th><th>Status</th><th></th></tr></thead><tbody>
          {prs.map((p) => { const gap = procurementGap(db, p); return <tr key={p.id}><td className="mono">{p.id}{p.aiDrafted && <div><span className="badge sim">AI-drafted</span></div>}</td><td><PartLink id={p.partId} /> {siteName(db, p.siteId)}</td>
            <td className="mono">{p.qty} · <span className={p.qty > gap && p.status === 'Draft' ? 'err-t' : ''}>{gap}</span></td><td style={{ fontSize: 12, maxWidth: 360 }}>{p.justification}<div className="faint">Inputs: {p.inputsSnapshot}</div>{p.decisionNote && <div>Decision: {p.decisionNote}</div>}</td>
            <td style={{ fontSize: 12 }}>{p.cost} · {p.leadTime}</td><td style={{ fontSize: 12 }}>{who(db, p.createdBy)}<div className="faint">{fmtDateTime(p.createdAt)}</div></td>
            <td><span className={`badge ${p.status === 'Approved Internal Request' ? 'st-Available' : p.status === 'Rejected' || p.status === 'Cancelled' ? 'sev-Medium' : 'sev-Low'}`}>{p.status}</span></td>
            <td>{p.status === 'Draft' && stores && <button className="btn sm" onClick={() => requestAction({ title: `${p.id} · Submit for internal approval`, input: { actionType: 'inv_pr_submit', target: { kind: 'purchaseRequest', id: p.id }, params: {} } })}>Submit</button>}
              {p.status === 'Pending Approval' && can(user.role, 'inv.procure.decide') && <button className="btn sm" onClick={() => requestAction({ title: `${p.id} · Decide internal request`, input: { actionType: 'inv_pr_decide', target: { kind: 'purchaseRequest', id: p.id }, params: { decision: 'approve' } } })}>Decide</button>}</td></tr>; })}
        </tbody></table></div> : <Empty>No internal purchase requests.</Empty>}
        <p className="faint" style={{ fontSize: 12 }}>Approvers need a current procurement-approval authority record and must be independent of the drafter and submitter. Approval is not a purchase order.</p>
      </section>
      <section className="card" aria-label="Shortage outlook">
        <div className="card-h"><h2>Shortage outlook <span className="badge sim">Simulated forecast</span></h2><label style={{ fontSize: 12 }}>Horizon <select className="select" value={horizon} onChange={(e) => setHorizon(Number(e.target.value))} style={{ width: 90 }}>{[1, 2, 4].map((h) => <option key={h} value={h}>{h} wk</option>)}</select></label></div>
        {outlook.rows.length ? <div className="tbl-wrap"><table className="tbl"><thead><tr><th>Part</th><th>Site</th><th>Known demand</th><th>Forecast / wk</th><th>Backtest MAE</th><th>Available + transit</th><th>Projected gap</th></tr></thead><tbody>
          {outlook.rows.map(({ f, gap }) => { const b = balances(db, f.partId, f.siteId); return <tr key={f.partId + f.siteId}><td><PartLink id={f.partId} /> {partOf(db, f.partId)?.name}</td><td>{siteName(db, f.siteId)}</td><td className="mono">{f.knownDemand}</td>
            <td style={{ fontSize: 12 }}>{f.available ? `${f.perWeek} (range ${f.low}–${f.high}, n=${f.observations})` : <span className="faint" title={f.reason}>Unavailable: insufficient history</span>}</td><td style={{ fontSize: 12 }}>{f.available ? `${f.maeMethod} vs naive ${f.maeNaive}` : '—'}</td><td className="mono">{b.available} + {b.inTransitIn}</td><td className={`mono ${gap > 0 ? 'err-t' : ''}`}>{gap}</td></tr>; })}
        </tbody></table></div> : <Empty>No known demand or projected gap.</Empty>}
        <p className="faint" style={{ fontSize: 12 }}>Method: 4-week mean of weekly net usage (issued − accepted returns), backtested against a naive last-week forecast. Synthetic history; weeks with shortages can understate need. Reserved stock is not counted twice.</p>
      </section>
    </div>
  );
}

/** S13: phone-first stores lookup by scanned or typed code. Online only: no offline stock mutation. */
export function InvScan() {
  const db = useDb();
  const { user, requestAction } = useApp();
  const [code, setCode] = useState('');
  const sites = siteScope(user, db);
  const c = code.trim().toUpperCase();
  const p = c ? db.parts.find((x) => [x.id, x.partNumber, x.barcode ?? ''].map((y) => y.toUpperCase()).includes(c)) : undefined;
  const picks = p ? db.reservations.filter((r) => r.partId === p.id && r.workOrderId && sites.includes(r.siteId) && (r.status === 'Active' || r.status === 'Partially Consumed')) : [];
  return (
    <div className="page eq bd" style={{ maxWidth: 560 }}>
      <PageTitle icon={<ScanLine size={20} strokeWidth={1.5} />} title="Stores scan" sub="Type or scan a part code, part number or label. Camera scanning is simulated; stock changes need a live connection and a confirmed preview." />
      <InvTabs current="inventory/scan" />
      <InvStrip />
      <section className="card" aria-label="Lookup">
        <label className="full">Part code<input className="input" autoFocus inputMode="text" placeholder="e.g. TCT-BRK-106 or P-106" value={code} onChange={(e) => setCode(e.target.value)} /></label>
        {c && !p && <p className="err-t" style={{ fontSize: 13 }}>No catalog part matches “{code}”. Nothing is created from an unknown code.</p>}
        {p && <>
          <h2 className="card-title" style={{ marginTop: 10 }}><PartLink id={p.id} /> {p.partNumber} · {p.name}</h2>
          <ul className="blist">{sites.map((s) => { const b = balances(db, p.id, s); return <li key={s}><span>{siteName(db, s)}<div className="faint" style={{ fontSize: 11 }}>{b.physical} physical · {b.reserved} reserved · {b.restricted} restricted</div></span><b>{b.available} available</b></li>; })}</ul>
          <h3 style={{ fontSize: 13, marginTop: 10 }}>Ready to issue</h3>
          {picks.length ? <ul className="blist">{picks.map((r) => <li key={r.id}><span>{r.id} · <WoLink id={r.workOrderId!} /> · {r.remaining} {p.unit}</span>{can(user.role, 'inv.stores') && <button className="btn sm" onClick={() => requestAction({ title: `${r.id} · Issue to ${r.workOrderId}`, input: { actionType: 'inv_issue', target: { kind: 'reservation', id: r.id }, params: { scan: c, workOrderId: '' } } })}>Issue</button>}</li>)}</ul> : <Empty>No open reservation for this part.</Empty>}
        </>}
      </section>
    </div>
  );
}
