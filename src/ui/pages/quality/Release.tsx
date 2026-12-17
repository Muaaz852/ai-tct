import { History, Settings2, ShieldCheck } from 'lucide-react';
import { useState } from 'react';
import { fmtDateTime, ms, nowMs } from '../../../domain/clock';
import { authorityOf, releaseAssessment } from '../../../domain/quality';
import { can, inScope, siteScope } from '../../../domain/rbac';
import { explainRelease } from '../../../ai/quality-agent';
import { useApp, useDb } from '../../app-state';
import { AvailabilityBadge, Empty } from '../../components/primitives';
import { downloadCsv, PageTitle, siteName } from '../equipment/common';
import { who, WoLink } from '../workorders/common';
import { AssetLink, GateBadge, QStrip, QTabs, ReviewLink } from './common';

/** S08 list: every asset awaiting authorized release in scope, with its gate state. */
export function QReleaseList() {
  const db = useDb();
  const { user } = useApp();
  const sites = siteScope(user, db);
  const assets = db.assets.filter((a) => sites.includes(a.siteId) && a.lifecycle === 'Active' && a.availability === 'Awaiting Authorized Release');
  return (
    <div className="page eq bd">
      <PageTitle icon={<ShieldCheck size={20} strokeWidth={1.5} />} title={`${assets.length} assets awaiting authorized release`} sub="Accepted review and release are separate. Each gate shows satisfied, blocked or not applicable with its source and owner." />
      <QTabs current="quality/release" />
      <QStrip />
      <section className="card" aria-label="Awaiting release">
        {assets.length ? <div className="tbl-wrap"><table className="tbl"><thead><tr><th>Asset</th><th>Site</th><th>Jobs</th><th>Blocked gates</th><th>Active holds</th><th></th></tr></thead><tbody>
          {assets.map((a) => { const ra = releaseAssessment(db, a.id); const b = ra.gates.filter((g) => g.state === 'Blocked'); return <tr key={a.id}>
            <td><AssetLink id={a.id} /></td><td>{siteName(db, a.siteId)}</td><td>{ra.jobs.map((w) => <ReviewLink key={w.id} id={w.id} />)}</td>
            <td style={{ fontSize: 12 }} className={b.length ? 'err-t' : ''}>{b.length ? b.map((g) => g.label).join('; ') : 'None: ready for an authorized human decision'}</td>
            <td>{ra.holds?.map((h) => h.id).join(', ') || 'None'}</td><td><a className="btn" href={`#quality/release/${a.id}`}>Open gate</a></td></tr>; })}
        </tbody></table></div> : <Empty>No asset in your scope is awaiting release.</Empty>}
      </section>
    </div>
  );
}

