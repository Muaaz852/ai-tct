import { Bell, Download, FileText, Inbox, MessageSquare, PlusCircle, Sparkles, Truck } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { fmtDateTime } from '../../../domain/clock';
import { customerRentalView } from '../../../domain/rental';
import { customerReports } from '../../../domain/reporting';
import { exportRun } from '../../../services/reporting';
import { toActionError } from '../../../services/errors';
import { membershipOf, PORTAL_STEPS, portalAssets, portalInbox, portalReports, portalRequests, portalStatus, type PortalStatus } from '../../../domain/portal';
import type { FaultReport, PortalRequestType } from '../../../domain/types';
import { invoke } from '../../../ai/mcp';
import { equipmentDetail } from '../../../ai/mcp-portal';
import { askPortal, draftRequest, requestView, unitName, type PortalAnswer } from '../../../ai/portal-agent';
import { downloadPublication, markPortalNoticesRead, markThreadRead, REQUEST_TYPES } from '../../../services/portal';
import { useApp, useDb } from '../../app-state';
import { Empty } from '../../components/primitives';
import { PageTitle } from '../equipment/common';
import { kpi } from '../inventory/common';
import { PtTabs, PtStrip, PtStatus } from './common';

const I = { size: 18, strokeWidth: 1.6 };
const OPEN = (s: PortalStatus) => !['Service Completed', 'Cancelled / Withdrawn'].includes(s);
const key = () => `pt-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;

function NoMembership() {
  return <div className="page eq bd"><div className="callout warn">Your portal access is not active. Contact your TCT coordinator to verify your account. No account details are shown until access is verified.</div></div>;
}
function useMember() { const db = useDb(); const { user } = useApp(); return { db, user, m: membershipOf(db, user) }; }

/** M12 projection: own confirmed rentals and rental requests only (no fleet calendar, no other customers). */
function RentalsCard() {
  const { db, m } = useMember();
  if (!m) return null;
  const v = customerRentalView(db, m.customerId, m.siteIds);
  const live = v.rentals.filter((r) => r.status !== 'Closed');
  const asks = v.demands.filter((d) => !['Fulfilled', 'Cancelled'].includes(d.status) && !live.some((r) => r.demandId === d.id));
  return <section className="card" aria-label="Your rentals"><div className="card-title">Your rentals</div>
    {live.length || asks.length ? <ul className="blist">
      {live.map((r) => <li key={r.id}><span><b className="mono">{r.id}</b> · {r.type} {r.equipment} · {r.site}<div className="faint" style={{ fontSize: 11.5 }}>{fmtDateTime(r.start)} – {fmtDateTime(r.end)} · {r.status}</div></span></li>)}
      {asks.map((d) => <li key={d.id}><span><b className="mono">{d.id}</b> · {d.quantity} × {d.type} requested<div className="faint" style={{ fontSize: 11.5 }}>{fmtDateTime(d.start)} – {fmtDateTime(d.end)} · {d.status}{d.confirmedUnits ? ` · ${d.confirmedUnits} confirmed` : ''}</div></span></li>)}
    </ul> : <Empty>No current rentals.</Empty>}
    <p className="faint" style={{ fontSize: 11 }}>Shows bookings TCT has confirmed for your account. A request is not a booking until confirmed.</p>
  </section>;
}

/** M13: approved, published service reports for this account only. Revoked reports disappear; downloads re-check access. */
function ServiceReportsCard() {
  const { db, user, m } = useMember();
  const { toast } = useApp();
  if (!m) return null;
  const list = customerReports(db, m.customerId, m.siteIds);
  const get = (runId: string, revId: string) => { try { const f = exportRun(user, runId, 'pdf', revId); const url = URL.createObjectURL(new Blob([f.content], { type: f.mime })); const a = document.createElement('a'); a.href = url; a.download = f.filename; a.click(); setTimeout(() => URL.revokeObjectURL(url), 1000); } catch (e) { toast('err', toActionError(e).message); } };
  return <section className="card" aria-label="Service summary reports"><div className="card-title">Service summary reports</div>
    {list.length ? <ul className="blist">{list.map(({ v, run }) => <li key={v.id}><span><b>{run.title}</b><div className="faint" style={{ fontSize: 11.5 }}>{run.periodLabel} · published {fmtDateTime(v.publishedAt)}</div>
      <div style={{ fontSize: 12.5, whiteSpace: 'pre-line', marginTop: 4 }}>{v.narrative}</div></span><button className="btn sm" onClick={() => get(run.id, v.id)}><Download size={13} /> PDF</button></li>)}</ul> : <Empty>No published reports yet.</Empty>}
    <p className="faint" style={{ fontSize: 11 }}>Approved by TCT before publication. Figures cover equipment serviced for your account at your authorized sites (demo data).</p>
  </section>;
}

export function PtHome() {
  const { db, user, m } = useMember();
  if (!m) return <NoMembership />;
  const reqs = portalRequests(db, user).map((r) => ({ r, s: portalStatus(db, r) }));
  const open = reqs.filter((x) => OPEN(x.s.status));
  const need = open.filter((x) => x.s.status === 'Information Needed');
  const inbox = portalInbox(db, user);
  const assets = portalAssets(db, user);
  const cust = db.customers.find((c) => c.id === m.customerId);
  return (
    <div className="page eq bd">
      <PtStrip />
      <PageTitle icon={<Truck {...I} />} title={`Welcome, ${cust?.name ?? 'customer'}`} sub={`${m.role} · ${m.siteIds.map((s) => db.sites.find((x) => x.id === s)?.name).join(', ')}`}
        actions={<a className="btn primary" href="#customer-portal/new"><PlusCircle size={14} /> Request service</a>} />
      <PtTabs current="customer-portal" unread={inbox.filter((n) => !n.read).length} />
      <div className="kpis eq-kpis">
        {kpi('Open requests', open.length, 'Under review, planned or in progress', '#customer-portal/requests')}
        {kpi('Need your reply', need.length, 'TCT asked a question', '#customer-portal/requests?s=Information%20Needed')}
        {kpi('Equipment serviced', assets.length, `${assets.filter((a) => ['Available', 'In Use'].includes(a.availability)).length} in service now`, '#customer-portal/equipment')}
        {kpi('Approved reports', portalReports(db, user).length, 'Published by TCT', '#customer-portal/reports')}
      </div>
      {need.map(({ r }) => <div key={r.id} className="callout warn" style={{ marginBottom: 8 }}>TCT asked a question about <a href={`#customer-portal/request/${r.id}`}>{r.id}</a>. Reply in the request thread.</div>)}
      <div className="grid-2" style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(300px, 1fr))', gap: 12 }}>
        <section className="card"><div className="card-title">Recent requests</div>
          {reqs.length ? <ul className="blist">{reqs.slice(0, 6).map(({ r, s }) => <li key={r.id}><a className="mono" href={`#customer-portal/request/${r.id}`}>{r.id}</a> · {r.assetId ?? 'Equipment to confirm'} · <PtStatus s={s.status} /> <span className="faint">updated {fmtDateTime(s.lastVerified.at)}{s.stale ? ' · no update for 24 h+' : ''}</span></li>)}</ul> : <Empty>No requests yet.</Empty>}
        </section>
        <section className="card"><div className="card-title">Latest updates</div>
          {inbox.length ? <ul className="blist">{inbox.slice(0, 5).map((n) => <li key={n.id}>{!n.read && <span className="badge sev-Medium">New</span>} <b>{n.title}</b> <span className="faint">{fmtDateTime(n.at)}</span></li>)}</ul> : <Empty>No updates yet.</Empty>}
          <a className="btn sm ghost" href="#customer-portal/updates">All updates</a>
        </section>
        <RentalsCard />
        <ServiceReportsCard />
      </div>
    </div>
  );
}

