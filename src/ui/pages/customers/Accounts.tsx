import { Building2, Gauge, MapPin, Plus } from 'lucide-react';
import { useState } from 'react';
import { accountBriefing, commitmentRisks } from '../../../ai/customer-agent';
import { fmtDate, fmtDateTime, nowMs } from '../../../domain/clock';
import { activeService, cmMetrics, customerAssets, customerJobs, customerVisible, scopedCommitments, scopedSites, statusOf, visibleCustomers } from '../../../domain/customers';
import { can, siteScope } from '../../../domain/rbac';
import type { ActionType, RecordRef } from '../../../domain/types';
import { useApp, useDb } from '../../app-state';
import { Empty } from '../../components/primitives';
import { PageTitle, siteName } from '../equipment/common';
import { kpi } from '../inventory/common';
import { who, WoLink } from '../workorders/common';
import { CmStrip, CmtBadge, CmTabs, CmtLink, CustLink, NoAccess, StatusBadge, useCmAccess } from './common';

export function useAct() {
  const { requestAction } = useApp();
  return (title: string, actionType: ActionType, target: { kind: RecordRef['kind'] | 'new'; id: string }, params: Record<string, unknown> = {}) =>
    requestAction({ title, input: { actionType, target: target as RecordRef, params } });
}

/** S01: account and commitment workspace. Counts come from the commitment engine, not typed figures. */
export function CmOverview() {
  const db = useDb();
  const user = useCmAccess();
  const [aiDown, setAiDown] = useState(false);
  if (!user) return <NoAccess />;
  const m = cmMetrics(db, user);
  const risks = commitmentRisks(db, user);
  return (
    <div className="page eq bd">
      <PageTitle icon={<Gauge size={20} strokeWidth={1.5} />} title={`${m.overdue.length} overdue · ${m.atRisk.length} at risk customer commitments`} sub={`As of ${fmtDateTime(new Date(nowMs()).toISOString())} (demo clock, Asia/Riyadh site time). ${m.customers.length} accounts across ${m.sites.length} sites in your scope.`} />
      <CmTabs current="customers" counts={{ 'customers/commitments': m.overdue.length + m.atRisk.length, 'customers/updates': m.pendingDrafts.length }} />
      <CmStrip />
      <section className="kpis eq-kpis" aria-label="Customer service summary">
        {kpi('Overdue', m.overdue.length, m.overdue.map((x) => x.i.workOrderId).join(', ') || 'None', '#customers/commitments?f=Overdue')}
        {kpi('At risk', m.atRisk.length, m.atRisk.map((x) => x.i.workOrderId).join(', ') || 'None', '#customers/commitments?f=At Risk')}
        {kpi('Open escalations', m.escalations.length, 'Internal, one per threshold', '#customers/commitments')}
        {kpi('Not configured / review', m.notConfigured.length, 'No target shown without an approved rule', '#customers/commitments?f=Not configured')}
        {kpi('Attainment (decided)', m.attainment ? `${m.attainment.pct}%` : '—', m.attainment ? `${m.attainment.met} met of ${m.attainment.met + m.attainment.missed}` : 'No decided commitments', '#customers/reports')}
        {kpi('Update drafts', m.pendingDrafts.length, 'Awaiting human approval', '#customers/updates')}
      </section>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(320px, 1fr))', gap: 12 }}>
        <section className="card" aria-label="Commitment risk queue">
          <h2 className="card-title">Risk queue</h2>
          {risks.length ? <ul className="blist">{risks.map((r) => <li key={r.id}><span><CmtLink id={r.id} /> <CmtBadge s={r.status} /> {r.kind} · <WoLink id={r.workOrderId} /> · {db.customers.find((c) => c.id === r.customerId)?.name}
            <div className="faint" style={{ fontSize: 11 }}>{r.remaining ?? ''} · due {fmtDateTime(r.adjustedDue)}{r.signals.length ? ` · ${r.signals.map((s) => s.text).join('; ')}` : ''}</div></span></li>)}</ul> : <Empty>No commitments at risk in your scope.</Empty>}
        </section>
        <section className="card" aria-label="Customer Service Agent">
          <h2 className="card-title">Customer Service Agent <span className="badge sim">Simulated</span>
            <label className="faint" style={{ fontSize: 11, marginInlineStart: 'auto', display: 'inline-flex', gap: 4, alignItems: 'center' }}><input type="checkbox" checked={aiDown} onChange={(e) => setAiDown(e.target.checked)} /> Simulate AI outage</label></h2>
          {aiDown ? <div className="callout warn">The assistant is unavailable. Commitment status, timers and the risk queue still come from the deterministic engine and remain usable.</div>
            : m.customers.slice(0, 4).map((c) => { const b = accountBriefing(db, user, c.id); return <div key={c.id} style={{ marginBottom: 8, fontSize: 13 }}><CustLink id={c.id} label={c.name} /> {b.facts[0].replace(`${c.name} (${c.status ?? 'Active'}): `, '')}{b.facts.length > 1 && <ul style={{ paddingInlineStart: 18, margin: '2px 0' }}>{b.facts.slice(1).map((f) => <li key={f}>{f}</li>)}</ul>}{b.unknowns.length > 0 && <div className="faint" style={{ fontSize: 11 }}>Unknown: {b.unknowns.join(' ')}</div>}</div>; })}
          <p className="faint" style={{ fontSize: 11 }}>Facts from scoped demo records; status from approved rules. The agent drafts only.</p>
        </section>
      </div>
    </div>
  );
}

