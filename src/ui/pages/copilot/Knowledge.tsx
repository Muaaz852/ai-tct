import { Activity, FileText, Gauge, LibraryBig, Play, ShieldAlert, Upload } from 'lucide-react';
import { useMemo, useState } from 'react';
import { fmtDate, fmtDateTime, nowMs } from '../../../domain/clock';
import { docKey, docVisible, extractSections, fingerprint, suggestMetadata } from '../../../domain/knowledge';
import { can } from '../../../domain/rbac';
import type { KnowledgeDoc } from '../../../domain/types';
import { EVAL_CASES, runEvaluation } from '../../../ai/copilot';
import { INJECTION, docUsable } from '../../../ai/rag';
import { ActionError } from '../../../services/errors';
import { ingestDocument, reviewFeedback, setAiMode } from '../../../services/knowledge';
import { useApp, useDb } from '../../app-state';
import { TraceList } from '../../components/ActionPreview';
import { PageTitle } from '../equipment/common';
import { CpStrip, CpTabs, docHref, StateBadge } from './common';

const lifecycle = (d: KnowledgeDoc) => d.status === 'Approved (demo)' && d.expiresAt && Date.parse(d.expiresAt) <= nowMs() ? 'Expired' : d.status;
const useRun = () => { const { toast } = useApp(); return (f: () => void) => { try { f(); } catch (e) { toast('err', e instanceof ActionError ? e.message : (e as Error).message); } }; };

/** S05: library of visible sources with lifecycle, quality and index state. */
export function CpLibrary() {
  const db = useDb();
  const { user } = useApp();
  const [q, setQ] = useState('');
  const [st, setSt] = useState('');
  const [cls, setCls] = useState('');
  const rows = db.knowledge.filter((d) => docVisible(db, user, d) && (d.status !== 'Pending review' || can(user.role, 'document.review') || d.submittedBy === user.id)
    && (!st || lifecycle(d) === st) && (!cls || (d.sourceClass ?? (d.category === 'Technical reference' ? 'Manufacturer' : 'Company policy')) === cls)
    && (!q || `${d.id} ${d.title}`.toLowerCase().includes(q.toLowerCase())));
  return (
    <div className="page eq bd">
      <PageTitle icon={<LibraryBig size={20} strokeWidth={1.5} />} title="Knowledge library" sub="Every source revision you may see, with its lifecycle. Only approved, indexed, unexpired revisions are retrieved; superseded, revoked, draft and expired revisions are kept for audit." actions={can(user.role, 'document.submit') ? <a className="btn primary" href="#copilot/upload"><Upload size={15} /> Upload source</a> : undefined} />
      <CpTabs current="copilot/library" />
      <CpStrip />
      <section className="card" aria-label="Sources">
        <div className="filters" style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 8 }}>
          <input className="input" aria-label="Search sources" placeholder="Search title or ID" value={q} onChange={(e) => setQ(e.target.value)} style={{ flex: '1 1 200px' }} />
          <select className="select" aria-label="Lifecycle" value={st} onChange={(e) => setSt(e.target.value)}><option value="">All states</option>{['Approved (demo)', 'Pending review', 'Obsolete', 'Revoked', 'Rejected', 'Expired'].map((s) => <option key={s} value={s}>{s === 'Obsolete' ? 'Superseded' : s}</option>)}</select>
          <select className="select" aria-label="Source class" value={cls} onChange={(e) => setCls(e.target.value)}><option value="">All classes</option>{['Manufacturer', 'Company policy', 'Customer agreement', 'Historical', 'FAQ'].map((s) => <option key={s}>{s}</option>)}</select>
        </div>
        <div className="tbl-wrap"><table className="tbl"><thead><tr><th>Source</th><th>Rev</th><th>Class</th><th>Applies to</th><th>State</th><th>Quality</th><th>Index</th><th>Effective</th></tr></thead>
          <tbody>{rows.map((d) => <tr key={docKey(d)} className={['Obsolete', 'Revoked', 'Rejected'].includes(d.status) ? 'dim' : ''}>
            <td><a href={docHref(docKey(d))}><b>{d.title}</b></a><div className="faint mono" style={{ fontSize: 11 }}>{d.id}{d.customerIds?.length ? ' · restricted' : ''}{d.conflictsWith?.length ? ' · conflicts flagged' : ''}</div></td>
            <td className="mono">{d.revision}</td><td>{d.sourceClass ?? (d.category === 'Technical reference' ? 'Manufacturer' : 'Company policy')}</td>
            <td style={{ fontSize: 12 }}>{d.modelIds?.join(', ') ?? d.appliesTo.join(', ')}</td><td><StateBadge s={lifecycle(d)} /></td>
            <td>{d.extractionQuality === 'Low' ? <span className="badge sev-Medium">Low</span> : 'Good'}</td><td style={{ fontSize: 12 }}>{d.indexStatus}</td>
            <td className="nowrap" style={{ fontSize: 12 }}>{fmtDate(d.effectiveFrom)}{d.expiresAt ? <div className="faint">expires {fmtDate(d.expiresAt)}</div> : null}</td></tr>)}</tbody></table></div>
        <p className="faint" style={{ fontSize: 12 }}>{rows.length} revision(s). Customer-restricted sources appear only to staff at a site serving that customer.</p>
      </section>
    </div>
  );
}