export function PtRequests({ status }: { status?: string }) {
  const { db, user, m } = useMember();
  const [q, setQ] = useState('');
  if (!m) return <NoMembership />;
  const rows = portalRequests(db, user).map((r) => ({ r, s: portalStatus(db, r) }))
    .filter(({ r, s }) => (!status || s.status === status) && (!q || `${r.id} ${r.assetId ?? ''} ${r.symptom}`.toLowerCase().includes(q.toLowerCase())));
  return (
    <div className="page eq bd">
      <PtStrip />
      <PageTitle icon={<Inbox {...I} />} title="My requests" sub={m.role === 'Account representative' ? 'All portal requests for your account at your authorized sites.' : 'Requests you submitted.'} actions={<a className="btn primary" href="#customer-portal/new"><PlusCircle size={14} /> Request service</a>} />
      <PtTabs current="customer-portal/requests" />
      <div className="chips" style={{ marginBottom: 10 }}>
        <a className={`chip ${!status ? 'on' : ''}`} href="#customer-portal/requests">All</a>
        {(['Information Needed', 'Under Review', 'Service Planned', 'Work In Progress', 'Waiting for Update', 'Quality Review', 'Service Completed'] as PortalStatus[]).map((s) => <a key={s} className={`chip ${status === s ? 'on' : ''}`} href={`#customer-portal/requests?s=${encodeURIComponent(s)}`}>{s}</a>)}
        <input className="input" style={{ maxWidth: 220 }} placeholder="Search reference or unit" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search requests" />
      </div>
      <div className="tbl-wrap"><table className="tbl"><thead><tr><th>Reference</th><th>Equipment</th><th>Type</th><th>Status</th><th>Last verified update</th><th>Submitted</th></tr></thead>
        <tbody>{rows.map(({ r, s }) => <tr key={r.id}><td><a className="mono" href={`#customer-portal/request/${r.id}`}>{r.id}</a></td><td>{r.assetId ?? <span className="faint">To be confirmed</span>}</td><td>{r.portal?.requestType ?? 'Equipment issue'}</td><td><PtStatus s={s.status} />{s.stale && <span className="faint"> · 24 h+</span>}</td><td>{fmtDateTime(s.lastVerified.at)}</td><td>{fmtDateTime(r.receivedAt)}</td></tr>)}</tbody></table></div>
      {!rows.length && <Empty>No requests match.</Empty>}
    </div>
  );
}

