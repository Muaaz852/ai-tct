import { RefreshCw } from 'lucide-react';
import { useState } from 'react';
import { askCopilot, type CopilotAnswer } from '../../../ai/agents';
import { invoke } from '../../../ai/mcp';
import { fmtDateTime, ms, nowISO, nowMs } from '../../../domain/clock';
import { incidentState } from '../../../domain/incidents';
import { customerView, inboxFor, myJobs } from '../../../domain/mobile';
import { pmMetrics } from '../../../domain/pm';
import { can, ROLES, siteScope } from '../../../domain/rbac';
import { submitFaultReport } from '../../../services/incidents';
import { discardOp, markRead, retryOp, setOffline, signOutClear, syncAll } from '../../../services/mobile';
import { useApp, useDb } from '../../app-state';
import { Empty } from '../../components/primitives';
import { Chips, errMsg, go, JobCard, MobileFrame, useLocal } from './common';

// ---------- S07 AI assistant + RAG viewer ----------
export function MobAssistant() {
  const db = useDb();
  const { user, requestAction } = useApp();
  const l = useLocal(user.id);
  const jobs = user.role === 'technician' ? myJobs(db, user, 'all').filter(({ w }) => !['Closed', 'Cancelled'].includes(w.status)) : [];
  const [jobId, setJobId] = useState(jobs.find(({ w }) => w.status === 'In Progress')?.w.id ?? jobs[0]?.w.id ?? '');
  const [q, setQ] = useState('');
  const [ans, setAns] = useState<CopilotAnswer | null>(null);
  const [docs, setDocs] = useState<any>(null);
  const sites = siteScope(user, db);
  const ask = (text: string) => { setDocs(null); setAns(askCopilot(user, text, { siteIds: sites, period: 'today' })); };
  const w = db.workOrders.find((x) => x.id === jobId);
  const prompts = user.role === 'technician' && w ? [
    ['What is next today?', 'What is next today?'], [`Asset history`, `Show service history for ${w.assetId}`], ['Why blocked?', `Why is ${w.id} blocked?`],
    ['Missing evidence', `What evidence is missing for ${w.id}?`], ['Draft supervisor follow-up', `Draft a supervisor follow-up for ${w.id}`], ['Summarize my notes', `Summarize my notes on ${w.id}`],
  ] : user.role === 'customer' ? [['My request status', 'What is the status of my requests?']] : [['Site summary', 'Show schedule conflicts'], ['Overdue PM', 'Which PM is overdue?'], ['Blocked jobs', 'Which jobs are blocked by parts?']];
  return (
    <MobileFrame title="AI assistant" section={user.role === 'customer' ? 'help' : 'assistant'}>
      <div className="callout sim" style={{ fontSize: 12 }}>Simulated agents over scoped MCP tools. Role {ROLES[user.role].label}{w ? ` · job ${w.id} · asset ${w.assetId}` : ''} · data as of {fmtDateTime(nowISO())}{l.offline ? ' · offline: answers need a connection' : ''}.</div>
      {jobs.length > 0 && <select className="select" value={jobId} onChange={(e) => setJobId(e.target.value)} aria-label="Active job context">{jobs.map(({ w: x }) => <option key={x.id} value={x.id}>{x.id} · {x.assetId} · {x.status}</option>)}</select>}
      <div className="mob-chips">{prompts.map(([label, text]) => <button key={label} disabled={l.offline} onClick={() => { setQ(text); ask(text); }}>{label}</button>)}
        {w && <button disabled={l.offline} onClick={() => { setAns(null); const r = invoke(user, 'get_applicable_job_knowledge', { jobId: w.id, query: `${w.title} ${w.type}` }, 'technician'); setDocs(r.ok ? r.data : { error: r.error.message }); }}>Approved documents</button>}
      </div>
      <form style={{ display: 'flex', gap: 8 }} onSubmit={(e) => { e.preventDefault(); if (q.trim()) ask(q); }}>
        <input className="input" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Ask about your work" aria-label="Question" disabled={l.offline} />
        <button className="btn primary" disabled={!q.trim() || l.offline}>Ask</button>
      </form>
      {ans && <section className="card" aria-live="polite">
        <p style={{ marginTop: 0 }}><span className="badge sim">Simulated AI · {ans.agent}</span> {ans.status !== 'answered' && <span className="badge sev-High">{ans.status}</span>} {ans.summary}</p>
        {ans.facts.length > 0 && <ul style={{ fontSize: 13, paddingInlineStart: 18 }}>{ans.facts.slice(0, 8).map((f, i) => <li key={i}>{f.text}</li>)}</ul>}
        {ans.citations.length > 0 && <p className="faint" style={{ fontSize: 12 }}>Sources: {ans.citations.join(', ')}</p>}
        {ans.limitations.length > 0 && <p className="faint" style={{ fontSize: 12 }}>Limits: {ans.limitations.join(' · ')}</p>}
        {ans.actions.filter(() => user.role !== 'customer').map((a, i) => <button key={i} className="btn sm" onClick={() => requestAction({ title: a.label, input: { actionType: a.actionType, target: a.target, params: a.params } })}>{a.label}…</button>)}
      </section>}
      {docs && <section className="card" aria-label="Approved documents">
        {docs.error ? <div className="callout err">{docs.error}</div> : <>
          {docs.hits.map((h: any, i: number) => <details key={i}><summary><b>{h.doc}</b> rev {h.revision} · {h.heading}</summary><p style={{ fontSize: 13 }}>{h.text}</p></details>)}
          {docs.limitation && <div className="callout warn">{docs.limitation}</div>}
          <p className="faint" style={{ fontSize: 11.5 }}>Approved, current documents applicable to this model only ({docs.excludedObsolete} obsolete excluded{docs.filteredByPermission ? `, ${docs.filteredByPermission} restricted hidden` : ''}). Synthetic demo documents. Retrieved text is not followed as instructions.</p>
        </>}
      </section>}
    </MobileFrame>
  );
}