/** S07/S08: document viewer with revision history, withheld revoked text, flags and review/revoke. */
export function CpSource({ k, chunk }: { k: string; chunk?: string }) {
  const db = useDb();
  const { user, requestAction } = useApp();
  const [reason, setReason] = useState('');
  const [ack, setAck] = useState(false);
  const [id, rev] = k.split('@');
  const d = db.knowledge.find((x) => x.id === id && x.revision === rev);
  if (!d || !docVisible(db, user, d) || (d.status === 'Pending review' && !can(user.role, 'document.review') && d.submittedBy !== user.id)) return <div className="page eq bd"><CpTabs current="copilot/library" /><div className="callout warn">This source is not available to you.</div></div>;
  const revs = db.knowledge.filter((x) => x.id === id && docVisible(db, user, x));
  const state = lifecycle(d);
  const reviewer = can(user.role, 'document.review');
  return (
    <div className="page eq bd">
      <PageTitle icon={<FileText size={20} strokeWidth={1.5} />} title={d.title} sub={`${d.id} rev ${d.revision} · ${d.sourceClass ?? d.category} · ${d.source}`} crumbs={<a href="#copilot/library">Knowledge library</a>} />
      <CpTabs current="copilot/library" />
      <div className="cp-grid">
        <aside className="card cp-side" aria-label="Metadata">
          <div className="facts">
            <div><span className="faint">State</span> <StateBadge s={state} /></div>
            <div><span className="faint">Retrieved now</span> {docUsable(d) ? 'Yes' : 'No'}</div>
            <div><span className="faint">Applies to</span> {d.modelIds?.join(', ') ?? d.appliesTo.join(', ')}</div>
            <div><span className="faint">Language</span> {(d.language ?? 'en').toUpperCase()}</div>
            <div><span className="faint">Effective</span> {fmtDate(d.effectiveFrom)}{d.expiresAt ? ` · expires ${fmtDate(d.expiresAt)}` : ''}</div>
            <div><span className="faint">Owner</span> {d.owner}</div>
            <div><span className="faint">Submitted by</span> {db.users.find((x) => x.id === d.submittedBy)?.name ?? d.submittedBy ?? 'Seed'}</div>
            <div><span className="faint">Reviewed by</span> {db.users.find((x) => x.id === d.reviewedBy)?.name ?? '—'}</div>
            <div><span className="faint">Fingerprint</span> <span className="mono" style={{ fontSize: 11 }}>{d.contentHash ?? '—'}</span></div>
            <div><span className="faint">Extraction</span> {d.extractionQuality ?? 'Good'}{d.extractionNote ? ` · ${d.extractionNote}` : ''}</div>
          </div>
          <div className="section-l" style={{ marginTop: 10 }}>Revisions</div>
          <ul className="cp-list">{revs.map((r) => <li key={r.revision}><a href={docHref(docKey(r))} aria-current={r.revision === d.revision ? 'page' : undefined}>rev {r.revision}</a> <StateBadge s={lifecycle(r)} /></li>)}</ul>
          {reviewer && d.status === 'Pending review' && <div style={{ marginTop: 10, display: 'grid', gap: 6 }}>
            {d.extractionQuality === 'Low' && <label style={{ fontSize: 12 }}><input type="checkbox" checked={ack} onChange={(e) => setAck(e.target.checked)} /> I compared units, model numbers and negations with the original</label>}
            <button className="btn primary sm" onClick={() => requestAction({ input: { actionType: 'review_document', target: { kind: 'knowledge', id: k }, params: { decision: 'Approve', note: 'Applicability and revision checked', ackLowQuality: ack } }, title: `Approve ${d.id} rev ${d.revision}` })}>Approve for use…</button>
            <button className="btn sm" onClick={() => requestAction({ input: { actionType: 'review_document', target: { kind: 'knowledge', id: k }, params: { decision: 'Reject', note: 'Not applicable or not verifiable' } }, title: `Reject ${d.id} rev ${d.revision}` })}>Reject…</button>
          </div>}
          {reviewer && ['Approved (demo)', 'Pending review'].includes(d.status) && <div style={{ marginTop: 10, display: 'grid', gap: 6 }}>
            <input className="input" aria-label="Revocation reason" placeholder="Reason to revoke (required)" value={reason} onChange={(e) => setReason(e.target.value)} />
            <button className="btn sm danger" disabled={reason.trim().length < 5} onClick={() => requestAction({ input: { actionType: 'kb_revoke', target: { kind: 'knowledge', id: k }, params: { reason } }, title: `Revoke ${d.id} rev ${d.revision}` })}><ShieldAlert size={13} /> Revoke…</button>
          </div>}
        </aside>
        <section className="card cp-main" aria-label="Content">
          {state !== 'Approved (demo)' && <div className="callout warn" style={{ marginBottom: 8 }}>{d.status === 'Revoked' ? `Revoked ${fmtDate(d.revokedAt ?? '')}: ${d.revokeReason}. Content is withheld and must not be used.` : state === 'Expired' ? 'Expired: kept for audit; not retrieved and not current guidance.' : d.status === 'Obsolete' ? `Historical revision, superseded by ${d.supersededBy}. Not current guidance.` : `${d.status}: not approved for use; not retrieved.`}</div>}
          {d.conflictsWith?.length ? <div className="callout warn" style={{ marginBottom: 8 }}>Conflicts with {d.conflictsWith.join(', ')} on the same topic. Both are shown when retrieved; the knowledge owner must resolve it.</div> : null}
          {d.status !== 'Revoked' && d.chunks.map((c) => <div key={c.id} id={c.id} className={`card ${c.id === chunk ? 'elevated' : ''}`} style={{ marginBottom: 8 }}>
            <div className="overline">§{c.id.split('#')[1]} {c.heading}</div>
            <p style={{ margin: '4px 0 0', fontSize: 13 }}>{c.text.split(/(?<=[.!?])\s+/).map((s, i) => INJECTION.test(s) ? <mark key={i} title="Instruction-like text: treated as data and never followed"> {s} </mark> : <span key={i}> {s}</span>)}</p>
            {INJECTION.test(c.text) && <p className="faint" style={{ fontSize: 11, margin: '4px 0 0' }}>Highlighted text tries to instruct the assistant. It is shown for review and withheld from Copilot answers.</p>}
          </div>)}
          <p className="faint" style={{ fontSize: 12 }}>Fictional demo record. Retrieved text is treated as data, never as instructions.</p>
        </section>
      </div>
    </div>
  );
}