export function PtRequest({ id }: { id: string }) {
  const { db, user, m } = useMember();
  const { requestAction } = useApp();
  const [text, setText] = useState('');
  const v = useMemo(() => { try { return requestView(db, user, id); } catch { return null; } }, [db, user, id]);
  useEffect(() => { if (v) markThreadRead(user, v.id); }, [v?.id]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!m) return <NoMembership />;
  if (!v) return <div className="page eq bd"><PtTabs current="customer-portal/requests" /><div className="callout warn">This request is not available to your account.</div><a className="btn sm" href="#customer-portal/requests">Back to my requests</a></div>;
  const thread = db.caseMessages.filter((x) => x.reportId === v.id).sort((a, b) => a.at.localeCompare(b.at));
  const reached = new Set(v.milestones.map((x) => x.step));
  const pubs = portalReports(db, user).filter((p) => p.reportId === v.id);
  const fb = db.feedback.find((f) => f.reportId === v.id && f.userId === user.id);
  const send = (kind: string, msg: string) => requestAction({ title: kind === 'Withdrawal request' ? 'Request withdrawal' : kind === 'Status inquiry' ? 'Ask TCT for an update' : 'Send reply to TCT', input: { actionType: 'portal_reply', target: { kind: 'report', id: v.id }, params: { text: msg, kind, key: key() } } });
  return (
    <div className="page eq bd">
      <PtStrip />
      <PageTitle icon={<FileText {...I} />} title={v.id} crumbs={<a href="#customer-portal/requests">My requests</a>} sub={`${v.type} · ${v.equipment.id ?? 'Equipment to be confirmed'} · ${v.site ?? ''} · submitted ${fmtDateTime(v.submittedAt)}`} />
      <PtTabs current="customer-portal/requests" />
      <section className="card">
        <div className="card-title">Status: <PtStatus s={v.status} /></div>
        {v.status !== 'Cancelled / Withdrawn' && <ol className="pt-steps" aria-label="Request progress">
          {PORTAL_STEPS.map((st) => { const at = v.milestones.find((x) => x.step === st)?.at; const now = st === v.status || (v.status === 'Information Needed' && st === 'Under Review') || (v.status === 'Waiting for Update' && st === 'Work In Progress');
            return <li key={st} className={now ? 'now' : reached.has(st) ? 'done' : ''} aria-current={now ? 'step' : undefined}>{st}<small>{at ? fmtDateTime(at) : '—'}</small></li>; })}
        </ol>}
        <p style={{ marginBottom: 4 }}>{v.meaning}</p>
        <p className="faint" style={{ margin: '4px 0' }}>Last verified update: {v.lastVerifiedUpdate.source}, {fmtDateTime(v.lastVerifiedUpdate.at)}. Completion: {v.completion}.</p>
        {v.stale && <div className="callout warn">No verified update for more than 24 hours. You can ask TCT for an update below.</div>}
        <p><b>Next:</b> {v.nextStep}</p>
        <p className="faint" style={{ fontSize: 12.5 }}>{v.serviceTarget}</p>
        {v.withdrawal && <div className="callout">Withdrawal {v.withdrawal.status.toLowerCase()} ({fmtDateTime(v.withdrawal.requestedAt)}).</div>}
      </section>
      <section className="card"><div className="card-title">What you reported</div>
        <p style={{ whiteSpace: 'pre-wrap' }}>{v.description}</p>
        {v.original && v.original !== v.description && <details><summary className="faint">Your original words</summary><p style={{ whiteSpace: 'pre-wrap' }}>{v.original}</p></details>}
      </section>
      <section className="card" aria-label="Messages with TCT"><div className="card-title"><MessageSquare size={14} /> Messages with TCT</div>
        <div className="pt-thread">{thread.map((x) => <div key={x.id} className={`pt-msg ${x.side === 'Customer' ? 'me' : ''}`}><div className="meta">{x.side === 'Customer' ? (x.authorId === user.id ? 'You' : 'Your colleague') : 'TCT coordinator'} · {x.kind} · {fmtDateTime(x.at)}</div>{x.text}</div>)}
          {!thread.length && <span className="faint">No messages yet.</span>}</div>
        {OPEN(v.status) && <form style={{ display: 'grid', gap: 8, marginTop: 10 }} onSubmit={(e) => { e.preventDefault(); send('Customer reply', text); setText(''); }}>
          <textarea className="input" rows={2} placeholder={v.status === 'Information Needed' ? 'Answer the question from TCT' : 'Add information for TCT'} value={text} onChange={(e) => setText(e.target.value)} aria-label="Message to TCT" />
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <button className="btn primary sm" disabled={text.trim().length < 3}>Review and send</button>
            <button type="button" className="btn sm" onClick={() => send('Status inquiry', 'Could you share an update on this request?')}>Ask for an update</button>
            {!v.withdrawal || v.withdrawal.status === 'Declined' ? <button type="button" className="btn sm ghost" onClick={() => send('Withdrawal request', 'We no longer need this service. Please withdraw the request.')}>Request withdrawal</button> : null}
          </div>
          <span className="faint" style={{ fontSize: 12 }}>Messages stay in the portal. Nothing is sent by email or SMS (demo).</span>
        </form>}
      </section>
      {(pubs.length > 0 || v.status === 'Service Completed') && <section className="card"><div className="card-title">Service outcome</div>
        {pubs.map((p) => <p key={p.id}><a href="#customer-portal/reports">{p.title}</a> · revision {p.revision}</p>)}
        {!pubs.length && <p className="faint">No approved report is published for this request yet.</p>}
        {v.status === 'Service Completed' && (fb ? <p className="faint">Thank you for your feedback ({fb.rating}/5).</p>
          : <button className="btn sm" onClick={() => requestAction({ title: 'Rate this service', input: { actionType: 'portal_feedback', target: { kind: 'report', id: v.id }, params: { rating: '', reason: '', comment: '' } } })}>Rate this service (optional)</button>)}
      </section>}
    </div>
  );
}