/** S02: customer list. */
export function CmCustomers() {
  const db = useDb();
  const user = useCmAccess();
  const act = useAct();
  if (!user) return <NoAccess />;
  const list = visibleCustomers(db, user);
  return (
    <div className="page eq bd">
      <PageTitle icon={<Building2 size={20} strokeWidth={1.5} />} title={`${list.length} customer accounts in your scope`} sub="Accounts appear only where one of their active sites is in your scope. Draft accounts are visible to account managers."
        actions={can(user.role, 'cust.manage') ? <button className="btn" onClick={() => act('New customer account draft', 'cm_customer_draft', { kind: 'new', id: 'customer' }, { type: 'Airline' })}><Plus size={14} /> New account draft</button> : undefined} />
      <CmTabs current="customers/accounts" />
      <CmStrip />
      <div className="tbl-wrap"><table className="tbl"><thead><tr><th>Account</th><th>Status</th><th>Type</th><th>Sites in scope</th><th>Serviced assets</th><th>Open jobs</th><th>Open commitments</th><th>Coordinator</th></tr></thead>
        <tbody>{list.map((c) => { const inst = scopedCommitments(db, user, c.id).map((i) => statusOf(db, i)); const bad = inst.filter((s) => s === 'Overdue' || s === 'At Risk').length;
          return <tr key={c.id}><td><CustLink id={c.id} label={`${c.id} ${c.name}`} /></td><td><StatusBadge s={c.status} /></td><td>{c.type}</td><td>{scopedSites(db, user, c).map((s) => siteName(db, s)).join(', ') || 'Proposed only'}</td>
            <td className="mono">{customerAssets(db, user, c).length}</td><td className="mono">{customerJobs(db, user, c).filter((w) => !['Closed', 'Cancelled'].includes(w.status)).length}</td>
            <td>{inst.filter((s) => ['On Track', 'At Risk', 'Overdue'].includes(s)).length}{bad ? <span className="badge sev-High" style={{ marginInlineStart: 6 }}>{bad} need attention</span> : null}</td><td>{who(db, c.coordinatorId)}</td></tr>; })}</tbody></table></div>
    </div>
  );
}

