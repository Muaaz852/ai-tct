import { Boxes, CheckCircle2, FileText, Lock, Upload, XCircle } from 'lucide-react';
import { useMemo, useState } from 'react';
import { fmtDate, fmtDateTime } from '../../../domain/clock';
import { can } from '../../../domain/rbac';
import type { KnowledgeDoc } from '../../../domain/types';
import { ActionError, ERROR_LABEL } from '../../../services/errors';
import { submitDocumentForReview, uploadFixture } from '../../../services/equipment';
import { useApp, useDb } from '../../app-state';
import { CiteChip, Empty, PendingTag, SimTag } from '../../components/primitives';
import { EqTabs, ModeStrip, PageTitle, typeName } from './common';

// ---------------- S04: asset types & models ----------------
export function ModelsPage() {
  const db = useDb();
  const [sel, setSel] = useState(db.assetModels[0].id);
  const m = db.assetModels.find((x) => x.id === sel)!;
  const linked = db.assets.filter((a) => a.modelId === m.id && a.lifecycle !== 'Retired');
  return (
    <div className="page eq">
      <PageTitle icon={<Boxes size={20} strokeWidth={1.5} />} title="Asset types & models" sub="Model-level configuration: power type, meters, PM template and approved document references. Nothing here is a repair instruction." />
      <EqTabs current="equipment/models" />
      <section className="kpis eq-kpis">
        {db.equipmentTypes.map((t) => { const n = db.assets.filter((a) => a.typeId === t.id && a.lifecycle === 'Active').length; return <div key={t.id} className="kpi static"><div className="k-label">{t.name}</div><div className="k-val">{n}</div><div className="k-sub">{db.assetModels.filter((x) => x.categoryId === t.id).length} model(s)</div></div>; })}
      </section>
      <div className="reg-layout">
        <section className="card">
          <div className="tbl-wrap"><table className="tbl"><thead><tr><th>Model</th><th>Category</th><th>Power</th><th>Meters</th><th>PM template</th><th>Documents</th><th className="num">Assets</th><th>Status</th></tr></thead>
            <tbody>{db.assetModels.map((x) => <tr key={x.id} className={`click ${x.id === sel ? 'sel' : ''}`} onClick={() => setSel(x.id)}><td><b>{x.model}</b><div className="faint mono" style={{ fontSize: 11 }}>{x.id} · v{x.version}</div></td><td>{typeName(db, x.categoryId)}</td><td>{x.powerType}</td><td style={{ fontSize: 12 }}>{x.meters.length ? x.meters.map((mm) => mm.unit ? `${mm.label} (${mm.unit})` : mm.label).join(', ') : <span className="txt-bad">Not configured</span>}</td><td style={{ fontSize: 12 }}>{x.pmPolicyId ?? <span className="faint">None</span>}</td><td>{x.docIds.length || <span className="faint">None</span>}</td><td className="num">{db.assets.filter((a) => a.modelId === x.id && a.lifecycle === 'Active').length}</td><td><span className={`badge ${x.status === 'Approved' ? 'tel-ok' : 'sev-Medium'}`}>{x.status}</span></td></tr>)}</tbody></table></div>
        </section>
        <aside className="card">
          <div className="card-h"><h2>{m.model}</h2><span className="chip">{m.powerType}</span></div>
          {m.note && <div className="callout">{m.note}</div>}
          <div className="section-l">Meter definitions</div>
          {m.meters.length ? <ul className="blist">{m.meters.map((mm) => <li key={mm.id}><b>{mm.label}</b> · {mm.unit ?? 'no unit'} · {mm.source}{mm.maxRatePerHour ? ` · plausibility ≤ ${mm.maxRatePerHour} ${mm.unit}/h` : ''}{mm.primary ? ' · primary' : ''}</li>)}</ul> : <Empty>No meters confirmed. Units and intervals are not inferred from the category.</Empty>}
          <div className="section-l">Approved references</div>
          {m.docIds.length ? <ul className="blist">{m.docIds.map((id) => { const d = db.knowledge.find((k) => k.id === id && k.status === 'Approved (demo)'); return <li key={id}>{id} {d ? `rev ${d.revision} · ${d.title}` : '(no approved revision)'}{d?.assetIds ? ' · asset-specific' : ''}</li>; })}</ul> : <Empty>No approved document linked.</Empty>}
          <div className="section-l">Allowed attributes</div>
          <div className="chips">{m.attributes.map((x) => <span key={x} className="chip">{x}</span>)}{!m.attributes.length && <span className="faint">None defined</span>}</div>
          <div className="section-l">Linked assets ({linked.length})</div>
          <div className="chips">{linked.map((a) => <a key={a.id} className="chip ref" href={`#equipment/${a.id}`}>{a.id}</a>)}{!linked.length && <span className="faint">None</span>}</div>
          <div className="callout"><Lock size={14} /> Changing an approved template or model association needs authorized review and versioning because it affects {linked.length} asset(s) and their schedules. Historical records and existing jobs are never rewritten. <PendingTag module="M04" /></div>
          <button className="btn" disabled title="Versioned model change review arrives with M04">Propose model change</button>
        </aside>
      </div>
    </div>
  );
}