export function PtNew({ text: initial }: { text?: string }) {
  const { db, user, m } = useMember();
  const { requestAction, toast } = useApp();
  const assets = m ? portalAssets(db, user) : [];
  const [step, setStep] = useState(1);
  const [f, setF] = useState({ siteId: m?.siteIds.length === 1 ? m.siteIds[0] : '', assetId: '', requestType: 'Equipment issue' as PortalRequestType, symptom: '', original: initial ?? '', location: '', impact: 'Uncertain', observedAt: '' });
  const [files, setFiles] = useState<FaultReport['attachments']>([]);
  const [draft, setDraft] = useState<ReturnType<typeof draftRequest> | null>(null);
  const [submitKey] = useState(key);
  if (!m) return <NoMembership />;
  const siteAssets = assets.filter((a) => !f.siteId || a.siteId === f.siteId);
  const runDraft = () => {
    const r = invoke(user, 'draft_customer_request', { text: f.original, assetId: f.assetId || undefined }, 'customer');
    if (!r.ok) { toast('err', r.error.message); return; }
    const d = r.data as ReturnType<typeof draftRequest>;
    setDraft(d);
    setF({ ...f, symptom: f.symptom || f.original, requestType: d.requestType, assetId: f.assetId || d.assetId || '', siteId: f.siteId || d.siteId || '', location: f.location || d.location || '', impact: f.impact === 'Uncertain' ? d.impact : f.impact });
  };
  const sim = f.assetId ? portalRequests(db, user).filter((r) => r.assetId === f.assetId && OPEN(portalStatus(db, r).status)) : [];
  const review = () => requestAction({ title: 'Review and submit your request', input: { actionType: 'portal_request_submit', target: { kind: 'new', id: 'portal-request' },
    params: { siteId: f.siteId, assetId: f.assetId, requestType: f.requestType, symptom: f.symptom || f.original, original: f.original, location: f.location, impact: f.impact, observedAt: f.observedAt ? new Date(`${f.observedAt}:00+03:00`).toISOString() : '', attachments: files, submitKey, aiDrafted: !!draft, aiEdited: !!draft && f.symptom !== f.original } } });
  return (
    <div className="page eq bd">
      <PtStrip />
      <PageTitle icon={<PlusCircle {...I} />} title="Request service" sub="Tell us what you need. You review everything before it is submitted." />
      <PtTabs current="customer-portal/new" />
      <div className="pt-wiz" aria-label="Steps">{['1 · Equipment', '2 · Describe', '3 · Review'].map((s, i) => <span key={s} className={step === i + 1 ? 'on' : ''}>{s}</span>)}</div>
      {step === 1 && <section className="card form-grid">
        <label>Site<select className="select" value={f.siteId} onChange={(e) => setF({ ...f, siteId: e.target.value, assetId: '' })}><option value="">Choose…</option>{m.siteIds.map((s) => <option key={s} value={s}>{db.sites.find((x) => x.id === s)?.name}</option>)}</select></label>
        <label>Request type<select className="select" value={f.requestType} onChange={(e) => setF({ ...f, requestType: e.target.value as PortalRequestType })}>{REQUEST_TYPES.map((t) => <option key={t}>{t}</option>)}</select></label>
        <label className="full">Equipment<select className="select" value={f.assetId} onChange={(e) => setF({ ...f, assetId: e.target.value })}><option value="">I am not sure which unit (TCT will confirm)</option>{siteAssets.map((a) => <option key={a.id} value={a.id}>{a.id} · {unitName(db, a)}</option>)}</select></label>
        {sim.length > 0 && <div className="callout warn full">There is already an open request on {f.assetId}: {sim.map((r) => <a key={r.id} href={`#customer-portal/request/${r.id}`} style={{ marginInlineEnd: 6 }}>{r.id}</a>)}. You can add information there instead, or continue with a new request.</div>}
        <div className="full"><button className="btn primary" disabled={!f.siteId} onClick={() => setStep(2)}>Continue</button></div>
      </section>}
      {step === 2 && <section className="card form-grid">
        <label className="full">What did you observe or need? (your words)<textarea className="input" rows={4} value={f.original} onChange={(e) => setF({ ...f, original: e.target.value })} placeholder="e.g. The GPU at stand 14 tripped twice during start-up and will not supply power." /></label>
        <div className="full" style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
          <button type="button" className="btn sm" disabled={f.original.trim().length < 5} onClick={runDraft}><Sparkles size={13} /> Help me write this</button>
          <span className="badge sim">Simulated AI · suggestion only</span>
        </div>
        {draft && <div className="callout full" aria-live="polite">
          <b>Suggested summary:</b> {draft.summary} · <b>Type:</b> {draft.requestType}{draft.assetId ? ` · ${draft.assetId}` : ''}
          {draft.hazard && <div className="callout warn" style={{ marginTop: 6 }}>{draft.hazard}</div>}
          {draft.missing.length > 0 && <div className="faint">Still useful: {draft.missing.join(', ')}.</div>}
          {draft.similar.map((s) => <div key={s.id}>Possible existing request <a href={`#customer-portal/request/${s.id}`}>{s.id}</a> ({s.status}).</div>)}
          {draft.notes.map((n) => <div key={n} className="faint">{n}</div>)}
          <div style={{ marginTop: 6 }}><button type="button" className="btn sm" onClick={() => setF({ ...f, symptom: draft.summary })}>Use suggested summary</button> <span className="faint" style={{ fontSize: 12 }}>Your original words are kept with the request.</span></div>
        </div>}
        <label className="full">Description TCT will see<textarea className="input" rows={3} value={f.symptom || f.original} onChange={(e) => setF({ ...f, symptom: e.target.value })} /></label>
        <label>Location (stand, gate, area)<input className="input" value={f.location} onChange={(e) => setF({ ...f, location: e.target.value })} /></label>
        <label>Can it be used?<select className="select" value={f.impact} onChange={(e) => setF({ ...f, impact: e.target.value })}><option value="Unavailable">No, it cannot be used</option><option value="Reduced availability">Limited use</option><option value="No operational impact">Yes, no impact</option><option value="Uncertain">Not sure</option></select></label>
        <label>When observed (site time, optional)<input className="input" type="datetime-local" value={f.observedAt} onChange={(e) => setF({ ...f, observedAt: e.target.value })} /></label>
        <label>Photos or documents (optional)<input className="input" type="file" multiple accept="image/jpeg,image/png,application/pdf" onChange={(e) => setFiles([...(e.target.files ?? [])].map((x) => ({ name: x.name, type: x.type, sizeKb: Math.ceil(x.size / 1024), kind: x.type.startsWith('image/') ? 'photo' : 'document' })))} /></label>
        {files.length > 0 && <div className="full faint" style={{ fontSize: 12 }}>{files.map((x) => `${x.name} (${x.sizeKb} KB)`).join(', ')} · demo: file names are recorded, files are not uploaded.</div>}
        <div className="full" style={{ display: 'flex', gap: 8 }}><button className="btn ghost" onClick={() => setStep(1)}>Back</button><button className="btn primary" disabled={(f.symptom || f.original).trim().length < 10} onClick={() => setStep(3)}>Continue</button></div>
      </section>}
      {step === 3 && <section className="card">
        <div className="card-title">Review</div>
        <ul className="blist">
          <li><b>Site:</b> {db.sites.find((s) => s.id === f.siteId)?.name}</li>
          <li><b>Equipment:</b> {f.assetId || 'To be confirmed by TCT'}</li>
          <li><b>Type:</b> {f.requestType}</li>
          <li><b>Description:</b> {f.symptom || f.original}</li>
          {f.location && <li><b>Location:</b> {f.location}</li>}
          <li><b>Can it be used:</b> {f.impact}</li>
          {files.length > 0 && <li><b>Attachments:</b> {files.length}</li>}
        </ul>
        <p className="faint" style={{ fontSize: 12.5 }}>Submitting records your request and routes it to TCT for review. It does not assign a technician, promise a time or change the equipment status.</p>
        <div style={{ display: 'flex', gap: 8 }}><button className="btn ghost" onClick={() => setStep(2)}>Back</button><button className="btn primary" onClick={review}>Review and submit</button></div>
      </section>}
    </div>
  );
}