/** S03/S04: customer profile with contacts, sites, assets, agreements, communications and history. */
export function CmCustomer({ id }: { id: string }) {
  const db = useDb();
  const user = useCmAccess();
  const act = useAct();
  if (!user) return <NoAccess />;
  const c = db.customers.find((x) => x.id === id);
  if (!c || !customerVisible(db, user, c)) return <div className="page eq bd"><CmTabs current="customers/accounts" /><div className="callout warn">That customer is not available in your authorized scope.</div></div>;
  const manage = can(user.role, 'cust.manage');
  const assets = customerAssets(db, user, c);
  const inst = scopedCommitments(db, user, c.id);
  const hist = db.audit.filter((a) => a.entityId === c.id || db.contacts.some((x) => x.customerId === c.id && x.id === a.entityId) || db.commDrafts.some((x) => x.customerId === c.id && x.id === a.entityId) || db.agreements.some((v) => v.customerId === c.id && v.id === a.entityId)).slice(-10).reverse();
  return (
    <div className="page eq bd">
      <PageTitle icon={<Building2 size={20} strokeWidth={1.5} />} title={<>{c.name} <StatusBadge s={c.status} /></>} sub={`${c.id} · ${c.type} (fictional) · coordinator ${who(db, c.coordinatorId)} · ${c.source ?? 'Synthetic demo account'}`}
        crumbs={<a href="#customers/accounts">Customers</a>}
        actions={manage ? <><button className="btn" onClick={() => act(`Change status of ${c.id}`, 'cm_customer_status', { kind: 'customer', id: c.id })}>Change status</button>{can(user.role, 'cust.comm') && <button className="btn" onClick={() => act(`Customer update draft for ${c.id}`, 'cm_update_save', { kind: 'customer', id: c.id })}>Draft update</button>}</> : undefined} />
      <CmTabs current="customers/accounts" />
      <CmStrip />
      {c.statusReason && <div className="callout">Status reason: {c.statusReason}</div>}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(320px, 1fr))', gap: 12 }}>
        <section className="card" aria-label="Sites"><h2 className="card-title">Site relationships</h2>
          <ul className="blist">{db.customerSites.filter((r) => r.customerId === c.id && (siteScope(user, db).includes(r.siteId))).map((r) => <li key={r.id}><span>{siteName(db, r.siteId)} <StatusBadge s={r.status} /><div className="faint" style={{ fontSize: 11 }}>{r.id} · {r.service} · from {fmtDate(r.from)}{r.to ? ` to ${fmtDate(r.to)}` : ''}{r.agreementId ? ` · ${r.agreementId}` : ''}{r.status === 'Unverified' ? ' · grants no access' : ''}</div></span></li>)}</ul></section>
        <section className="card" aria-label="Contacts"><h2 className="card-title">Contacts (fictional)</h2>
          <ul className="blist">{db.contacts.filter((x) => x.customerId === c.id).map((x) => <li key={x.id}><span>{x.name} <StatusBadge s={x.status} /><div className="faint" style={{ fontSize: 11 }}>{x.role} · {x.channels.map((ch) => `${ch.channel}${ch.optIn ? '' : ' (no opt-in)'}`).join(', ')}{x.statusReason ? ` · ${x.statusReason}` : ''}</div></span>
            {manage && x.status !== 'Verified' && <button className="btn sm" onClick={() => act(`Verify ${x.id}`, 'cm_contact_status', { kind: 'contact', id: x.id }, { status: 'Verified' })}>Verify</button>}
            {manage && x.status !== 'Revoked' && <button className="btn sm ghost" onClick={() => act(`Revoke ${x.id}`, 'cm_contact_status', { kind: 'contact', id: x.id }, { status: 'Revoked' })}>Revoke</button>}</li>)}</ul></section>
        <section className="card" aria-label="Commitments"><h2 className="card-title">Commitments ({inst.length})</h2>
          {inst.length ? <ul className="blist">{inst.slice().sort((a, b) => (b.adjustedDue ?? '').localeCompare(a.adjustedDue ?? '')).slice(0, 8).map((i) => <li key={i.id}><span><CmtLink id={i.id} /> <CmtBadge s={statusOf(db, i)} /> {i.kind} · <WoLink id={i.workOrderId} /><div className="faint" style={{ fontSize: 11 }}>due {fmtDateTime(i.adjustedDue)}</div></span></li>)}</ul> : <Empty>No commitments.</Empty>}
          <a className="faint" href={`#customers/commitments?c=${c.id}`} style={{ fontSize: 12 }}>All commitments for this account</a></section>
        <section className="card" aria-label="Agreements"><h2 className="card-title">Agreement versions</h2>
          <ul className="blist">{db.agreements.filter((v) => v.customerId === c.id).map((v) => <li key={v.id}><span>{v.id} <StatusBadge s={v.status} /><div className="faint" style={{ fontSize: 11 }}>{v.title} · {v.effectiveFrom ? `from ${fmtDate(v.effectiveFrom)}` : 'not effective'}{v.effectiveTo ? ` to ${fmtDate(v.effectiveTo)}` : ''}</div></span></li>)}</ul>
          <a className="faint" href="#customers/agreements" style={{ fontSize: 12 }}>Open agreements</a></section>
      </div>
      <section className="card" aria-label="Serviced assets"><h2 className="card-title">Serviced assets in your scope ({assets.length})</h2>
        <div className="tbl-wrap"><table className="tbl"><thead><tr><th>Asset</th><th>Site</th><th>Legal owner</th><th>Serviced for</th><th>Custodian</th><th>Availability</th><th /></tr></thead>
          <tbody>{assets.map((a) => { const r = activeService(db, a.id)!; return <tr key={a.id}><td><a className="chip ref" href={`#equipment/asset/${a.id}`}>{a.id}</a></td><td>{siteName(db, a.siteId)}</td><td>{r.ownerOrg}</td><td>{r.serviceCustomerId}</td><td>{r.custodian}</td><td>{a.availability}</td>
            <td>{manage && <button className="btn sm ghost" onClick={() => act(`Change service relationship for ${a.id}`, 'cm_asset_service', { kind: 'asset', id: a.id })}>Reassign</button>}</td></tr>; })}</tbody></table></div>
        <p className="faint" style={{ fontSize: 12 }}>Legal owner, service customer and custodian are separate facts; none is inferred from location.</p></section>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(320px, 1fr))', gap: 12 }}>
        <section className="card" aria-label="Communications"><h2 className="card-title">Communications</h2>
          {db.commDrafts.filter((d) => d.customerId === c.id).map((d) => <div key={d.id} style={{ fontSize: 13, marginBottom: 8 }}><b>{d.id}</b> <StatusBadge s={d.status === 'Draft' ? 'Draft' : d.status} /> {d.workOrderId && <WoLink id={d.workOrderId} />} <span className="faint">{d.delivery}</span><div>{d.text}</div></div>)}
          {!db.commDrafts.some((d) => d.customerId === c.id) && <Empty>No updates yet.</Empty>}</section>
        <section className="card" aria-label="History"><h2 className="card-title">History</h2>
          {hist.length ? <ul className="blist">{hist.map((a) => <li key={a.id}><span>{a.action}<div className="faint" style={{ fontSize: 11 }}>{fmtDateTime(a.at)} · {who(db, a.actorUserId)} · {a.detail}</div></span></li>)}</ul> : <Empty>No recorded changes in this demo session.</Empty>}</section>
      </div>
    </div>
  );
}

