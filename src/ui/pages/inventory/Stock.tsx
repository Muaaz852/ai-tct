import { Gauge, Package, PackageSearch } from 'lucide-react';
import { useState } from 'react';
import { fmtDateTime, nowMs } from '../../../domain/clock';
import { type Balance, balances, compatibilityFor, forecast, invMetrics, netUsage } from '../../../domain/inventory';
import { can, siteScope } from '../../../domain/rbac';
import { inventoryBriefing } from '../../../ai/inventory-agent';
import { useApp, useDb } from '../../app-state';
import { Empty } from '../../components/primitives';
import { PageTitle, siteName } from '../equipment/common';
import { who, WoLink } from '../workorders/common';
import { InvStrip, InvTabs, kpi, PartLink, QTY_HEAD, qtyCells } from './common';

/** S01: inventory overview. Every count comes from the ledger projection; no figure is typed in. */
export function InvOverview() {
  const db = useDb();
  const { user } = useApp();
  const [aiDown, setAiDown] = useState(false);
  const m = invMetrics(db, user);
  const brief = inventoryBriefing(db, user, { unavailable: aiDown });
  return (
    <div className="page eq bd">
      <PageTitle icon={<Gauge size={20} strokeWidth={1.5} />} title={`${m.shortages.length} open shortages · ${m.partsBlocked.length} jobs on hold for parts`} sub={`Snapshot ${fmtDateTime(new Date(nowMs()).toISOString())} (demo clock, Asia/Riyadh). Available = eligible − reserved; restricted stock is never available.`} />
      <InvTabs current="inventory" counts={{ 'inventory/shortages': m.shortages.length, 'inventory/requests': db.reservations.filter((r) => r.workOrderId && (r.status === 'Active' || r.status === 'Partially Consumed') && siteScope(user, db).includes(r.siteId)).length }} />
      <InvStrip />
      <section className="kpis eq-kpis" aria-label="Inventory summary">
        {kpi('Jobs blocked by parts', m.partsBlocked.length, m.partsBlocked.map((w) => w.id).join(', ') || 'None', '#work-orders/blockers')}
        {kpi('Open shortages', m.shortages.length, 'Requests with an outstanding quantity', '#inventory/shortages')}
        {kpi('Below example reorder point', m.below.length, 'Parts with an approved demo policy only', '#inventory/catalog?f=below')}
        {kpi('Reservations needing attention', m.resAttention.length, 'Closed job or ineligible stock', '#inventory/requests')}
        {kpi('Restricted stock', m.restricted.reduce((a, b) => a + b.qty, 0), `${m.restricted.length} bucket(s) quarantined, pending or damaged`, '#inventory/counts')}
        {kpi('Inbound transfers', m.incoming.length, 'Requested, approved or in transit', '#inventory/transfers')}
        {kpi('Internal purchase requests', m.openPrs.length, 'Draft, pending or approved (not orders)', '#inventory/shortages')}
        {kpi('Count variances', m.variances.length, 'Awaiting independent review', '#inventory/counts')}
      </section>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(320px, 1fr))', gap: 12 }}>
        <section className="card" aria-label="Inventory Agent briefing">
          <h2 className="card-title">Inventory Agent briefing <span className="badge sim">Simulated</span>
            <label className="faint" style={{ fontSize: 11, marginInlineStart: 'auto', display: 'inline-flex', gap: 4, alignItems: 'center' }}><input type="checkbox" checked={aiDown} onChange={(e) => setAiDown(e.target.checked)} /> Simulate AI outage</label></h2>
          <p style={{ fontSize: 13 }}>{brief.summary}</p>
          {brief.items.length > 0 && <ol style={{ fontSize: 13, paddingInlineStart: 18 }}>{brief.items.map((i) => <li key={i.refs.join()} style={{ marginBottom: 6 }}>{i.text} <b>Next: {i.next}.</b></li>)}</ol>}
          {brief.dataGaps.length > 0 && <><h3 style={{ fontSize: 12, marginTop: 8 }}>Data gaps</h3><ul className="faint" style={{ fontSize: 12, paddingInlineStart: 18 }}>{brief.dataGaps.map((g) => <li key={g}>{g}</li>)}</ul></>}
          <p className="faint" style={{ fontSize: 11 }}>{brief.mode}. Generated {fmtDateTime(brief.generatedAt)}. {brief.limitations.join('. ')}.</p>
        </section>
        <section className="card" aria-label="Jobs blocked by parts">
          <h2 className="card-title">Jobs blocked by parts</h2>
          {m.shortages.length ? <ul className="blist">{m.shortages.map((s) => <li key={s.r.id}><span><WoLink id={s.r.workOrderId} /> {s.part?.name} · {s.outstanding} outstanding<div className="faint" style={{ fontSize: 11 }}>{s.here} at job site{s.elsewhere.length ? ` · ${s.elsewhere.map((e) => `${e.available} at ${siteName(db, e.siteId)}`).join(', ')}` : ''}{s.inbound ? ` · ${s.inbound} in transit` : ''}{s.prs.length ? ` · ${s.prs.join(', ')}` : ''}</div></span><a className="btn" href={`#inventory/requests?job=${s.r.workOrderId}`}>Open</a></li>)}</ul> : <Empty>No open shortages.</Empty>}
        </section>
        <section className="card" aria-label="Request fill">
          <h2 className="card-title">Request fulfilment</h2>
          <p style={{ fontSize: 13 }}>{m.fillRate.total ? `${m.fillRate.fulfilled} of ${m.fillRate.total} open-or-issued requests fully issued.` : 'No requests in scope.'}</p>
          <p className="faint" style={{ fontSize: 12 }}>Fulfilment counts issued quantity only. Reserved is prepared, not collected; issued is not installed.</p>
        </section>
      </div>
    </div>
  );
}