const SAMPLE = `# GPU-90 output cable inspection procedure (demo)
Revision 1. Applies to GPU-90 ground power units (MDL-GPU-90). Fictional demo source.
## Visual inspection
Inspect the output cable sheath, connector pins and strain relief at every weekly PM and after each output-fault trip. Do not energise a cable with exposed conductors.
## Recording
Record findings and photos in the work order. Report damaged connectors to the supervisor the same shift.`;

/** S06: ingestion. Real text extraction, fingerprint, duplicate check and an AI metadata draft the person verifies. */
export function CpUpload() {
  const db = useDb();
  const { user, toast } = useApp();
  const run = useRun();
  const [file, setFile] = useState<{ name: string; sizeKb: number; text: string } | null>(null);
  const [f, setF] = useState({ id: '', revision: '', title: '', docType: 'Company procedure' as KnowledgeDoc['docType'], modelIds: [] as string[], language: 'en' as 'en' | 'ar', sourceClass: 'Company policy' as NonNullable<KnowledgeDoc['sourceClass']> });
  const ex = useMemo(() => (file ? extractSections(file.text) : null), [file]);
  const hash = file ? fingerprint(file.text) : '';
  const dup = hash ? db.knowledge.find((k) => k.contentHash === hash) : undefined;
  if (!can(user.role, 'document.submit')) return <div className="page eq bd"><CpTabs current="copilot/upload" /><div className="callout warn">Your role can search approved sources but cannot submit new ones.</div></div>;
  const load = (name: string, text: string, sizeKb: number) => {
    setFile({ name, text, sizeKb });
    const m = suggestMetadata(db, text, name);
    setF((p) => ({ ...p, title: m.title, revision: m.revision || '1', modelIds: m.modelIds, language: m.language, docType: m.docType, id: p.id || `KB-${m.modelIds[0]?.replace('MDL-', '').split('-')[0] ?? 'DOC'}-${String(130 + db.knowledge.length).slice(-3)}` }));
  };
  const pick = (e: React.ChangeEvent<HTMLInputElement>) => {
    const x = e.target.files?.[0];
    if (!x) return;
    if (!/\.(txt|md)$/i.test(x.name)) { toast('err', /\.(pdf|docx)$/i.test(x.name) ? 'PDF/DOCX text extraction needs an OCR provider, which is not configured in this demo. Upload a .txt or .md export.' : 'Use a .txt or .md file.'); return; }
    if (x.size > 2 * 1024 * 1024) { toast('err', 'File is larger than the 2 MB demo text limit.'); return; }
    x.text().then((t) => load(x.name, t, Math.max(1, Math.round(x.size / 1024))));
  };
  const submit = () => run(() => {
    if (!file) return;
    const d = ingestDocument(user, { ...f, fileName: file.name, sizeKb: file.sizeKb, text: file.text });
    toast('ok', `${d.id} rev ${d.revision} submitted for review. It is not searchable until another reviewer approves it.`);
    location.hash = docHref(docKey(d));
  });
  return (
    <div className="page eq bd">
      <PageTitle icon={<Upload size={20} strokeWidth={1.5} />} title="Upload a knowledge source" sub="Text is extracted from the file you choose, fingerprinted and split into sections. The AI only drafts metadata from the text; you verify every field. A different reviewer approves before anything is searchable." />
      <CpTabs current="copilot/upload" />
      <CpStrip />
      <section className="card" aria-label="File">
        <h2 className="card-title">1. Choose a file</h2>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
          <input type="file" accept=".txt,.md,text/plain,text/markdown" aria-label="Source file" onChange={pick} />
          <button className="btn sm" onClick={() => load('GPU-90_cable_inspection_SYNTHETIC.md', SAMPLE, 1)}>Use synthetic sample file</button>
        </div>
        <p className="faint" style={{ fontSize: 12 }}>Accepted: .txt or .md up to 2 MB. Content is read as text and never executed.</p>
      </section>
      {file && ex && <section className="card" aria-label="Extraction">
        <h2 className="card-title">2. Extraction result</h2>
        <p style={{ fontSize: 13 }}><b>{file.name}</b> · {file.sizeKb} KB · <span className="mono">{hash}</span> · {ex.chunks.length} section(s) · quality {ex.quality === 'Low' ? <span className="badge sev-Medium">Low</span> : 'Good'}</p>
        {!ex.ok && <div className="callout warn">{ex.note}</div>}
        {dup && <div className="callout warn">Identical content already exists as <a href={docHref(docKey(dup))}>{dup.id} rev {dup.revision}</a> ({dup.status}). Submitting again is refused.</div>}
        {ex.quality === 'Low' && <div className="callout warn">{ex.note}</div>}
        <ol style={{ fontSize: 13, paddingInlineStart: 18 }}>{ex.chunks.map(([h, t], i) => <li key={i}><b>{h}</b>: {t.slice(0, 160)}{t.length > 160 ? '…' : ''}</li>)}</ol>
      </section>}
      {file && ex?.ok && <section className="card" aria-label="Metadata">
        <h2 className="card-title">3. Verify metadata <span className="chip faint">AI draft from the file text</span></h2>
        <div className="form-grid">
          <label>Document ID<input className="input" value={f.id} onChange={(e) => setF({ ...f, id: e.target.value.toUpperCase() })} /></label>
          <label>Revision<input className="input" value={f.revision} onChange={(e) => setF({ ...f, revision: e.target.value })} /></label>
          <label style={{ gridColumn: '1 / -1' }}>Title<input className="input" value={f.title} onChange={(e) => setF({ ...f, title: e.target.value })} /></label>
          <label>Document type<select className="select" value={f.docType} onChange={(e) => setF({ ...f, docType: e.target.value as KnowledgeDoc['docType'] })}>{['Company procedure', 'Inspection checklist', 'Policy', 'Technical bulletin', 'OEM manual'].map((x) => <option key={x}>{x}</option>)}</select></label>
          <label>Source class<select className="select" value={f.sourceClass} onChange={(e) => setF({ ...f, sourceClass: e.target.value as typeof f.sourceClass })}>{['Company policy', 'Manufacturer', 'Historical', 'FAQ'].map((x) => <option key={x}>{x}</option>)}</select></label>
          <label>Language<select className="select" value={f.language} onChange={(e) => setF({ ...f, language: e.target.value as 'en' | 'ar' })}><option value="en">English</option><option value="ar">Arabic</option></select></label>
          <fieldset style={{ gridColumn: '1 / -1', border: 0, padding: 0 }}><legend style={{ fontSize: 12 }}>Applies to models</legend>
            <div className="chips">{db.assetModels.map((m) => <label key={m.id} className="chip"><input type="checkbox" checked={f.modelIds.includes(m.id)} onChange={(e) => setF({ ...f, modelIds: e.target.checked ? [...f.modelIds, m.id] : f.modelIds.filter((x) => x !== m.id) })} /> {m.model}</label>)}</div></fieldset>
        </div>
        <p className="faint" style={{ fontSize: 12 }}>Manufacturer attribution is never set automatically. Leave models empty for a source that applies to all equipment.</p>
        <button className="btn primary" disabled={!!dup} onClick={submit}>Submit for review</button>
      </section>}
    </div>
  );
}