/** S05/S06: site directory and service coverage matrix. */
export function CmSites() {
  const db = useDb();
  const user = useCmAccess();
  if (!user) return <NoAccess />;
  const sites = db.sites.filter((s) => siteScope(user, db).includes(s.id));
  const custs = visibleCustomers(db, user);
  return (
    <div className="page eq bd">
      <PageTitle icon={<MapPin size={20} strokeWidth={1.5} />} title={`${sites.length} sites · service coverage`} sub="Access status is planning information only; it never grants physical access. Site-local time is Asia/Riyadh (UTC+3, no DST)." />
      <CmTabs current="customers/sites" />
      <CmStrip />
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))', gap: 12 }}>
        {sites.map((s) => { const cal = db.calendars.find((c) => c.id === s.calendarId); return <section key={s.id} className="card" aria-label={s.name}>
          <h2 className="card-title">{s.name} <StatusBadge s={s.status} /></h2>
          <div style={{ fontSize: 13 }}>{s.code} · {s.type ?? 'Service location'} · workshop {s.workshopName} · supervisor {who(db, s.supervisorId)}</div>
          <div style={{ fontSize: 13, marginTop: 4 }}>Access: <span className={`badge ${s.accessStatus === 'Verified for demo' ? 'st-Available' : 'sev-Medium'}`}>{s.accessStatus ?? 'Unknown'}</span> <span className="faint">{s.accessNote}</span></div>
          <div className="faint" style={{ fontSize: 12, marginTop: 4 }}>Calendar: {cal ? `${cal.id} ${cal.start}–${cal.end}, ${cal.verified ? 'verified' : 'unverified'} rev ${cal.revision}` : 'none'}</div>
        </section>; })}
      </div>
      <section className="card" aria-label="Coverage matrix"><h2 className="card-title">Coverage matrix: serviced assets and relationships</h2>
        <div className="tbl-wrap"><table className="tbl"><thead><tr><th>Customer</th>{sites.map((s) => <th key={s.id}>{s.code}</th>)}</tr></thead>
          <tbody>{custs.map((c) => <tr key={c.id}><td><CustLink id={c.id} label={c.name} /></td>{sites.map((s) => { const r = db.customerSites.find((x) => x.customerId === c.id && x.siteId === s.id && x.status !== 'Ended'); const n = customerAssets(db, user, c).filter((a) => a.siteId === s.id).length;
            return <td key={s.id}>{r ? <>{r.status === 'Active' ? <b>{n} assets</b> : <span className="badge sev-Medium">Unverified</span>}</> : <span className="faint">—</span>}</td>; })}</tr>)}</tbody></table></div>
        <p className="faint" style={{ fontSize: 12 }}>A gap (—) means no relationship: no work is accepted there for that customer. Unverified relationships grant no access and create no commitments.</p></section>
    </div>
  );
}
