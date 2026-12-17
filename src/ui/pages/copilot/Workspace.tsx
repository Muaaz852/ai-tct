import { Archive, Bookmark, Bot, CheckCircle2, MessageSquarePlus, Pencil, Send, Sparkles, ThumbsDown, ThumbsUp, Trash2, TriangleAlert, XCircle } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { fmtDateTime } from '../../../domain/clock';
import { citationView } from '../../../domain/knowledge';
import type { AssistantFeedback, ConversationTurn, RecordRef } from '../../../domain/types';
import { AGENTS } from '../../../ai/agents';
import { askAssistant, COPILOT_QUESTIONS } from '../../../ai/copilot';
import { archiveConversation, conversationsFor, deleteConversation, removeSaved, renameConversation, saveQuestion, submitFeedback, turnStillVisible } from '../../../services/knowledge';
import { ActionError } from '../../../services/errors';
import { useApp, useDb } from '../../app-state';
import { TraceList } from '../../components/ActionPreview';
import { CiteChip, RefChip } from '../../components/primitives';
import { PageTitle } from '../equipment/common';
import { CpStrip, CpTabs } from './common';

const ST: Record<ConversationTurn['status'], { cls: string; txt: string }> = {
  answered: { cls: 'st-Available', txt: 'Answered from records' }, limited: { cls: 'sev-Medium', txt: 'Limited: no approved source' },
  denied: { cls: 'sev-High', txt: 'Refused' }, unsupported: { cls: 'sev-Medium', txt: 'Unsupported' }, clarify: { cls: 'sev-Low', txt: 'Needs clarification' },
};