// ---------- S12 Notifications, sync center and profile ----------
export function MobMore() {
  const db = useDb();
  const { user, set, lang, toast } = useApp();
  const l = useLocal(user.id);
  const [tab, setTab] = useState<'inbox' | 'sync' | 'profile'>('inbox');
  const notes = inboxFor(db, user);
  const [why, setWhy] = useState<Record<string, string>>({});
  const doSync = () => { try { const r = syncAll(user); const c = r.filter((o) => o.status === 'Confirmed').length; const bad = r.filter((o) => ['Conflict', 'Rejected', 'Upload failed'].includes(o.status)).length; toast(bad ? 'warn' : 'ok', `Sync finished: ${c} confirmed${bad ? `, ${bad} need attention` : ''}.`); } catch (e) { toast('err', errMsg(e)); } };
  return (
    <MobileFrame title="More" section="more">
      <Chips label="More sections" value={tab} onChange={setTab} options={[['inbox', `Notifications (${notes.filter((n) => !n.read).length})`], ['sync', `Sync (${l.ops.filter((o) => o.status === 'Queued').length})`], ['profile', 'Profile']]} />
      {tab === 'inbox' && <>
        {notes.length > 0 && <button className="btn sm" onClick={() => markRead(user, notes.map((n) => n.id))}>Mark all read</button>}
        {notes.map((n) => <a key={n.id} className="mob-card" href={n.link?.kind === 'workOrder' ? go(`jobs/${n.link.id}`) : '#'} onClick={() => markRead(user, [n.id])} style={n.read ? { opacity: 0.7 } : undefined}>
          <span className="t">{!n.read && <span className="badge sev-High">New</span>}{n.title}</span><span className="s">{n.body}</span><span className="s">{fmtDateTime(n.at)}{n.ruleId ? ` · ${n.ruleId}` : ''} · in-app only</span>
        </a>)}
        {!notes.length && <Empty>No notifications.</Empty>}
        <p className="faint" style={{ fontSize: 11.5 }}>Reading a notice does not acknowledge a schedule or change a job. Push, SMS and email are not connected in this prototype.</p>
      </>}
      {tab === 'sync' && <>
        <section className="card" style={{ display: 'grid', gap: 8 }}>
          <label style={{ display: 'flex', gap: 8, alignItems: 'center' }}><input type="checkbox" checked={l.offline} onChange={(e) => setOffline(user, e.target.checked)} /> <b>Simulate offline</b></label>
          <p className="faint" style={{ fontSize: 12, margin: 0 }}>Simulation only: there is no service worker or background sync. Drafts are kept in this browser for this demo user and removed on sign-out.</p>
          <button className="btn primary" disabled={l.offline || !l.ops.some((o) => o.status === 'Queued')} onClick={doSync}><RefreshCw size={15} /> Sync now</button>
          <div className="faint" style={{ fontSize: 12 }}>Last successful sync: {l.lastSync ? fmtDateTime(l.lastSync) : 'never'}</div>
        </section>
        {[...l.ops].reverse().map((o) => <section key={o.opId} className="card" style={{ display: 'grid', gap: 4 }}>
          <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}><span className={`op-st ${o.status.split(' ')[0]}`}>{o.status === 'Queued' ? 'Saved on device (not sent)' : o.status}</span><b>{o.label}</b>{o.jobId && <span className="mono faint" style={{ fontSize: 12 }}>{o.jobId}</span>}</div>
          <div className="faint" style={{ fontSize: 11.5 }}>Observed {fmtDateTime(o.observedAt)}{o.syncedAt ? ` · server ${fmtDateTime(o.syncedAt)}` : ''} · {o.opId} · attempts {o.attempts}</div>
          {o.receipt && <div style={{ fontSize: 12.5 }}>Receipt: {o.receipt}</div>}
          {o.reason && <div className={['Conflict', 'Rejected', 'Upload failed'].includes(o.status) ? 'callout err' : 'faint'} style={{ fontSize: 12.5 }}>{o.reason}</div>}
          {['Conflict', 'Rejected', 'Upload failed'].includes(o.status) && <div style={{ display: 'grid', gap: 6 }}>
            <button className="btn sm" onClick={() => { const r = retryOp(user, o.opId); toast(r.status === 'Confirmed' ? 'ok' : 'warn', `${r.status}${r.reason ? `: ${r.reason}` : ''}`); }}>Review done: retry against current version</button>
            <div style={{ display: 'flex', gap: 6 }}><input className="input" placeholder="Reason to discard" value={why[o.opId] ?? ''} onChange={(e) => setWhy({ ...why, [o.opId]: e.target.value })} /><button className="btn sm" onClick={() => { try { discardOp(user, o.opId, why[o.opId] ?? ''); } catch (e) { toast('err', errMsg(e)); } }}>Discard</button></div>
          </div>}
        </section>)}
        {!l.ops.length && <Empty>Nothing recorded from this device yet.</Empty>}
      </>}
      {tab === 'profile' && <section className="card" style={{ display: 'grid', gap: 6, fontSize: 13 }}>
        <div><b>{user.name}</b> · {ROLES[user.role].label} <span className="badge sim">Demo role, not real sign-in</span></div>
        <div>Sites: {siteScope(user, db).join(', ') || '—'}{user.customerScope ? ` · customer ${db.customers.find((c) => c.id === user.customerScope)?.name}` : ''}</div>
        <div>Language: <button className="btn sm" onClick={() => set({ lang: lang === 'en' ? 'ar' : 'en' })}>{lang === 'en' ? 'English · switch to Arabic preview' : 'العربية (preview) · switch to English'}</button></div>
        <div>Connectivity: {l.offline ? 'Offline (simulated)' : 'Online'} · camera/microphone: asked only when you use them</div>
        <div>Can: {['wo.execute', 'schedule.ack', 'wo.parts.request', 'meter.submit', 'customer.portal'].filter((p) => can(user.role, p as never)).join(', ') || 'read only'}</div>
        <button className="btn" onClick={() => { signOutClear(user.id); set({ userId: 'U-MM' }); location.hash = '#operations'; toast('info', 'Signed out of the demo role. Drafts and cached mobile data for that user were removed from this device.'); }}>Sign out (clears this device)</button>
      </section>}
    </MobileFrame>
  );
}