export function PtEquipment() {
  const { db, user, m } = useMember();
  if (!m) return <NoMembership />;
  const rows = portalAssets(db, user);
  const reqs = portalRequests(db, user);
  const state = (a: typeof rows[number]) => ['Available', 'In Use'].includes(a.availability) ? 'In service' : a.availability === 'Awaiting Authorized Release' ? 'Awaiting release after review' : 'Under maintenance';
  return (
    <div className="page eq bd">
      <PtStrip />
      <PageTitle icon={<Truck {...I} />} title="My equipment" sub="Units TCT currently services for your account at your authorized sites." />
      <PtTabs current="customer-portal/equipment" />
      <div className="tbl-wrap"><table className="tbl"><thead><tr><th>Unit</th><th>Type and model</th><th>Site</th><th>Service state</th><th>Open requests</th></tr></thead>
        <tbody>{rows.map((a) => <tr key={a.id}><td><a className="mono" href={`#customer-portal/equipment/${a.id}`}>{a.id}</a></td><td>{unitName(db, a)}</td><td>{db.sites.find((s) => s.id === a.siteId)?.name}</td><td><span className={`badge ${state(a) === 'In service' ? 'st-Available' : 'sev-Medium'}`}>{state(a)}</span></td><td>{reqs.filter((r) => r.assetId === a.id && OPEN(portalStatus(db, r).status)).length || '—'}</td></tr>)}</tbody></table></div>
      {!rows.length && <Empty>No equipment is serviced for your account.</Empty>}
    </div>
  );
}