/** S02: catalog and stock by site. */
export function InvCatalog({ filter }: { filter?: string }) {
  const db = useDb();
  const { user } = useApp();
  const [q, setQ] = useState('');
  const [site, setSite] = useState('all');
  const sites = siteScope(user, db).filter((s) => site === 'all' || s === site);
  const below = filter === 'below' ? new Set(invMetrics(db, user).below.map((x) => x.p.id)) : undefined;
  const parts = db.parts.filter((p) => !q || [p.id, p.partNumber, p.name, p.barcode ?? '', ...(p.synonyms ?? [])].join(' ').toLowerCase().includes(q.toLowerCase())).filter((p) => !below || below.has(p.id));
  return (
    <div className="page eq bd">
      <PageTitle icon={<PackageSearch size={20} strokeWidth={1.5} />} title={`${parts.length} catalog parts`} sub="Search by SKU, part number, name, barcode or synonym. A search match is a candidate, never an approved equivalent." />
      <InvTabs current="inventory/catalog" />
      <InvStrip />
      <section className="card" aria-label="Catalog">
        <div className="filters" style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'end' }}>
          <label>Search<input className="input" placeholder="e.g. brake pad, P-106, roller" value={q} onChange={(e) => setQ(e.target.value)} /></label>
          <label>Site<select className="select" value={site} onChange={(e) => setSite(e.target.value)}><option value="all">All sites in scope</option>{siteScope(user, db).map((s) => <option key={s} value={s}>{siteName(db, s)}</option>)}</select></label>
          {below && <a className="chip" href="#inventory/catalog">Below reorder point ✕</a>}
        </div>
        {parts.length ? <div className="tbl-wrap"><table className="tbl"><thead><tr><th>Part</th><th>Tracking</th><th>Status</th>{QTY_HEAD}<th>Reorder policy</th></tr></thead><tbody>
          {parts.map((p) => { const b = sites.reduce<Balance>((acc, s) => { const x = balances(db, p.id, s); return { ...x, physical: acc.physical + x.physical, eligible: acc.eligible + x.eligible, reserved: acc.reserved + x.reserved, available: acc.available + x.available, restricted: acc.restricted + x.restricted, inTransitIn: acc.inTransitIn + x.inTransitIn }; }, { physical: 0, eligible: 0, reserved: 0, available: 0, restricted: 0, inTransitIn: 0, inTransitOut: 0, unit: p.unit });
            return <tr key={p.id}><td><PartLink id={p.id} /> {p.partNumber}<div style={{ fontSize: 12 }}>{p.name}</div></td><td style={{ fontSize: 12 }}>{p.tracking ?? 'Bulk'}</td>
              <td><span className={`badge ${p.lifecycle === 'Draft (unverified)' ? 'sev-High' : p.lifecycle === 'Inactive' ? 'sev-Medium' : 'st-Available'}`}>{p.lifecycle ?? 'Active'}</span></td>
              {qtyCells(b)}<td style={{ fontSize: 12 }}>{p.reorderPoint == null ? <span className="faint">No approved policy</span> : `Example: ${p.reorderPoint} ${p.unit}`}</td></tr>; })}
        </tbody></table></div> : <Empty>No catalog part matches. Unknown parts are not created from search; ask stores to register a draft for verification.</Empty>}
      </section>
    </div>
  );
}