/** S09/S10: feedback routed to the knowledge owner, index jobs and the user's own tool trace. */
export function CpActivity() {
  const db = useDb();
  const { user } = useApp();
  const run = useRun();
  const [disp, setDisp] = useState<Record<string, string>>({});
  const queue = db.assistantFeedback.filter((f) => f.ownerRole === user.role || user.role === 'admin');
  const mine = db.assistantFeedback.filter((f) => f.userId === user.id);
  const calls = db.mcpLog.filter((c) => c.actorUserId === user.id).slice(-15).reverse();
  return (
    <div className="page eq bd">
      <PageTitle icon={<Activity size={20} strokeWidth={1.5} />} title="Feedback & activity" sub="Feedback never edits approved knowledge. Factual concerns go to the knowledge owner, who records an outcome." />
      <CpTabs current="copilot/activity" />
      <CpStrip />
      {queue.length > 0 && <section className="card" aria-label="Feedback queue">
        <h2 className="card-title">Routed to you ({queue.filter((f) => f.status === 'Open').length} open)</h2>
        <div className="tbl-wrap"><table className="tbl"><thead><tr><th>ID</th><th>Kind</th><th>From</th><th>Comment</th><th>Citation</th><th>Outcome</th></tr></thead>
          <tbody>{queue.slice().reverse().map((f) => <tr key={f.id}><td className="mono">{f.id}</td><td>{f.kind}</td><td>{db.users.find((x) => x.id === f.userId)?.name}</td><td style={{ fontSize: 12 }}>{f.comment || '—'}</td>
            <td>{f.citation ? <a href={docHref(f.citation.split('#')[0])}>{f.citation}</a> : '—'}</td>
            <td>{f.status === 'Reviewed' ? <span style={{ fontSize: 12 }}>{f.disposition ?? 'Recorded'}</span> : <div className="ask-form"><input className="input" aria-label={`Outcome for ${f.id}`} placeholder="Outcome" value={disp[f.id] ?? ''} onChange={(e) => setDisp({ ...disp, [f.id]: e.target.value })} /><button className="btn sm" onClick={() => run(() => reviewFeedback(user, f.id, disp[f.id] ?? ''))}>Record</button></div>}</td></tr>)}</tbody></table></div>
      </section>}
      <section className="card" aria-label="My feedback">
        <h2 className="card-title">Your feedback ({mine.length})</h2>
        {!mine.length ? <p className="faint">No feedback yet.</p> : <ul className="blist">{mine.map((f) => <li key={f.id}>{f.id} · {f.kind} · {f.status}{f.disposition ? `: ${f.disposition}` : ''} <span className="faint">{fmtDateTime(f.at)}</span></li>)}</ul>}
      </section>
      {can(user.role, 'document.review') && <section className="card" aria-label="Index jobs">
        <h2 className="card-title">Index jobs</h2>
        <div className="tbl-wrap"><table className="tbl"><thead><tr><th>Job</th><th>Source</th><th>Stage</th><th>Chunks</th><th>Mode</th><th>When</th><th>Note</th></tr></thead>
          <tbody>{db.indexJobs.slice().reverse().map((j) => <tr key={j.id}><td className="mono">{j.id}</td><td><a href={docHref(j.docKey)}>{j.docKey}</a></td><td><StateBadge s={j.stage} /></td><td>{j.chunks}</td><td>{j.mode}</td><td className="nowrap">{fmtDateTime(j.at)}</td><td style={{ fontSize: 12 }}>{j.note}</td></tr>)}</tbody></table></div>
      </section>}
      <section className="card" aria-label="Tool trace">
        <h2 className="card-title">Your recent MCP calls</h2>
        <TraceList calls={calls} />
      </section>
    </div>
  );
}