/** S08 gate: deterministic assessment, holds and the protected release decision. */
export function QReleaseGate({ assetId }: { assetId: string }) {
  const db = useDb();
  const { user, requestAction } = useApp();
  const a = db.assets.find((x) => x.id === assetId);
  const [expl, setExpl] = useState<string | null>(null);
  if (!a || !inScope(user, db, a.siteId) || user.role === 'customer') return <div className="page eq bd"><QTabs current="quality/release" /><Empty>This asset does not exist or is outside your authorized scope.</Empty></div>;
  const ra = releaseAssessment(db, a.id, user);
  const auth = authorityOf(db, user.id, 'Release', a);
  const holds = db.holds.filter((h) => h.assetId === a.id);
  const rels = db.releases.filter((r) => r.assetId === a.id);
  const blocked = ra.gates.filter((g) => g.state === 'Blocked');
  return (
    <div className="page eq bd">
      <PageTitle icon={<ShieldCheck size={20} strokeWidth={1.5} />} crumbs={<a href="#quality/release">Release gate</a>} title={<>Release gate · {a.id}</>}
        sub={<>{a.model} · {siteName(db, a.siteId)} · your release authority: {auth.valid ? `${auth.valid.id} (to ${auth.valid.expiresAt.slice(0, 10)})` : auth.why}</>} actions={<AvailabilityBadge a={a.availability} />} />
      <QTabs current="quality/release" />
      <QStrip />
      <div className="callout warn" role="note" style={{ margin: '8px 0' }}><b>Simulated release only.</b> A decision here changes the demo record; it is never authorization to use real equipment.</div>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(340px, 1fr))', gap: 12 }}>
        <section className="card" aria-label="Gates">
          <h2 className="card-title">Gates (recomputed now and again at confirmation)</h2>
          <ul className="blist">{ra.gates.map((g) => <li key={g.label} style={{ display: 'block' }}><div><GateBadge s={g.state} /> <b>{g.label}</b></div><div className="faint" style={{ fontSize: 12 }}>{g.detail}{g.owner && g.state === 'Blocked' ? ` · owner: ${g.owner}` : ''}</div></li>)}</ul>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 8 }}>
            {can(user.role, 'quality.release') && <button className="btn primary" disabled={!ra.eligible} title={ra.eligible ? '' : `Disabled: ${blocked.map((g) => g.label).join('; ')}`}
              onClick={() => requestAction({ title: `${a.id} · Record authorized release (simulated)`, input: { actionType: 'q_release', target: { kind: 'asset', id: a.id }, params: { attest: false, reason: '' } } })}>Record release…</button>}
            <button className="btn" onClick={() => setExpl(explainRelease(db, a.id).text)}>Explain blockers (AI, simulated)</button>
          </div>
          {!ra.eligible && <p className="err-t" style={{ fontSize: 12 }}>Release disabled: {blocked.length} gate(s) blocked.</p>}
          {expl && <p style={{ fontSize: 13 }}><span className="badge sim">Simulated</span> {expl}</p>}
        </section>
        <section className="card" aria-label="Holds">
          <h2 className="card-title">Equipment holds</h2>
          {holds.length ? <ul className="blist">{holds.map((h) => <li key={h.id} style={{ display: 'block' }}>
            <div><b>{h.id}</b> · {h.source} · <span className={`badge ${h.state === 'Active' ? 'sev-High' : 'st-Available'}`}>{h.state}</span> · owner {h.ownerRole}</div>
            <div style={{ fontSize: 12 }}>{h.reason}</div><div className="faint" style={{ fontSize: 11 }}>Opened {fmtDateTime(h.openedAt)} by {who(db, h.openedBy)}{h.clearedAt ? ` · cleared ${fmtDateTime(h.clearedAt)} by ${who(db, h.clearedBy)}: ${h.clearNote}` : ''}</div>
            {h.state === 'Active' && can(user.role, 'quality.hold') && <button className="btn" style={{ marginTop: 4 }} onClick={() => requestAction({ title: `${h.id} · Clear equipment hold`, input: { actionType: 'q_hold_clear', target: { kind: 'hold', id: h.id }, params: { reason: '' } } })}>Clear hold (owner only)…</button>}
          </li>)}</ul> : <Empty>No holds on this asset.</Empty>}
          {can(user.role, 'quality.hold') && <button className="btn" onClick={() => requestAction({ title: `${a.id} · Raise equipment hold`, input: { actionType: 'q_hold_raise', target: { kind: 'asset', id: a.id }, params: { reason: '', ownerRole: 'supervisor' } } })}>Raise hold…</button>}
        </section>
        <section className="card" aria-label="Release records">
          <h2 className="card-title">Release records</h2>
          {rels.length ? <ul className="blist">{rels.map((r) => <li key={r.id} style={{ display: 'block' }}><div><b>{r.id}</b> · {fmtDateTime(r.at)} · {r.before} → {r.after} <span className="badge sim">Simulated</span></div>
            <div className="faint" style={{ fontSize: 12 }}>By {who(db, r.decidedBy)} under {r.authorityId} · jobs {r.workOrderIds.map((id, i) => `${id} v${r.submissionVersions[i]}`).join(', ')} · holds checked {r.holdsChecked.join(', ') || 'none'} · {r.reason}</div></li>)}</ul> : <Empty>No release recorded for this asset.</Empty>}
        </section>
      </div>
    </div>
  );
}