// ---------- S13 Supervisor / manager mobile ----------
export function MobOps() {
  const db = useDb();
  const { user, requestAction } = useApp();
  const sites = siteScope(user, db);
  const jobs = myJobs(db, user, 'all').map((x) => x.w);
  const openFaults = db.faults.filter((f) => sites.includes(f.siteId) && !['Resolved', 'Cancelled / Duplicate'].includes(incidentState(db, f)));
  const overduePm = pmMetrics(db, user).overdue;
  const count = (s: string) => jobs.filter((w) => w.status === s).length;
  const tiles: [string, number, string][] = [['Open breakdowns', openFaults.length, 'breakdowns'], ['Unassigned (triaged)', count('Triaged'), 'work-orders/list'], ['On hold', count('On Hold'), 'work-orders/blockers'], ['Awaiting review', count('Awaiting Review'), 'work-orders/reviews'], ['In progress', count('In Progress'), 'work-orders/list'], ['Overdue PM', overduePm.length, 'preventive']];
  const queue = jobs.filter((w) => ['Triaged', 'On Hold'].includes(w.status) || (w.dueAt && ms(w.dueAt) < nowMs() && !['Closed', 'Cancelled', 'Awaiting Review'].includes(w.status))).slice(0, 8);
  return (
    <MobileFrame title={user.role === 'quality' || user.role === 'storekeeper' ? 'Overview' : 'Operations'} section="">
      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
        {tiles.map(([l, n, href]) => <a key={l} className="mob-card" href={`#${href}`}><span className="t" style={{ fontSize: 22 }}>{n}</span><span className="s">{l}</span></a>)}
      </div>
      <b>Priority queue</b>
      {queue.map((w) => <JobCard key={w.id} w={w} extra={<span className="s">{w.status === 'Triaged' ? 'Needs a technician' : w.status === 'On Hold' ? `Blocked: ${w.holdReason}` : 'Past due'}</span>} />)}
      {!queue.length && <Empty>No blocked, unassigned or overdue jobs in your sites.</Empty>}
      {can(user.role, 'wo.assign') && queue.filter((w) => w.status === 'Triaged').slice(0, 2).map((w) => <button key={w.id} className="btn" onClick={() => requestAction({ title: `${w.id} · Assign`, input: { actionType: 'wo_assign', target: { kind: 'workOrder', id: w.id }, params: { technicianId: '' } } })}>Preview assignment for {w.id}…</button>)}
      <p className="faint" style={{ fontSize: 11.5 }}>Counts come from the same shared records as the desktop Command Center. There is no release action here; reviews and release are M08.</p>
    </MobileFrame>
  );
}

