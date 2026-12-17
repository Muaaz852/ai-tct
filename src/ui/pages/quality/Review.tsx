import { ClipboardList } from 'lucide-react';
import { useState } from 'react';
import { fmtDateTime } from '../../../domain/clock';
import { eligibleReviewers, inspectionGaps, reviewState, templateOf } from '../../../domain/quality';
import { can } from '../../../domain/rbac';
import { evidenceOf, laborMinutes, partsOf, submissionGaps, tasksOf, woVisible } from '../../../domain/workorders';
import { qualityDraft, qualityReport } from '../../../ai/quality-agent';
import { decideFinding, recordAiDisposition } from '../../../services/quality';
import { useApp, useDb } from '../../app-state';
import { AvailabilityBadge, Empty } from '../../components/primitives';
import { custName, PageTitle, siteName } from '../equipment/common';
import { errText, hoursText, who, WoLink } from '../workorders/common';
import { OutcomeBadge, QStrip, QTabs } from './common';

/** S05–S07 + S11: review detail, evidence, AI panel, findings, correction and report drafts. */
export function QReview({ woId, version }: { woId: string; version?: number }) {
  const db = useDb();
  const { user, requestAction, toast } = useApp();
  const w = db.workOrders.find((x) => x.id === woId);
  const [aiOff, setAiOff] = useState(false);
  const [gen, setGen] = useState(0);
  const [note, setNote] = useState<Record<string, string>>({});
  const [report, setReport] = useState<'internal' | 'customer' | null>(null);
  if (!w || !woVisible(db, user, w)) return <div className="page eq bd"><QTabs current="quality/queue" /><Empty>This review does not exist or is outside your authorized scope.</Empty></div>;
  const s = reviewState(db, w);
  const a = db.assets.find((x) => x.id === w.assetId)!;
  const subs = db.woSubmissions.filter((x) => x.workOrderId === w.id);
  const shown = subs.find((x) => x.version === (version ?? s.sub?.version)) ?? s.sub;
  const superseded = !!shown && !!s.sub && shown.version !== s.sub.version;
  const tpl = s.ins ? templateOf(db, s.ins) : undefined;
  const draft = qualityDraft(db, w, { unavailable: aiOff });
  void gen;
  const pending = w.status === 'Awaiting Review' && s.sub?.outcome === 'Pending' && !superseded;
  const elig = s.rv ? eligibleReviewers(db, s.rv) : [];
  const correct = (reason: string, itemRef = '') => requestAction({ title: `${w.id} · Request correction`, input: { actionType: 'wo_request_correction', target: { kind: 'workOrder', id: w.id }, params: { reason, itemRef, taskIds: [], type: 'Evidence gap', severity: 'Minor' } } });
  const tryIt = (fn: () => unknown, ok: string) => { try { fn(); toast('ok', ok); } catch (e) { toast('err', errText(e)); } };
  const ev = evidenceOf(db, w.id);
  return (
    <div className="page eq bd">
      <PageTitle icon={<ClipboardList size={20} strokeWidth={1.5} />} crumbs={<a href="#quality/queue">Review queue</a>}
        title={<>{s.rv?.id ?? 'Review'} · {w.id} on {a.id}</>}
        sub={<>{siteName(db, w.siteId)} · customer {custName(db, w.customerId)} · {s.ins ? `${s.ins.templateId} rev ${s.ins.templateRevision} (${tpl?.status}, source ${tpl?.sourceRef})` : 'no inspection'} · assigned {who(db, s.rv?.assignedTo)}</>}
        actions={<><AvailabilityBadge a={a.availability} /><a className="btn" href={`#quality/release/${a.id}`}>Release gate</a><WoLink id={w.id} /></>} />
      <QTabs current="quality/queue" />
      <QStrip />
      <section className="card" aria-label="Versions">
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
          <b>Submission versions:</b>
          {subs.map((x) => <a key={x.id} className={`chip ${x.version === shown?.version ? 'ref' : ''}`} href={`#quality/review/${w.id}${x.version === s.sub?.version ? '' : `?v=${x.version}`}`}>v{x.version} · <OutcomeBadge o={x.outcome} /></a>)}
          {superseded && <span className="err-t" style={{ fontSize: 12 }}>Viewing superseded v{shown!.version}: read-only. Decisions apply only to the current v{s.sub!.version}.</span>}
        </div>
      </section>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(330px, 1fr))', gap: 12 }}>
        <section className="card" aria-label="Submitted scope and checklist">
          <h2 className="card-title">1 · Scope and checklist (v{shown?.version}, {shown ? fmtDateTime(shown.submittedAt) : '—'})</h2>
          <p style={{ fontSize: 13 }}><b>Requested:</b> {w.originalReport ?? w.title}<br /><b>Approved scope:</b> {w.scope ?? w.description}</p>
          <p className="faint" style={{ fontSize: 12 }}>{tasksOf(db, w.id).filter((t) => t.status === 'Done').length}/{tasksOf(db, w.id).length} tasks done · {hoursText(laborMinutes(db, w.id))} labor · {partsOf(db, w.id).length} part line(s) {partsOf(db, w.id).length ? '(stock movement is M09)' : ''}</p>
          {shown?.inspectionSnapshot?.length ? <div className="tbl-wrap"><table className="tbl"><thead><tr><th>Item</th><th>Recorded</th><th>Evidence</th><th>By · time</th></tr></thead><tbody>
            {tpl?.items.map((it) => { const r = shown.inspectionSnapshot!.find((x) => x.itemId === it.id); return <tr key={it.id}><td style={{ fontSize: 12 }}><b>{it.id}</b> {it.label}{it.required ? '' : ' (optional)'}{it.evidenceRequired ? ' · evidence required' : ''}</td><td>{r ? <OutcomeBadge o={r.outcome} /> : <span className="faint">Not recorded</span>}{r?.note && <div className="faint" style={{ fontSize: 11 }}>{r.note}</div>}</td><td className="mono">{r?.evidenceId ?? '—'}</td><td style={{ fontSize: 11 }}>{r ? `${who(db, r.by)} · ${fmtDateTime(r.at)}` : ''}</td></tr>; })}
          </tbody></table></div> : <Empty>No checklist snapshot on this version (submitted before M08 checklists).</Empty>}
          <p style={{ fontSize: 12 }} className={submissionGaps(db, w).length || (s.ins && inspectionGaps(db, s.ins).length) ? 'err-t' : ''}><b>Completeness (not pass/fail):</b> {[...submissionGaps(db, w), ...(s.ins ? inspectionGaps(db, s.ins) : [])].join('; ') || 'All required items and evidence present'}</p>
        </section>
        <section className="card" aria-label="Evidence">
          <h2 className="card-title">2 · Evidence ({ev.length})</h2>
          {ev.length ? <ul className="blist">{ev.map((e) => { const items = shown?.inspectionSnapshot?.filter((r) => r.evidenceId === e.id).map((r) => r.itemId) ?? []; return <li key={e.id} style={{ display: 'block' }}>
            <div><span className="mono">{e.id}</span> · {e.kind} · {e.label}{!shown?.evidenceIds.includes(e.id) && <span className="badge sev-Medium" style={{ marginInlineStart: 4 }}>after v{shown?.version}</span>}</div>
            <div className="faint" style={{ fontSize: 11 }}>Task {e.taskId ?? '—'} · supports {items.join(', ') || 'no checklist item'} · {/synthetic|demo/i.test(e.kind) ? 'Synthetic placeholder: no image content to preview' : e.text ?? ''}</div></li>; })}</ul> : <Empty>No evidence attached. Required evidence stays unresolved.</Empty>}
        </section>
        <section className="card" aria-label="AI quality review">
          <h2 className="card-title">3 · Quality Agent <span className="badge sim">Simulated</span></h2>
          <div className="faint" style={{ fontSize: 11 }}>{draft.mode} · source {draft.sourceVersion} · generated {fmtDateTime(draft.generatedAt)}</div>
          <label style={{ fontSize: 12, display: 'flex', gap: 6, alignItems: 'center', margin: '6px 0' }}><input type="checkbox" checked={aiOff} onChange={(e) => setAiOff(e.target.checked)} />Simulate AI provider unavailable</label>
          <p style={{ fontSize: 13 }}>{draft.summary}</p>
          {draft.flags.map((f) => <div key={f.id} style={{ borderTop: '1px solid var(--line)', padding: '6px 0', fontSize: 12 }}>
            <span className={`badge ${f.type === 'Deterministic rule' ? 'sev-High' : 'sev-Medium'}`}>{f.type}</span> {f.text} <span className="faint">({f.source})</span>
            {pending && can(user.role, 'wo.review.correct') && <div style={{ display: 'flex', gap: 6, marginTop: 4, flexWrap: 'wrap' }}>
              <button className="btn" onClick={() => { tryIt(() => recordAiDisposition(user, w.id, f.id, 'Accepted as finding', ''), 'Flag kept as a finding draft'); correct(f.text, f.source); }}>Draft correction</button>
              <input className="input" placeholder="Reason to dismiss" value={note[f.id] ?? ''} onChange={(e) => setNote({ ...note, [f.id]: e.target.value })} style={{ maxWidth: 180 }} />
              <button className="btn" onClick={() => tryIt(() => recordAiDisposition(user, w.id, f.id, 'Dismissed', note[f.id] ?? ''), 'Dismissal recorded')}>Dismiss</button></div>}
          </div>)}
          {draft.changes.length > 0 && <><h3 style={{ fontSize: 13 }}>Changes since previous version</h3><ul style={{ fontSize: 12 }}>{draft.changes.map((c) => <li key={c}>{c}</li>)}</ul></>}
          {draft.questions.length > 0 && <><h3 style={{ fontSize: 13 }}>Suggested reviewer questions</h3><ul style={{ fontSize: 12 }}>{draft.questions.map((c) => <li key={c}>{c}</li>)}</ul></>}
          <p className="faint" style={{ fontSize: 11 }}>{draft.limitations.join(' ')}</p>
          <button className="btn" onClick={() => setGen(gen + 1)}>Regenerate from current version</button>
        </section>
      </div>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(330px, 1fr))', gap: 12 }}>
        <section className="card" aria-label="Findings">
          <h2 className="card-title">Findings and corrections</h2>
          {s.findings.length ? <ul className="blist">{s.findings.map((f) => <li key={f.id} style={{ display: 'block' }}>
            <div><b>{f.id}</b> · v{f.submissionVersion} · {f.type} · {f.severity} · <OutcomeBadge o={f.status} /> {f.itemRef && <span className="faint">({f.itemRef})</span>}</div>
            <div style={{ fontSize: 12 }}>{f.description}. Correction: {f.correction}. Owner {who(db, f.owner)}.{f.resolution && <span className="faint"> {f.status}: {f.resolution} ({who(db, f.resolvedBy)})</span>}</div>
            {f.status === 'Open' && can(user.role, 'quality.accept') && <div style={{ display: 'flex', gap: 6, marginTop: 4, flexWrap: 'wrap' }}>
              <input className="input" placeholder="Resolution note" value={note[f.id] ?? ''} onChange={(e) => setNote({ ...note, [f.id]: e.target.value })} style={{ maxWidth: 220 }} />
              <button className="btn" onClick={() => tryIt(() => decideFinding(user, f.id, 'Resolved', note[f.id] ?? ''), `${f.id} resolved`)}>Resolve on current version</button>
              <button className="btn" onClick={() => tryIt(() => decideFinding(user, f.id, 'Dismissed', note[f.id] ?? ''), `${f.id} dismissed`)}>Dismiss</button></div>}
          </li>)}</ul> : <Empty>No findings.</Empty>}
        </section>
        <section className="card" aria-label="Decision">
          <h2 className="card-title">Decision</h2>
          {pending ? <>
            <p style={{ fontSize: 12 }}>Eligible reviewers: {elig.filter((c) => c.eligible).map((c) => c.user.name).join(', ') || 'none (escalate to supervisor)'}. Excluded: {elig.filter((c) => !c.eligible).map((c) => `${c.user.name} (${c.reason})`).join('; ') || 'none'}.</p>
            <div className="mob-actions" style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              {can(user.role, 'quality.accept') && <button className="btn primary" onClick={() => requestAction({ title: `${w.id} · Accept technical review v${s.sub!.version}`, input: { actionType: 'q_accept', target: { kind: 'workOrder', id: w.id }, params: { version: s.sub!.version, note: '' } } })}>Accept v{s.sub!.version}…</button>}
              {can(user.role, 'wo.review.correct') && <button className="btn" onClick={() => correct('')}>Request correction…</button>}
            </div>
            <p className="faint" style={{ fontSize: 12 }}>Acceptance records the technical review only. {a.id} stays {a.availability}; release is a separate, independent decision at the release gate.</p>
          </> : <p style={{ fontSize: 13 }}>{superseded ? 'Superseded version: no decision possible.' : w.status === 'Correction Required' ? 'Returned to the technician for correction. The original submission is kept.' : s.sub?.outcome === 'Accepted' ? <>Accepted by {who(db, s.rv?.decidedBy)} ({s.sub.verificationRef}). <a href={`#quality/release/${a.id}`}>Go to the release gate</a>.</> : `No decision available (${w.status}).`}</p>}
        </section>
        <section className="card" aria-label="Report">
          <h2 className="card-title">Quality report draft</h2>
          <div style={{ display: 'flex', gap: 8 }}><button className="btn" onClick={() => setReport('internal')}>Internal draft</button><button className="btn" onClick={() => setReport('customer')}>Customer-safe draft</button></div>
          {report && <pre style={{ whiteSpace: 'pre-wrap', fontSize: 12, background: 'var(--surface-2, #f6f3ea)', padding: 8, borderRadius: 6 }}>{qualityReport(db, w, report).text}</pre>}
          <p className="faint" style={{ fontSize: 11 }}>Drafts are labeled, unsigned and not distributed. Customer delivery depends on M11/M16.</p>
        </section>
      </div>
    </div>
  );
}
