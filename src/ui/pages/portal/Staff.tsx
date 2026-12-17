import { FileCheck2, Inbox, MessageSquare } from 'lucide-react';
import { fmtDateTime } from '../../../domain/clock';
import { portalStatus } from '../../../domain/portal';
import { can, inScope } from '../../../domain/rbac';
import { portalCaseQueue } from '../../../ai/mcp-portal';
import { useApp, useDb } from '../../app-state';
import { Empty } from '../../components/primitives';
import { DemoBadge, PageTitle, TabsNav } from '../equipment/common';
import { CustLink } from '../customers/common';
import { PtStatus } from './common';

const I = { size: 18, strokeWidth: 1.6 };
const TABS = [{ route: 'customer-portal', label: 'Portal cases', icon: <Inbox size={14} /> }, { route: 'customer-portal/publications', label: 'Report publications', icon: <FileCheck2 size={14} /> }];
const Strip = () => <DemoBadge note="Internal coordinator view of the M11 customer portal. Everything the customer sees is projected from M03/M05/M06/M08/M10 records; actions here are governed previews. No external message is sent." />;

/** Coordinator queue: customer requests needing a human step, with the customer-visible thread. */
export function PtCases({ focus }: { focus?: string }) {
  const db = useDb();
  const { user, requestAction } = useApp();
  if (!can(user.role, 'cust.view')) return <div className="page eq bd"><Strip /><Empty>Portal cases need customer-view permission. Report publications are on the next tab.</Empty></div>;
  const attention = portalCaseQueue(db, user).items;
  const all = db.reports.filter((r) => r.channel === 'Customer portal' && !!(r.siteId ?? r.portal?.siteId) && inScope(user, db, (r.siteId ?? r.portal?.siteId)!)).sort((a, b) => b.receivedAt.localeCompare(a.receivedAt));
  const sel = all.find((r) => r.id === focus);
  const thread = sel ? db.caseMessages.filter((m) => m.reportId === sel.id).sort((a, b) => a.at.localeCompare(b.at)) : [];
  const canAct = can(user.role, 'cust.comm');
  return (
    <div className="page eq bd">
      <Strip />
      <PageTitle icon={<Inbox {...I} />} title="Customer portal cases" sub="Portal requests in your sites. The customer sees the status and thread shown here, never internal notes." />
      <TabsNav label="Portal coordinator sections" current="customer-portal" items={TABS} />
      <div className="tbl-wrap"><table className="tbl"><thead><tr><th>Request</th><th>Customer</th><th>Equipment</th><th>Customer sees</th><th>Needs</th><th>Received</th></tr></thead>
        <tbody>{all.map((r) => { const need = attention.find((x) => x.id === r.id)?.reasons ?? []; return <tr key={r.id} className={r.id === focus ? 'sel' : ''}>
          <td><a className="mono" href={`#customer-portal/case/${r.id}`}>{r.id}</a></td><td>{r.customerId ? <CustLink id={r.customerId} /> : '—'}</td>
          <td>{r.assetId ?? <span className="badge sev-Medium">Identify</span>}{r.incidentId && <> · <a className="chip ref" href={`#breakdowns/${r.incidentId}`}>{r.incidentId}</a></>}</td>
          <td><PtStatus s={portalStatus(db, r).status} /></td><td>{need.join(' · ') || <span className="faint">—</span>}</td><td>{fmtDateTime(r.receivedAt)}</td></tr>; })}</tbody></table></div>
      {!all.length && <Empty>No customer portal requests in your sites.</Empty>}
      {sel && <section className="card" aria-label={`Case ${sel.id}`}>
        <div className="card-title"><MessageSquare size={14} /> {sel.id} · customer-visible thread</div>
        <p className="faint" style={{ fontSize: 12.5 }}>Reported: {sel.symptom}{sel.portal?.original && sel.portal.original !== sel.symptom ? ` (original: “${sel.portal.original}”)` : ''}{sel.portal?.aiDrafted ? ' · AI-assisted draft' : ''}</p>
        <div className="pt-thread">{thread.map((m) => <div key={m.id} className={`pt-msg ${m.side === 'TCT' ? 'me' : ''}`}><div className="meta">{m.side === 'TCT' ? 'TCT' : 'Customer'} · {m.kind} · {fmtDateTime(m.at)}</div>{m.text}</div>)}{!thread.length && <span className="faint">No messages.</span>}</div>
        {canAct && <div style={{ display: 'flex', gap: 8, marginTop: 10, flexWrap: 'wrap' }}>
          <button className="btn sm" onClick={() => requestAction({ title: `Ask the customer about ${sel.id}`, input: { actionType: 'portal_clarify', target: { kind: 'report', id: sel.id }, params: { text: '' } } })}>Ask the customer a question…</button>
          {sel.portal?.withdrawal?.status === 'Requested' && can(user.role, 'cust.manage') && <button className="btn sm" onClick={() => requestAction({ title: `Decide withdrawal of ${sel.id}`, input: { actionType: 'portal_withdraw_decide', target: { kind: 'report', id: sel.id }, params: { decision: '', note: '' } } })}>Decide withdrawal…</button>}
          {!sel.assetId && <a className="btn sm ghost" href="#breakdowns/intake">Identify equipment in M03 intake</a>}
        </div>}
      </section>}
    </div>
  );
}