// ---------------- S06: documents & knowledge ----------------
export function DocumentsPage() {
  const db = useDb();
  const { user, requestAction, openDrawer } = useApp();
  const [q, setQ] = useState('');
  const [type, setType] = useState('');
  const [status, setStatus] = useState('');
  const [model, setModel] = useState('');
  const [upload, setUpload] = useState<'' | 'form' | 'done'>('');
  const [err, setErr] = useState<ActionError | null>(null);
  const fx = uploadFixture();
  const visible = db.knowledge.filter((k) => k.audience.includes(user.role));
  const rows = useMemo(() => visible.filter((k) => (!type || k.docType === type) && (!status || k.status === status) && (!model || k.modelIds?.includes(model)) && (!q || `${k.id} ${k.title} ${k.docType}`.toLowerCase().includes(q.toLowerCase())))
    .sort((a, b) => a.id.localeCompare(b.id) || b.revision.localeCompare(a.revision)), [visible, q, type, status, model]);
  const pending = visible.filter((k) => k.status === 'Pending review');
  const st = (k: KnowledgeDoc) => (k.status === 'Approved (demo)' ? 'Approved for use' : k.status === 'Obsolete' ? 'Superseded' : k.status);
  const doUpload = () => {
    try { submitDocumentForReview(user, { ...fx, chunks: fx.chunks }); setUpload('done'); setErr(null); }
    catch (e) { setErr(e instanceof ActionError ? e : new ActionError('validation', String(e))); }
  };
  return (
    <div className="page eq">
      <PageTitle icon={<FileText size={20} strokeWidth={1.5} />} title="Documents & knowledge" sub="Approved, applicable, current revisions are the only sources the assistant may cite. Older revisions stay for audit."
        actions={can(user.role, 'document.submit') ? <button className="btn primary" onClick={() => { setUpload('form'); setErr(null); }}><Upload size={15} />Upload document</button> : undefined} />
      <EqTabs current="equipment/documents" counts={{ 'equipment/documents': pending.length || undefined }} />
      <ModeStrip />
      {upload && (
        <section className="card ai-card">
          <div className="card-h"><Upload size={16} /><h2>Upload a document revision</h2><SimTag>Synthetic file · simulated extraction</SimTag></div>
          {upload === 'form' ? <>
            <p className="muted" style={{ margin: 0 }}>Demo upload uses a prepared synthetic file. Production checks file type, size and malware, previews safely and never executes embedded content.</p>
            <div className="facts">
              <div className="fact"><div className="f-l">File</div><div className="f-v mono">{fx.fileName} · {fx.sizeKb} KB · PDF</div></div>
              <div className="fact"><div className="f-l">AI-suggested metadata</div><div className="f-v">Title “{fx.extracted.title}”, revision {fx.extracted.revision}, model {fx.extracted.model}, effective {fx.extracted.effective}</div></div>
              <div className="fact"><div className="f-l">Applicability</div><div className="f-v">{fx.modelIds.join(', ')} (review before approval)</div></div>
              <div className="fact"><div className="f-l">Revision check</div><div className="f-v">{(() => { const c = db.knowledge.find((k) => k.id === fx.id && k.status === 'Approved (demo)'); return c ? `Would supersede ${fx.id} rev ${c.revision} after approval` : 'New document'; })()}</div></div>
            </div>
            {err && <div className="callout err" role="alert"><XCircle size={14} /> <b>{ERROR_LABEL[err.code]}</b> {err.message}</div>}
            <div className="card-h"><span className="sp"><button className="btn" onClick={() => setUpload('')}>Cancel</button><button className="btn primary" onClick={doUpload}>Submit for review</button></span></div>
          </> : <div className="callout ok"><CheckCircle2 size={14} /> Submitted as <b>Pending review</b>. It is not indexed and the assistant cannot use it until an authorized reviewer approves it. <button className="linkbtn" onClick={() => setUpload('')}>Close</button></div>}
        </section>
      )}
      {pending.length > 0 && (
        <section className="card"><div className="card-h"><h2>Review queue</h2><span className="badge sev-Medium">{pending.length}</span></div>
          <div className="tbl-wrap"><table className="tbl"><thead><tr><th>Document</th><th>Revision</th><th>Applicability</th><th>Submitted by</th><th /></tr></thead>
            <tbody>{pending.map((k) => <tr key={`${k.id}@${k.revision}`}><td><b>{k.title}</b><div className="faint mono" style={{ fontSize: 11 }}>{k.id} · {k.fileRef}</div></td><td className="mono">rev {k.revision}</td><td>{k.modelIds?.join(', ') ?? k.assetIds?.join(', ') ?? <span className="txt-bad">Not stated</span>}</td><td>{db.users.find((u) => u.id === k.submittedBy)?.name ?? '—'}</td>
              <td className="nowrap">{can(user.role, 'document.review') ? <><button className="btn sm" onClick={() => requestAction({ input: { actionType: 'review_document', target: { kind: 'knowledge', id: `${k.id}@${k.revision}` }, params: { decision: 'Approve', note: 'Applicability and revision checked' } }, title: `${k.id} rev ${k.revision}` })}>Approve…</button> <button className="btn sm ghost" onClick={() => requestAction({ input: { actionType: 'review_document', target: { kind: 'knowledge', id: `${k.id}@${k.revision}` }, params: { decision: 'Reject', note: '' } }, title: `${k.id} rev ${k.revision}` })}>Reject…</button></> : <span className="faint">Maintenance Manager or Quality reviews</span>}</td></tr>)}</tbody></table></div>
        </section>
      )}
      <section className="card">
        <div className="reg-search">
          <input className="input" placeholder="Search title or ID" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search documents" />
          <select className="select" aria-label="Type" value={type} onChange={(e) => setType(e.target.value)}><option value="">All types</option>{['OEM manual', 'Technical bulletin', 'Company procedure', 'Inspection checklist', 'Warranty document', 'Policy'].map((t) => <option key={t}>{t}</option>)}</select>
          <select className="select" aria-label="Status" value={status} onChange={(e) => setStatus(e.target.value)}><option value="">All statuses</option>{[['Approved (demo)', 'Approved for use'], ['Pending review', 'Pending review'], ['Obsolete', 'Superseded'], ['Rejected', 'Rejected']].map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select>
          <select className="select" aria-label="Model" value={model} onChange={(e) => setModel(e.target.value)}><option value="">All models</option>{db.assetModels.map((m) => <option key={m.id} value={m.id}>{m.model}</option>)}</select>
        </div>
        {rows.length ? <div className="tbl-wrap"><table className="tbl"><thead><tr><th>Document</th><th>Type</th><th>Revision</th><th>Applicability</th><th>Language</th><th>Effective</th><th>Status</th><th>Index</th><th>Sections</th></tr></thead>
          <tbody>{rows.map((k) => <tr key={`${k.id}@${k.revision}`} className={k.status === 'Obsolete' || k.status === 'Rejected' ? 'dim' : ''}><td><b>{k.title}</b><div className="faint mono" style={{ fontSize: 11 }}>{k.id} · {k.owner}</div></td><td>{k.docType}</td><td className="mono">rev {k.revision}</td><td style={{ fontSize: 12 }}>{k.assetIds ? `Asset ${k.assetIds.join(', ')}` : k.modelIds ? k.modelIds.join(', ') : k.appliesTo.join(', ')}</td><td>{k.language?.toUpperCase()}</td><td className="nowrap">{fmtDate(k.effectiveFrom)}{k.expiresAt ? <div className="faint" style={{ fontSize: 11 }}>expires {fmtDate(k.expiresAt)}</div> : null}</td>
            <td><span className={`badge ${k.status === 'Approved (demo)' ? 'tel-ok' : k.status === 'Pending review' ? 'sev-Medium' : k.status === 'Rejected' ? 'sev-High' : 'tel-na'}`}>{st(k)}</span>{k.reviewNote && <div className="faint" style={{ fontSize: 11 }}>{k.reviewNote}</div>}{k.supersededBy && <div className="faint" style={{ fontSize: 11 }}>by {k.supersededBy}</div>}</td><td style={{ fontSize: 12 }}>{k.indexStatus}</td>
            <td>{k.status === 'Approved (demo)' ? k.chunks.slice(0, 3).map((c) => <CiteChip key={c.id} chunkId={c.id} />) : <button className="linkbtn" onClick={() => openDrawer({ type: 'record', ref: { kind: 'knowledge', id: k.chunks[0].id } })}>view (audit)</button>}</td></tr>)}</tbody></table></div>
          : <Empty>No documents match.</Empty>}
        <p className="faint" style={{ fontSize: 12, margin: 0 }}>All documents are synthetic demo records; none is real OEM guidance. Restricted documents appear only for roles allowed to see them. Updated {fmtDateTime(db.audit.at(-1)?.at)}.</p>
      </section>
    </div>
  );
}