/** S01–S03: conversations, saved questions, cited answers, action handoff, feedback and tool trace. */
export function CpWorkspace({ query }: { query: URLSearchParams }) {
  const db = useDb();
  const { user, scope, requestAction, toast } = useApp();
  const mine = conversationsFor(db, user);
  const [active, setActive] = useState<string | undefined>(() => mine.filter((c) => !c.archived).at(-1)?.id);
  const [showArchived, setShowArchived] = useState(false);
  const [q, setQ] = useState(query.get('q') ?? '');
  const [busy, setBusy] = useState(false);
  const ctxAsset = query.get('asset')?.toUpperCase();
  const context: RecordRef | undefined = ctxAsset && db.assets.some((a) => a.id === ctxAsset) ? { kind: 'asset', id: ctxAsset } : undefined;
  const conv = mine.find((c) => c.id === active);
  const run = (f: () => void) => { try { f(); } catch (e) { toast('err', e instanceof ActionError ? e.message : (e as Error).message); } };
  const ask = (text: string) => run(() => {
    if (!text.trim() || busy) return;
    setBusy(true);
    try { const r = askAssistant(user, text, scope, { conversationId: conv && !conv.archived ? conv.id : undefined, context }); setActive(r.conversationId); setQ(''); } finally { setBusy(false); }
  });
  const submit = (e: FormEvent) => { e.preventDefault(); ask(q); };
  const saved = db.savedQuestions.filter((s) => s.userId === user.id);
  const list = mine.filter((c) => c.archived === showArchived).slice().reverse();
  return (
    <div className="page eq bd">
      <PageTitle icon={<Sparkles size={20} strokeWidth={1.5} />} title="AI Maintenance Copilot" sub="One assistant over every module. Answers come from MCP tool results and approved sources inside your role and site scope, with citations. Changes only happen after you review a preview and confirm." />
      <CpTabs current="copilot" />
      <CpStrip />
      <div className="cp-grid">
        <aside className="card cp-side" aria-label="Conversations">
          <button className="btn primary" style={{ width: '100%' }} onClick={() => setActive(undefined)}><MessageSquarePlus size={15} /> New conversation</button>
          <div className="seg" style={{ margin: '10px 0 6px' }}>
            <button aria-pressed={!showArchived} onClick={() => setShowArchived(false)}>Active</button>
            <button aria-pressed={showArchived} onClick={() => setShowArchived(true)}>Archived</button>
          </div>
          {!list.length && <p className="faint" style={{ fontSize: 12 }}>{showArchived ? 'No archived conversations.' : 'No conversations yet. Ask a question to start one.'}</p>}
          <ul className="cp-list">{list.map((c) => <li key={c.id}><button className={`cp-conv ${c.id === active ? 'on' : ''}`} onClick={() => setActive(c.id)} aria-current={c.id === active ? 'true' : undefined}><b>{c.title}</b><span className="faint">{c.turns.length} turn(s) · {fmtDateTime(c.updatedAt)}</span></button></li>)}</ul>
          <div className="section-l" style={{ marginTop: 12 }}><Bookmark size={12} /> Saved questions</div>
          {!saved.length && <p className="faint" style={{ fontSize: 12 }}>Save a question to reuse it.</p>}
          <ul className="cp-list">{saved.map((s) => <li key={s.id} className="cp-saved"><button className="linklike" onClick={() => ask(s.text)}>{s.text}</button><button className="btn ghost sm" aria-label={`Remove saved question ${s.text}`} onClick={() => run(() => removeSaved(user, s.id))}><Trash2 size={13} /></button></li>)}</ul>
        </aside>
        <section className="card cp-main" aria-label="Conversation">
          {conv ? <div className="card-h" style={{ flexWrap: 'wrap', gap: 6 }}>
            <h2 className="card-title" style={{ margin: 0 }}>{conv.title}</h2>
            <span style={{ flex: 1 }} />
            <button className="btn sm" onClick={() => { const t = prompt('Rename conversation', conv.title); if (t !== null) run(() => renameConversation(user, conv.id, t)); }}><Pencil size={13} /> Rename</button>
            <button className="btn sm" onClick={() => run(() => archiveConversation(user, conv.id, !conv.archived))}><Archive size={13} /> {conv.archived ? 'Restore' : 'Archive'}</button>
            <button className="btn sm" onClick={() => { if (confirm('Delete this conversation? Tool and action audit records are kept.')) run(() => { deleteConversation(user, conv.id); setActive(undefined); }); }}><Trash2 size={13} /> Delete</button>
          </div> : <h2 className="card-title">New conversation</h2>}
          {context && <div className="chips" style={{ margin: '6px 0' }}><span className="chip">Context: <RefChip r={context} /></span></div>}
          {(!conv || !conv.turns.length) && <div className="quick-q" style={{ margin: '8px 0' }}>{COPILOT_QUESTIONS.map((s) => <button key={s} className="chip" onClick={() => ask(s)}>{s}</button>)}</div>}
          <div className="cp-turns" aria-live="polite">{conv?.turns.map((t) => <TurnCard key={t.id} convId={conv.id} t={t} onAction={(a) => requestAction({ input: { actionType: a.actionType, target: a.target, params: a.params }, title: a.label, context: `Proposed by ${AGENTS[t.agent].name} in the Copilot (${t.id})` })} />)}</div>
          {conv?.archived ? <p className="callout">Archived conversations are read-only. Restore it to continue.</p> :
            <form onSubmit={submit} className="ask-form">
              <input className="input" value={q} onChange={(e) => setQ(e.target.value)} maxLength={600} placeholder="Ask about an asset, job, PM, parts, report, rental or an approved procedure" aria-label="Ask the Copilot" />
              <button type="button" className="btn" disabled={!q.trim()} onClick={() => run(() => { saveQuestion(user, q); toast('ok', 'Question saved.'); })} aria-label="Save question"><Bookmark size={15} /></button>
              <button className="btn primary" disabled={busy} aria-label="Send"><Send size={15} /></button>
            </form>}
        </section>
      </div>
    </div>
  );
}