export function PtPublications() {
  const db = useDb();
  const { user, requestAction } = useApp();
  const rows = db.publications.filter((p) => inScope(user, db, p.siteId)).sort((a, b) => b.preparedAt.localeCompare(a.preparedAt));
  const canPub = can(user.role, 'portal.publish');
  return (
    <div className="page eq bd">
      <Strip />
      <PageTitle icon={<FileCheck2 {...I} />} title="Report publications" sub="Customers see only Published revisions. Publishing a new revision supersedes the previous one; revoking stops customer access immediately." />
      <TabsNav label="Portal coordinator sections" current="customer-portal/publications" items={TABS} />
      <div className="tbl-wrap"><table className="tbl"><thead><tr><th>Publication</th><th>Customer</th><th>Unit · job</th><th>Rev</th><th>Status</th><th>History</th><th></th></tr></thead>
        <tbody>{rows.map((p) => <tr key={p.id}><td className="mono">{p.id}<div style={{ fontFamily: 'inherit' }}>{p.title}</div></td><td><CustLink id={p.customerId} /></td><td>{p.assetId} · <a className="chip ref" href={`#work-orders/${p.workOrderId}`}>{p.workOrderId}</a></td><td>{p.revision}</td>
          <td><span className={`badge ${p.status === 'Published' ? 'st-Available' : p.status === 'Revoked' ? 'sev-High' : 'sim'}`}>{p.status}</span></td>
          <td className="faint" style={{ fontSize: 12 }}>{p.publishedAt ? `Published ${fmtDateTime(p.publishedAt)}` : `Prepared ${fmtDateTime(p.preparedAt)}`}{p.revokedAt ? ` · revoked ${fmtDateTime(p.revokedAt)}: ${p.revokeReason}` : ''}</td>
          <td>{canPub && p.status !== 'Revoked' && <button className="btn sm" onClick={() => requestAction({ title: `${p.status === 'Draft' ? 'Publish' : 'Revoke'} ${p.id}`, input: { actionType: 'portal_publish', target: { kind: 'publication', id: p.id }, params: { decision: p.status === 'Draft' ? 'publish' : 'revoke', reason: '' } } })}>{p.status === 'Draft' ? 'Publish…' : 'Revoke…'}</button>}</td></tr>)}</tbody></table></div>
      {!rows.length && <Empty>No report publications in your sites.</Empty>}
      {!canPub && <p className="faint" style={{ fontSize: 12 }}>Publishing and revoking need an operations, maintenance or quality approver.</p>}
    </div>
  );
}