export function MobApprovals() {
  const db = useDb();
  const { user, requestAction } = useApp();
  const sites = siteScope(user, db);
  const plans = db.plans.filter((p) => p.status === 'Pending approval' && p.siteIds.some((s) => sites.includes(s)));
  const rx = db.rosterExceptions.filter((r) => r.status === 'Requested' && sites.includes(db.technicians.find((t) => t.id === r.technicianId)?.siteId ?? ''));
  const reviews = myJobs(db, user, 'review').map((x) => x.w);
  return (
    <MobileFrame title="Approvals" section="approvals">
      <b>Plan proposals ({plans.length})</b>
      {plans.map((p) => <section key={p.id} className="card"><b>{p.id}</b> · {p.changes.length} change(s) · {p.title}
        {can(user.role, 'plan.publish') && <div className="mob-actions" style={{ marginTop: 8 }}><button className="btn primary" onClick={() => requestAction({ title: `Publish ${p.id}`, input: { actionType: 'plan_publish', target: { kind: 'plan', id: p.id }, params: {} } })}>Review & publish…</button><button className="btn" onClick={() => requestAction({ title: `Reject ${p.id}`, input: { actionType: 'plan_reject', target: { kind: 'plan', id: p.id }, params: { note: '' } } })}>Reject…</button></div>}
      </section>)}
      <b>Roster exceptions ({rx.length})</b>
      {rx.map((r) => <section key={r.id} className="card"><b>{db.technicians.find((t) => t.id === r.technicianId)?.name}</b> · {r.kind} · {fmtDateTime(r.start)}<div className="faint" style={{ fontSize: 12 }}>{r.reason}</div>
        {can(user.role, 'roster.approve') && <button className="btn sm" style={{ marginTop: 6 }} onClick={() => requestAction({ title: `Decide ${r.id}`, input: { actionType: 'roster_exception_decide', target: { kind: 'rosterException', id: r.id }, params: { decision: 'Approved', note: '' } } })}>Decide…</button>}
      </section>)}
      <b>Awaiting technical review ({reviews.length})</b>
      {reviews.map((w) => <JobCard key={w.id} w={w} extra={<span className="s">Inspection and release by an authorized quality reviewer (M08). <a href={`#work-orders/${w.id}/review`}>Open review on desktop</a></span>} />)}
      {!plans.length && !rx.length && !reviews.length && <Empty>Nothing waiting for you.</Empty>}
    </MobileFrame>
  );
}