/** S09: release history and audit. Records are immutable; later events are shown, not edited in. */
export function QHistory() {
  const db = useDb();
  const { user } = useApp();
  const sites = siteScope(user, db);
  const [q, setQ] = useState('');
  const rels = db.releases.filter((r) => sites.includes(r.siteId) && (!q || `${r.assetId} ${r.workOrderIds.join(' ')} ${r.id}`.toLowerCase().includes(q.toLowerCase()))).reverse();
  const decisions = db.qDecisions.filter((d) => { const w = db.workOrders.find((x) => x.id === d.workOrderId); return w && sites.includes(w.siteId) && (!q || `${d.workOrderId} ${w.assetId} ${d.id}`.toLowerCase().includes(q.toLowerCase())); }).reverse();
  const siteOf = (e: string, id: string) => e === 'release' ? db.releases.find((r) => r.id === id)?.siteId : e === 'hold' ? db.holds.find((h) => h.id === id)?.siteId
    : e === 'inspection' ? db.inspections.find((i) => i.id === id)?.siteId : db.workOrders.find((w) => w.id === db.reviews.find((r) => r.id === id)?.workOrderId)?.siteId;
  const audit = db.audit.filter((x) => ['review', 'release', 'hold', 'inspection'].includes(x.entity) && sites.includes(siteOf(x.entity, x.entityId) ?? '')).slice(-40).reverse();
  return (
    <div className="page eq bd">
      <PageTitle icon={<History size={20} strokeWidth={1.5} />} title="Release history and audit" sub="Immutable, version-specific decisions. A later fault or hold appears as its own event; prior releases are never deleted or back-dated."
        actions={<button className="btn" onClick={() => downloadCsv('release-history-DRAFT-demo.csv', [['Release', 'Asset', 'Jobs', 'Versions', 'By', 'Authority', 'At', 'Reason', 'Simulated'], ...rels.map((r) => [r.id, r.assetId, r.workOrderIds.join(' '), r.submissionVersions.join(' '), who(db, r.decidedBy), r.authorityId, r.at, r.reason, 'yes'])])}>Export CSV (draft)</button>} />
      <QTabs current="quality/history" />
      <QStrip />
      <section className="card" aria-label="Search"><label>Search<input className="input" placeholder="Asset, job or record ID" value={q} onChange={(e) => setQ(e.target.value)} /></label></section>
      <section className="card" aria-label="Releases">
        <h2 className="card-title">Releases ({rels.length})</h2>
        {rels.length ? <div className="tbl-wrap"><table className="tbl"><thead><tr><th>Release</th><th>Asset</th><th>Jobs · versions</th><th>Decided by · authority</th><th>When</th><th>Since</th></tr></thead><tbody>
          {rels.map((r) => { const after = db.holds.filter((h) => h.assetId === r.assetId && ms(h.openedAt) > ms(r.at)); return <tr key={r.id}><td className="mono">{r.id}</td><td><AssetLink id={r.assetId} /></td><td>{r.workOrderIds.map((id, i) => <span key={id}><WoLink id={id} /> v{r.submissionVersions[i]} </span>)}</td><td>{who(db, r.decidedBy)} · {r.authorityId}</td><td>{fmtDateTime(r.at)}</td><td style={{ fontSize: 12 }}>{after.length ? after.map((h) => `${h.id} raised: ${h.reason}`).join('; ') : 'No later restriction'}</td></tr>; })}
        </tbody></table></div> : <Empty>No releases recorded yet in your scope.</Empty>}
      </section>
      <section className="card" aria-label="Review decisions">
        <h2 className="card-title">Review decisions ({decisions.length})</h2>
        {decisions.length ? <ul className="blist">{decisions.map((d) => <li key={d.id}><span><b>{d.id}</b> · <WoLink id={d.workOrderId} /> v{d.submissionVersion} · {d.outcome} · {who(db, d.by)}{d.authorityId ? ` (${d.authorityId})` : ''} · {d.note}</span><span className="faint">{fmtDateTime(d.at)}</span></li>)}</ul> : <Empty>No decisions yet.</Empty>}
      </section>
      <section className="card" aria-label="Audit">
        <h2 className="card-title">Quality audit trail (latest 40)</h2>
        <ul className="blist">{audit.map((x) => <li key={x.id}><span><span className="mono">{x.id}</span> · {x.action} · {x.entityId} · {x.detail}</span><span className="faint">{who(db, x.actorUserId)} · {fmtDateTime(x.at)}{x.outcome !== 'success' ? ` · ${x.outcome}` : ''}</span></li>)}</ul>
      </section>
    </div>
  );
}