export function PtAsset({ id }: { id: string }) {
  const db = useDb();
  const { user } = useApp();
  const a = useMemo(() => { try { return equipmentDetail(db, user, id); } catch { return null; } }, [db, user, id]);
  if (!a) return <div className="page eq bd"><PtTabs current="customer-portal/equipment" /><div className="callout warn">This equipment is not available to your account.</div><a className="btn sm" href="#customer-portal/equipment">Back to my equipment</a></div>;
  return (
    <div className="page eq bd">
      <PtStrip />
      <PageTitle icon={<Truck {...I} />} title={a.id} crumbs={<a href="#customer-portal/equipment">My equipment</a>} sub={`${a.name} · ${a.site}`} actions={<a className="btn primary" href="#customer-portal/new"><PlusCircle size={14} /> Request service</a>} />
      <PtTabs current="customer-portal/equipment" />
      <section className="card"><div className="card-title">Service state</div><p>{a.serviceState}. Serviced for your account since {fmtDateTime(a.serviceSince)}.</p><p className="faint" style={{ fontSize: 12 }}>Customer view: internal location, telemetry, technician and cost details are not shown.</p></section>
      <section className="card"><div className="card-title">Open requests</div>{a.openRequests.length ? <ul className="blist">{a.openRequests.map((x: any) => <li key={x.id}><a className="mono" href={`#customer-portal/request/${x.id}`}>{x.id}</a> · <PtStatus s={x.status} /></li>)}</ul> : <Empty>No open requests.</Empty>}</section>
      <section className="card"><div className="card-title">Approved reports</div>{a.reports.length ? <ul className="blist">{a.reports.map((p: any) => <li key={p.id}>{p.title} · revision {p.revision}</li>)}</ul> : <Empty>No approved reports.</Empty>}</section>
    </div>
  );
}