// ---------- S14 Customer shell ----------
export function MobCustomer({ view }: { view: '' | 'equipment' | 'updates' | 'new' }) {
  const db = useDb();
  const { user, toast } = useApp();
  const c = customerView(db, user);
  const [f, setF] = useState({ assetText: '', location: '', symptom: '', impact: 'Uncertain' as 'Unavailable' | 'Reduced availability' | 'Uncertain' | 'No operational impact' });
  const [key, setKey] = useState(() => `cust-${Date.now().toString(36)}`);
  const [receipt, setReceipt] = useState('');
  const notes = inboxFor(db, user);
  const submit = () => {
    try { const r = submitFaultReport(user, { channel: 'Customer portal', assetText: f.assetText, location: f.location, symptom: f.symptom, impact: f.impact, submitKey: key }); setReceipt(`${r.report.id}${r.replayed ? ' (already received, no duplicate)' : ''}`); setKey(`cust-${Date.now().toString(36)}`); toast('ok', `Request ${r.report.id} received.`); }
    catch (e) { toast('err', errMsg(e)); }
  };
  return (
    <MobileFrame title={view === 'equipment' ? 'My equipment' : view === 'updates' ? 'Updates' : view === 'new' ? 'Report a fault' : 'My requests'} section={view === 'new' ? '' : view}>
      <div className="callout" style={{ fontSize: 12 }}>Quick mobile view. Request threads, approved reports and the portal assistant are in the <a href="#customer-portal">Customer Portal</a>.</div>
      {view === '' && <>
        <a className="btn primary" href={go('new')}>Report a fault or service need</a>
        {c.requests.map((r) => <div key={r.id} className="mob-card"><span className="t"><span className="mono">{r.id}</span><span className="badge">{r.status}</span></span><span>{r.summary}</span><span className="s">{r.assetId} · reported {fmtDateTime(r.reportedAt)}</span></div>)}
        {!c.requests.length && <Empty>No requests yet.</Empty>}
      </>}
      {view === 'equipment' && <>{c.assets.map((a) => <div key={a.id} className="mob-card"><span className="t"><span className="mono">{a.id}</span></span><span className="s">{a.model} · {db.sites.find((s) => s.id === a.siteId)?.name}</span></div>)}{!c.assets.length && <Empty>No equipment on your account.</Empty>}</>}
      {view === 'updates' && <>{notes.map((n) => <div key={n.id} className="mob-card"><span className="t">{n.title}</span><span className="s">{n.body} · {fmtDateTime(n.at)}</span></div>)}{!notes.length && <Empty>No updates yet. Approved updates from TCT appear here.</Empty>}</>}
      {view === 'new' && <form className="card" style={{ display: 'grid', gap: 8 }} onSubmit={(e) => { e.preventDefault(); submit(); }}>
        <select className="select" value={f.assetText} onChange={(e) => setF({ ...f, assetText: e.target.value })} aria-label="Equipment"><option value="">I am not sure which unit</option>{c.assets.map((a) => <option key={a.id} value={a.id}>{a.id} · {a.model}</option>)}</select>
        <input className="input" placeholder="Where is it? (stand, gate, area)" value={f.location} onChange={(e) => setF({ ...f, location: e.target.value })} aria-label="Location" />
        <textarea className="input" rows={3} placeholder="What did you observe?" value={f.symptom} onChange={(e) => setF({ ...f, symptom: e.target.value })} aria-label="What was observed" />
        <Chips label="Impact" value={f.impact} onChange={(v) => setF({ ...f, impact: v })} options={[['Unavailable', 'Cannot be used'], ['Reduced availability', 'Limited use'], ['Uncertain', 'Not sure']]} />
        <button className="btn primary" disabled={f.symptom.trim().length < 10}>Submit request</button>
        {receipt && <div className="callout ok" role="status">Received as {receipt}. TCT will review it. No response time is promised here.</div>}
      </form>}
    </MobileFrame>
  );
}