/** S10: templates and authority (read-only demo administration; admin cannot approve). */
export function QAdmin() {
  const db = useDb();
  const now = nowMs();
  return (
    <div className="page eq bd">
      <PageTitle icon={<Settings2 size={20} strokeWidth={1.5} />} title="Inspection templates and reviewer authority" sub="Fictional demo configuration, not for actual maintenance. Template approval and authority grants are protected workflows outside this prototype; nothing here is editable by AI or by an administrator alone." />
      <QTabs current="quality/admin" />
      <QStrip />
      <section className="card" aria-label="Templates">
        <h2 className="card-title">Templates</h2>
        <div className="tbl-wrap"><table className="tbl"><thead><tr><th>Template</th><th>Revision</th><th>Status</th><th>Applies to</th><th>Items</th><th>Source</th><th>Release independence</th><th>Pending inspections on it</th></tr></thead><tbody>
          {db.qTemplates.map((t) => <tr key={`${t.id}@${t.revision}`}><td><b>{t.id}</b> {t.title}</td><td>rev {t.revision}</td><td><span className={`badge ${t.status === 'Approved' ? 'st-Available' : t.status === 'Superseded' || t.status === 'Revoked' ? 'sev-Low' : 'sev-Medium'}`}>{t.status}</span></td><td>{t.appliesTo.join(', ')}</td>
            <td style={{ fontSize: 12 }}>{t.items.map((i) => `${i.id}${i.required ? '' : '?'}${i.evidenceRequired ? '📎' : ''}${i.naAllowed ? ' (N/A ok)' : ''}`).join(' · ')}</td><td className="mono">{t.sourceRef}</td><td>{t.independentRelease ? 'Required' : 'Not required'}</td>
            <td>{db.inspections.filter((i) => i.templateId === t.id && i.templateRevision === t.revision && i.state !== 'Cancelled').length}</td></tr>)}
        </tbody></table></div>
        <p className="faint" style={{ fontSize: 12 }}>ACU has no approved template (Q-03 is in review), so ACU work cannot be submitted for review until Quality approves one. Items are generic placeholders with no numeric criteria.</p>
      </section>
      <section className="card" aria-label="Authority">
        <h2 className="card-title">Reviewer and release authority</h2>
        <div className="tbl-wrap"><table className="tbl"><thead><tr><th>Record</th><th>Person</th><th>Kind</th><th>Sites</th><th>Equipment</th><th>Valid</th><th>State</th></tr></thead><tbody>
          {db.authorities.map((x) => { const st = x.revokedAt ? 'Revoked' : ms(x.expiresAt) <= now ? 'Expired' : 'Valid'; return <tr key={x.id}><td className="mono">{x.id}</td><td>{who(db, x.userId)}</td><td>{x.kind}</td><td>{x.siteIds.join(', ')}</td><td>{x.typeIds.join(', ')}</td><td>{x.validFrom.slice(0, 10)} → {x.expiresAt.slice(0, 10)}</td><td><span className={`badge ${st === 'Valid' ? 'st-Available' : 'sev-High'}`}>{st}</span></td></tr>; })}
        </tbody></table></div>
        <p className="faint" style={{ fontSize: 12 }}>Issued by "Quality Manager (demo)". A job title alone grants no technical authority.</p>
      </section>
    </div>
  );
}