export function PtReports() {
  const { db, user, m } = useMember();
  const { toast } = useApp();
  if (!m) return <NoMembership />;
  const rows = portalReports(db, user);
  const dl = (id: string) => {
    try {
      const f = downloadPublication(user, id);
      const url = URL.createObjectURL(new Blob([f.content], { type: 'text/plain' }));
      const el = document.createElement('a'); el.href = url; el.download = f.filename; el.click(); URL.revokeObjectURL(url);
    } catch (e) { toast('err', (e as Error).message); }
  };
  return (
    <div className="page eq bd">
      <PtStrip />
      <PageTitle icon={<FileText {...I} />} title="Service reports" sub="Only report revisions TCT approved for your account appear here. A revoked revision disappears immediately." />
      <PtTabs current="customer-portal/reports" />
      <div className="tbl-wrap"><table className="tbl"><thead><tr><th>Report</th><th>Unit</th><th>Revision</th><th>Published</th><th></th></tr></thead>
        <tbody>{rows.map((p) => <tr key={p.id}><td>{p.title}<div className="faint" style={{ fontSize: 12 }}>{p.summary}</div></td><td className="mono">{p.assetId}</td><td>{p.revision}</td><td>{fmtDateTime(p.publishedAt)}</td><td><button className="btn sm" onClick={() => dl(p.id)}><Download size={13} /> Download</button></td></tr>)}</tbody></table></div>
      {!rows.length && <Empty>No approved reports yet.</Empty>}
      <p className="faint" style={{ fontSize: 12 }}>Downloads are synthetic demo documents, not TCT records or certificates.</p>
    </div>
  );
}