function TurnCard({ convId, t, onAction }: { convId: string; t: ConversationTurn; onAction: (a: ConversationTurn['actions'][number]) => void }) {
  const db = useDb();
  const { user, toast } = useApp();
  const [fb, setFb] = useState<AssistantFeedback['kind'] | null>(null);
  const [note, setNote] = useState('');
  if (!turnStillVisible(db, user, t)) return <div className="msg ai faint">This answer used records outside your current access and is hidden.</div>;
  const st = ST[t.status];
  const given = db.assistantFeedback.find((f) => f.turnId === t.id && f.userId === user.id);
  const changed = t.citations.map((c) => ({ c, v: citationView(db, user, c.chunkId) })).filter((x) => x.v.state !== 'Current');
  const send = (kind: AssistantFeedback['kind']) => {
    try { submitFeedback(user, convId, t.id, kind, note, kind === 'Factual concern' ? t.citations[0]?.chunkId : undefined); setFb(null); setNote(''); toast('ok', kind === 'Factual concern' ? 'Concern sent to the knowledge owner. Approved content is unchanged until they review it.' : 'Thanks, feedback recorded.'); }
    catch (e) { toast('err', (e as Error).message); }
  };
  return (
    <div style={{ display: 'grid', gap: 8 }}>
      <div className="msg user">{t.question}</div>
      <div className="msg ai">
        <div className="card-h" style={{ flexWrap: 'wrap', gap: 6 }}>
          <span className="ai-mark"><Sparkles size={13} /> {AGENTS[t.agent].name}</span>
          <span className={`badge ${st.cls}`}>{t.status === 'answered' ? <CheckCircle2 size={11} /> : t.status === 'denied' ? <XCircle size={11} /> : <TriangleAlert size={11} />} {st.txt}</span>
          <span className="chip faint" title="Provider mode at the time of the answer"><Bot size={11} /> {t.mode}</span>
        </div>
        <p style={{ margin: '4px 0' }}>{t.summary}</p>
        {t.facts.length > 0 && <ul className="blist">{t.facts.map((f, j) => <li key={j}><span>{f.text} {f.refs.filter((r) => r.kind !== 'knowledge').slice(0, 6).map((r) => <RefChip key={r.kind + r.id} r={r} />)}</span></li>)}</ul>}
        {t.recommendation && <><div className="section-l"><Sparkles size={12} /> Recommendation (not yet actioned)</div><p style={{ margin: 0 }}>{t.recommendation}</p></>}
        {t.citations.length > 0 && <div className="chips" style={{ marginTop: 6 }} aria-label="Citations">{t.citations.map((c) => <CiteChip key={c.chunkId} chunkId={c.chunkId} />)}</div>}
        {changed.length > 0 && <div className="callout warn" style={{ marginTop: 6, fontSize: 12 }}>{changed.map((x) => `${x.c.docId} rev ${x.c.revision} is now ${x.v.state.toLowerCase()}.`).join(' ')} Ask again for an answer from current sources.</div>}
        {t.actions.length > 0 && <div className="chips" style={{ marginTop: 8 }}>{t.actions.map((x) => <button key={x.label} className="btn sm" onClick={() => onAction(x)}>Preview: {x.label}</button>)}</div>}
        {t.limitations.length > 0 && <ul className="blist faint" style={{ fontSize: 12 }}>{t.limitations.map((u, j) => <li key={j}>{u}</li>)}</ul>}
        <div className="cp-fb">
          {given ? <span className="faint" style={{ fontSize: 12 }}>Feedback: {given.kind}{given.status === 'Reviewed' && given.disposition ? ` · reviewed: ${given.disposition}` : given.kind !== 'Helpful' ? ' · awaiting review' : ''}</span> : <>
            <button className="btn ghost sm" onClick={() => send('Helpful')}><ThumbsUp size={13} /> Helpful</button>
            <button className="btn ghost sm" onClick={() => setFb('Not helpful')}><ThumbsDown size={13} /> Not helpful</button>
            {t.citations.length > 0 && <button className="btn ghost sm" onClick={() => setFb('Factual concern')}><TriangleAlert size={13} /> Report a factual concern</button>}
          </>}
        </div>
        {fb && <div className="ask-form" style={{ marginTop: 6 }}><input className="input" aria-label="Feedback comment" placeholder={fb === 'Factual concern' ? 'What looks wrong in the cited source or answer?' : 'What was missing? (optional)'} value={note} onChange={(e) => setNote(e.target.value)} maxLength={500} /><button className="btn sm primary" onClick={() => send(fb)}>Send</button><button className="btn sm" onClick={() => setFb(null)}>Cancel</button></div>}
        <details style={{ marginTop: 6 }}><summary className="faint" style={{ fontSize: 12, cursor: 'pointer' }}>Scope: {t.scopeLabel} · {t.mcpCallIds.length} MCP calls · {fmtDateTime(t.at)}</summary>
          <TraceList calls={db.mcpLog.filter((c) => t.mcpCallIds.includes(c.id))} /></details>
      </div>
    </div>
  );
}