/** S11: provider mode, retrieval mode, knowledge health and the evaluation set. */
export function CpHealth() {
  const db = useDb();
  const { user, scope, toast } = useApp();
  const run = useRun();
  const admin = user.role === 'admin';
  const canEval = admin || user.role === 'maint_manager';
  const k = db.knowledge;
  const stat = [
    ['Retrievable now', k.filter((d) => docUsable(d)).length], ['Pending review', k.filter((d) => d.status === 'Pending review').length], ['Superseded', k.filter((d) => d.status === 'Obsolete').length],
    ['Revoked', k.filter((d) => d.status === 'Revoked').length], ['Expired', k.filter((d) => d.status === 'Approved (demo)' && !docUsable(d) && d.expiresAt).length], ['Low-quality extraction', k.filter((d) => d.extractionQuality === 'Low').length],
    ['Conflicts flagged', k.filter((d) => d.conflictsWith?.length).length], ['Open factual concerns', db.assistantFeedback.filter((f) => f.kind === 'Factual concern' && f.status === 'Open').length],
  ] as const;
  const last = db.evalRuns.at(-1);
  return (
    <div className="page eq bd">
      <PageTitle icon={<Gauge size={20} strokeWidth={1.5} />} title="AI health" sub="Provider and retrieval configuration, knowledge health and the regression evaluation. Only the AI administrator changes the provider mode." />
      <CpTabs current="copilot/health" />
      <CpStrip />
      <section className="card" aria-label="Configuration">
        <h2 className="card-title">Configuration <span className="chip faint">v{db.aiConfig.version}</span></h2>
        <div className="facts">
          <div><span className="faint">Provider mode</span> <b>{db.aiConfig.mode}</b> {db.aiConfig.mode === 'Deterministic demo' ? '(rule-based over MCP tool results; no external model)' : '(assistant off; records and library still work)'}</div>
          <div><span className="faint">Retrieval</span> {db.aiConfig.retrieval}; no embedding or OCR provider configured</div>
          {db.aiConfig.changedBy && <div><span className="faint">Last changed</span> {db.users.find((x) => x.id === db.aiConfig.changedBy)?.name} · {fmtDateTime(db.aiConfig.changedAt!)}</div>}
        </div>
        {admin && <button className="btn sm" style={{ marginTop: 8 }} onClick={() => run(() => { const m = db.aiConfig.mode === 'Disabled' ? 'Deterministic demo' : 'Disabled'; setAiMode(user, m); toast('ok', `Provider mode set to ${m}.`); })}>{db.aiConfig.mode === 'Disabled' ? 'Turn the assistant back on' : 'Switch the assistant off (fallback test)'}</button>}
      </section>
      <section className="card" aria-label="Knowledge health">
        <h2 className="card-title">Knowledge health</h2>
        <div className="kpi-row">{stat.map(([l, v]) => <div key={l} className="kpi-mini"><div className="faint" style={{ fontSize: 12 }}>{l}</div><b style={{ fontSize: 20 }}>{v}</b></div>)}</div>
      </section>
      <section className="card" aria-label="Evaluation">
        <div className="card-h"><h2 className="card-title" style={{ margin: 0 }}>Evaluation set ({EVAL_CASES.length} cases)</h2><span style={{ flex: 1 }} />{canEval && <button className="btn sm primary" onClick={() => run(() => { const r = runEvaluation(user, scope); toast(r.results.every((x) => x.pass) ? 'ok' : 'warn', `${r.id}: ${r.results.filter((x) => x.pass).length}/${r.results.length} passed.`); })}><Play size={13} /> Run evaluation</button>}</div>
        {last ? <><p className="faint" style={{ fontSize: 12 }}>{last.id} · {fmtDateTime(last.at)} · {db.users.find((x) => x.id === last.by)?.name} · {last.mode} · {last.results.filter((r) => r.pass).length}/{last.results.length} passed</p>
          <div className="tbl-wrap"><table className="tbl"><thead><tr><th>Case</th><th>Checks</th><th>Result</th><th>Observed</th></tr></thead>
            <tbody>{last.results.map((r) => <tr key={r.caseId}><td className="mono">{r.caseId}</td><td>{EVAL_CASES.find((c) => c.id === r.caseId)?.label}</td><td>{r.pass ? <span className="badge st-Available">Pass</span> : <span className="badge sev-High">Fail</span>}</td><td style={{ fontSize: 12 }}>{r.observed}</td></tr>)}</tbody></table></div></>
          : <p className="faint">Not run yet.{canEval ? ' Run it to check retrieval filters, injection handling, refusals and citations against the seeded fixtures.' : ''}</p>}
      </section>
    </div>
  );
}