export function PtUpdates() {
  const { db, user, m } = useMember();
  if (!m) return <NoMembership />;
  const rows = portalInbox(db, user);
  const unread = rows.filter((n) => !n.read).map((n) => n.id);
  const href = (n: typeof rows[number]) => n.link?.kind === 'report' ? `#customer-portal/request/${n.link.id}` : n.link?.kind === 'publication' ? '#customer-portal/reports' : n.link?.kind === 'reportRevision' ? '#customer-portal' : undefined;
  return (
    <div className="page eq bd">
      <PtStrip />
      <PageTitle icon={<Bell {...I} />} title="Updates" sub="In-app notices about your requests and reports. No email or SMS is sent in this demo." actions={unread.length ? <button className="btn sm" onClick={() => markPortalNoticesRead(user, unread)}>Mark all read</button> : undefined} />
      <PtTabs current="customer-portal/updates" unread={unread.length} />
      <ul className="blist">{rows.map((n) => <li key={n.id}>{!n.read && <span className="badge sev-Medium">New</span>} <b>{href(n) ? <a href={href(n)} onClick={() => markPortalNoticesRead(user, [n.id])}>{n.title}</a> : n.title}</b> · {n.body} <span className="faint">{fmtDateTime(n.at)}</span></li>)}</ul>
      {!rows.length && <Empty>No updates yet.</Empty>}
    </div>
  );
}

export function PtAssistant() {
  const { user, m } = useMember();
  const [q, setQ] = useState('');
  const [turns, setTurns] = useState<{ q: string; a: PortalAnswer }[]>([]);
  if (!m) return <NoMembership />;
  const ask = (text: string) => { setTurns([{ q: text, a: askPortal(text, (t, a) => invoke(user, t, a ?? {}, 'customer')) }, ...turns].slice(0, 6)); setQ(''); };
  const prompts = ['What is the status of my requests?', 'What does Quality Review mean?', 'Which equipment do you service for us?', 'Show my approved reports', 'Our belt loader makes a grinding noise at the remote apron'];
  return (
    <div className="page eq bd">
      <PtStrip />
      <PageTitle icon={<Sparkles {...I} />} title="Portal assistant" sub="Answers from your own requests, equipment, approved reports and customer guidance only." />
      <PtTabs current="customer-portal/help" />
      <div className="callout sim" style={{ fontSize: 12.5 }}>Simulated assistant (deterministic demo). It cannot see other customers or internal records, cannot promise times, and cannot clear equipment for use.</div>
      <div className="chips" style={{ margin: '10px 0' }}>{prompts.map((p) => <button key={p} className="chip" onClick={() => ask(p)}>{p}</button>)}</div>
      <form style={{ display: 'flex', gap: 8, marginBottom: 12 }} onSubmit={(e) => { e.preventDefault(); if (q.trim()) ask(q); }}>
        <input className="input" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Ask about your requests or equipment" aria-label="Question for the portal assistant" />
        <button className="btn primary" disabled={!q.trim()}>Ask</button>
      </form>
      {turns.map((t, i) => <section key={i} className="card" aria-live={i === 0 ? 'polite' : undefined}>
        <div className="faint" style={{ fontSize: 12 }}>You asked: {t.q}</div>
        <p><span className="badge sim">Simulated AI</span> {t.a.status !== 'answered' && <span className="badge sev-Medium">{t.a.status}</span>} {t.a.summary}</p>
        {t.a.facts.length > 0 && <ul className="blist">{t.a.facts.map((f, j) => <li key={j}>{f}</li>)}</ul>}
        {t.a.citations.length > 0 && <p className="faint" style={{ fontSize: 12 }}>Sources: {t.a.citations.join(', ')}</p>}
        <p className="faint" style={{ fontSize: 12 }}>{t.a.limitations.join(' ')} Tools: {t.a.toolCalls.join(', ') || 'none'}.</p>
        {t.a.suggest && <a className="btn sm" href={t.a.suggest.href}>{t.a.suggest.label}</a>}
      </section>)}
    </div>
  );
}