/** S03/S04: part profile with balances per site and bucket, applicability, usage and forecast. */
export function InvPart({ id }: { id: string }) {
  const db = useDb();
  const { user, requestAction } = useApp();
  const p = db.parts.find((x) => x.id === id);
  if (!p) return <div className="page"><Empty>Part {id} not found.</Empty></div>;
  const sites = siteScope(user, db);
  const buckets = db.buckets.filter((b) => b.partId === p.id && sites.includes(b.siteId) && b.qty > 0);
  const compat = db.partCompat.filter((c) => c.partId === p.id);
  const mv = db.movements.filter((m) => m.partId === p.id && sites.includes(m.siteId)).slice(-12).reverse();
  const stores = can(user.role, 'inv.stores');
  return (
    <div className="page eq bd">
      <PageTitle icon={<Package size={20} strokeWidth={1.5} />} title={`${p.partNumber} · ${p.name}`} sub={`${p.id} · ${p.category ?? 'Uncategorized'} · ${p.tracking ?? 'Bulk'} tracked · unit ${p.unit} · revision ${p.revision ?? 1}${p.docRef ? ` · ${p.docRef}` : ''}`} crumbs={<a href="#inventory/catalog">Catalog</a>}
        actions={stores && p.lifecycle !== 'Draft (unverified)' ? <button className="btn" onClick={() => requestAction({ title: `${p.id} · Record synthetic receipt`, input: { actionType: 'inv_receipt', target: { kind: 'part', id: p.id }, params: { siteId: sites[0], condition: p.tracking === 'Bulk' || !p.tracking ? 'Eligible' : 'Inspection pending' } } })}>Record receipt</button> : undefined} />
      <InvTabs current="inventory/catalog" />
      <InvStrip />
      {p.lifecycle === 'Draft (unverified)' && <div className="callout warn" role="status">Unverified catalog candidate. It cannot be reserved, issued or offered as an alternative until a qualified reviewer approves it.</div>}
      <section className="card" aria-label="Balances by site">
        <h2 className="card-title">Balances by site</h2>
        <div className="tbl-wrap"><table className="tbl"><thead><tr><th>Site</th>{QTY_HEAD}<th>Net usage 8 wk</th><th>Forecast (1 wk)</th></tr></thead><tbody>
          {sites.map((s) => { const b = balances(db, p.id, s); const f = forecast(db, p.id, s, 1); return <tr key={s}><td>{siteName(db, s)}</td>{qtyCells(b)}<td className="mono">{netUsage(db, p.id, s, nowMs() - 56 * 86400000)}</td>
            <td style={{ fontSize: 12 }}>{f.available ? <span title={`${f.method}. MAE ${f.maeMethod} vs naive ${f.maeNaive}. ${f.limitations.join('; ')}`}>{f.perWeek}/wk (range {f.low}–{f.high}) <span className="badge sim">Simulated</span></span> : <span className="faint" title={f.reason}>Unavailable</span>}</td></tr>; })}
        </tbody></table></div>
      </section>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(320px, 1fr))', gap: 12 }}>
        <section className="card" aria-label="Stock buckets">
          <h2 className="card-title">Stock by bin and condition</h2>
          {buckets.length ? <div className="tbl-wrap"><table className="tbl"><thead><tr><th>Bucket</th><th>Bin</th><th>Condition</th><th>Qty</th><th>Lot / serial</th><th></th></tr></thead><tbody>
            {buckets.map((b) => <tr key={b.id}><td className="mono">{b.id}</td><td>{siteName(db, b.siteId)} · {b.bin}</td><td><span className={`badge ${b.condition === 'Eligible' ? 'st-Available' : 'sev-High'}`}>{b.condition}</span>{b.reason && <div className="faint" style={{ fontSize: 11 }}>{b.reason}</div>}</td><td className="mono">{b.qty}</td><td style={{ fontSize: 12 }}>{b.lot ?? b.serial ?? '—'}</td>
              <td>{b.condition !== 'Eligible' && can(user.role, 'inv.disposition') && <button className="btn sm" onClick={() => requestAction({ title: `${b.id} · Condition decision`, input: { actionType: 'inv_disposition', target: { kind: 'bucket', id: b.id }, params: { qty: b.qty, outcome: 'Eligible' } } })}>Decide condition</button>}</td></tr>)}
          </tbody></table></div> : <Empty>No stock in your scope.</Empty>}
        </section>
        <section className="card" aria-label="Applicability">
          <h2 className="card-title">Applicability records</h2>
          {compat.length ? <ul className="blist">{compat.map((c) => <li key={c.id}><span>{c.id}: {c.typeId}{c.model ? ` ${c.model}` : ''} · {c.docRef}<div className="faint" style={{ fontSize: 11 }}>Authority {c.authority}</div></span><span className={`badge ${c.status === 'Approved for demo' ? 'st-Available' : 'sev-High'}`}>{c.status}</span></li>)}</ul> : <Empty>No applicability record. Compatibility is unknown; route to a qualified reviewer.</Empty>}
          <p className="faint" style={{ fontSize: 12 }}>Catalog listing only, not fitting instructions. Approved for: {db.equipmentTypes.filter((t) => compatibilityFor(db, p.id, db.assets.find((a) => a.typeId === t.id)).status === 'Approved for demo').map((t) => t.id).join(', ') || 'none'}.</p>
        </section>
      </div>
      <section className="card" aria-label="Recent movements">
        <h2 className="card-title">Recent movements</h2>
        {mv.length ? <div className="tbl-wrap"><table className="tbl"><thead><tr><th>Movement</th><th>Type</th><th>Qty</th><th>Site</th><th>Job / request</th><th>By</th><th>When</th><th>Reason</th></tr></thead><tbody>
          {mv.map((m) => <tr key={m.id}><td className="mono">{m.id}</td><td>{m.type}{m.synthetic ? <span className="faint"> (synthetic)</span> : ''}</td><td className="mono">{m.qty}</td><td>{m.siteId}</td><td>{m.workOrderId ? <WoLink id={m.workOrderId} /> : '—'} {m.requestId && <span className="mono faint">{m.requestId}</span>}</td><td style={{ fontSize: 12 }}>{who(db, m.actor)}</td><td style={{ fontSize: 12 }}>{fmtDateTime(m.at)}</td><td style={{ fontSize: 12 }}>{m.reason}</td></tr>)}
        </tbody></table></div> : <Empty>No movements.</Empty>}
      </section>
    </div>
  );
}
