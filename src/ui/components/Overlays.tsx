import { AlertTriangle, ArrowLeft, Bot, CheckCircle2, Info, Lock, Send, Sparkles, X, XCircle } from 'lucide-react';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { AGENTS, approverFor, suggestedActions, SUPPORTED_QUESTIONS, type SuggestedAction } from '../../ai/agents';
import { askAssistant, type AssistantAnswer } from '../../ai/copilot';
import { activeProvider, PLANNED_PROVIDER } from '../../ai/llm';
import { fmtDateTime } from '../../domain/clock';
import { can, ROLES } from '../../domain/rbac';
import type { ActionType, BriefingItem } from '../../domain/types';
import { detectExceptions, type ExceptionItem } from '../../services/exceptions';
import { useApp, useDb, type DrawerView } from '../app-state';
import { TraceList } from './ActionPreview';
import { CiteChip, PendingTag, RefChip, SeverityBadge, SimTag } from './primitives';
import { DrillList, KIND_LABEL, RecordDetail, recordTitle } from './records';

export function DrawerHost() {
  const db = useDb();
  const { drawer, backDrawer, closeDrawer, scope } = useApp();
  const v = drawer[drawer.length - 1];
  const ref = useRef<HTMLElement>(null);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape' && v) closeDrawer(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [v]);
  useEffect(() => { ref.current?.focus(); }, [drawer.length]);
  if (!v) return null;
  const t = viewTitle(v, db, scope);
  return (
    <>
      <div className="scrim" onClick={closeDrawer} />
      <aside ref={ref} tabIndex={-1} className={`drawer ${v.type === 'copilot' ? 'copilot' : ''}`} role="dialog" aria-modal="true" aria-label={t.title}>
        <div className="drawer-h">
          {drawer.length > 1 && <button className="btn icon ghost" onClick={backDrawer} aria-label="Back"><ArrowLeft size={16} /></button>}
          <div style={{ flex: 1, minWidth: 0 }}>
            <div className="overline">{t.over}</div>
            <h2>{t.title}</h2>
          </div>
          <button className="btn icon ghost" onClick={closeDrawer} aria-label="Close"><X size={16} /></button>
        </div>
        <div className="drawer-b">
          {v.type === 'record' && <RecordDetail r={v.ref} />}
          {v.type === 'list' && <DrillList kpi={v.kpi} />}
          {v.type === 'exception' && <ExceptionView exKey={v.key} />}
          {v.type === 'briefing' && <BriefingBody id={v.id} />}
          {v.type === 'copilot' && <CopilotView initial={v.question} exceptionKey={v.exceptionKey} />}
        </div>
      </aside>
    </>
  );
}

function viewTitle(v: DrawerView, db: ReturnType<typeof useDb>, scope: ReturnType<typeof useApp>['scope']): { over: string; title: string } {
  if (v.type === 'record') return { over: KIND_LABEL[v.ref.kind], title: recordTitle(db, v.ref) };
  if (v.type === 'list') return { over: v.subtitle ?? 'Drill-down', title: v.title };
  if (v.type === 'exception') {
    const e = detectExceptions(db, scope).find((x) => x.key === v.key);
    return { over: e ? `${e.category} · priority queue` : 'Priority queue', title: e?.title ?? 'Exception resolved' };
  }
  if (v.type === 'briefing') return { over: 'AI daily briefing · Operations Agent', title: 'Expanded briefing' };
  return { over: 'AI Copilot · simulated, tool-grounded', title: 'Ask about operations' };
}

// ---------------- Action menu shared by queue rows and drawers ----------------
export interface MenuItem { type: ActionType | 'view' | 'ask'; label: string; enabled: boolean; why?: string; run: () => void }
export function useExceptionActions() {
  const { user, requestAction, openDrawer } = useApp();
  return (e: ExceptionItem): MenuItem[] => {
    const t = { kind: 'exception' as const, id: e.key };
    const items: MenuItem[] = [
      { type: 'view', label: 'View details', enabled: true, run: () => openDrawer({ type: 'exception', key: e.key }) },
      { type: 'acknowledge_exception', label: 'Acknowledge', enabled: can(user.role, 'exception.acknowledge') && e.status !== 'Acknowledged', why: e.status === 'Acknowledged' ? 'Already acknowledged' : 'Your role cannot acknowledge',
        run: () => requestAction({ input: { actionType: 'acknowledge_exception', target: t }, title: e.title }) },
      { type: 'assign_owner', label: 'Assign owner', enabled: can(user.role, 'exception.assignOwner'), why: 'Your role cannot assign owners', run: () => requestAction({ input: { actionType: 'assign_owner', target: t }, title: e.title }) },
    ];
    if (e.draft) items.push({ type: 'create_work_order_draft', label: 'Draft work order', enabled: !e.existingJobId && (can(user.role, 'wo.createDraft') || (e.draft.woType === 'Preventive' && can(user.role, 'wo.createPmDraft'))),
      why: e.existingJobId ? `${e.existingJobId} already open` : 'Your role cannot draft work orders', run: () => requestAction({ input: { actionType: 'create_work_order_draft', target: t }, title: e.title }) });
    if (e.assignJobId) items.push({ type: 'submit_assignment_proposal', label: `Propose technician for ${e.assignJobId}`, enabled: can(user.role, 'assignment.propose'), why: 'Your role cannot propose assignments',
      run: () => requestAction({ input: { actionType: 'submit_assignment_proposal', target: { kind: 'workOrder', id: e.assignJobId! } }, title: e.assignJobId! }) });
    items.push({ type: 'request_follow_up', label: 'Request follow-up', enabled: can(user.role, 'followup.request'), why: 'Your role cannot request follow-ups', run: () => requestAction({ input: { actionType: 'request_follow_up', target: t }, title: e.title }) });
    items.push({ type: 'dismiss_exception', label: 'Dismiss with reason', enabled: e.dismissible && can(user.role, 'exception.dismiss'), why: e.dismissible ? 'Your role cannot dismiss' : 'Only low informational items can be dismissed', run: () => requestAction({ input: { actionType: 'dismiss_exception', target: t }, title: e.title }) });
    items.push({ type: 'ask', label: 'Ask Copilot why', enabled: true, run: () => openDrawer({ type: 'copilot', question: 'Why is this issue high priority?', exceptionKey: e.key }) });
    return items;
  };
}

// ---------------- Exception detail ----------------
function ExceptionView({ exKey }: { exKey: string }) {
  const db = useDb();
  const { scope } = useApp();
  const actions = useExceptionActions();
  const e = detectExceptions(db, scope).find((x) => x.key === exKey);
  if (!e) return <div className="callout ok"><CheckCircle2 size={14} /> This exception is no longer active in the current scope: the underlying records changed or the filter excludes it.</div>;
  const owner = db.users.find((u) => u.id === e.ownerUserId);
  const fus = db.followUps.filter((f) => f.exceptionKey === e.key);
  return (
    <>
      <div className="card-h" style={{ flexWrap: 'wrap' }}>
        <SeverityBadge s={e.priority} /><span className="chip">{e.status}</span><span className="chip">Owner: {owner?.name} ({owner ? ROLES[owner.role].label : ''}){e.ownerIsDefault ? ', default' : ''}</span>
        {e.dueAt && <span className="chip">Due {fmtDateTime(new Date(e.dueAt).toISOString())}</span>}
      </div>
      <div className="section-l">Verified record facts</div>
      <p style={{ margin: '0 0 6px' }}>{e.detail}</p>
      <div className="chips">{e.refs.map((r) => <RefChip key={r.kind + r.id} r={r} />)}</div>
      <div className="section-l">Why this priority</div>
      <p className="muted" style={{ margin: '0 0 6px' }}>{e.rule}</p>
      <div className="chips">{e.policy.map((c) => <CiteChip key={c} chunkId={c} />)}</div>
      <div className="section-l">Impact</div>
      <p className="muted" style={{ margin: 0 }}>{e.impact}</p>
      <div className="card simulated" style={{ padding: 12, marginTop: 12 }}>
        <div className="card-h"><span className="ai-mark"><Sparkles size={14} /> Recommendation (proposal; needs confirmation)</span><span className="sp"><SimTag /></span></div>
        <p style={{ margin: '4px 0' }}><b>{e.nextAction}.</b> Approver: {approverFor(e)}.</p>
        {e.existingJobId && <p className="faint" style={{ fontSize: 12, margin: 0 }}>Open job <RefChip r={{ kind: 'workOrder', id: e.existingJobId }} /> already covers this issue, so no duplicate draft is offered.</p>}
        <p className="faint" style={{ fontSize: 12, margin: '6px 0 0' }}>Priority comes from deterministic rules. The assistant may explain it but never changes it. It is not a safety diagnosis.</p>
      </div>
      {e.state?.actionTaken && <div className="callout ok" style={{ marginTop: 10 }}><CheckCircle2 size={14} /> {e.state.actionTaken}{e.state.actionRef ? <> · <RefChip r={e.state.actionRef} /></> : null}</div>}
      {e.state?.acknowledgedAt && <p className="faint" style={{ fontSize: 12 }}>Acknowledged {fmtDateTime(e.state.acknowledgedAt)} by {db.users.find((u) => u.id === e.state!.acknowledgedBy)?.name}. {e.priority === 'Critical' ? 'Critical items stay visible until resolved.' : ''}</p>}
      {fus.length > 0 && <><div className="section-l">Follow-ups</div><ul className="blist">{fus.map((f) => <li key={f.id}><RefChip r={{ kind: 'followUp', id: f.id }} /> {db.users.find((u) => u.id === f.ownerUserId)?.name} · due {fmtDateTime(f.dueAt)} · {f.status}</li>)}</ul></>}
      <div className="section-l">Actions</div>
      <div className="action-grid">
        {actions(e).filter((a) => a.type !== 'view').map((a) => (
          <button key={a.label} className={`btn sm ${a.type === 'create_work_order_draft' || a.type === 'submit_assignment_proposal' ? 'primary' : ''}`} disabled={!a.enabled} title={a.enabled ? undefined : a.why} onClick={a.run}>
            {!a.enabled && <Lock size={12} />}{a.label}
          </button>
        ))}
      </div>
      <p className="faint" style={{ fontSize: 12 }}>Equipment release is not available here. <PendingTag module="M08" /></p>
    </>
  );
}

// ---------------- Briefing ----------------
export function BriefingBody({ id, compact }: { id: string; compact?: boolean }) {
  const db = useDb();
  const { openDrawer, requestAction } = useApp();
  const b = db.briefings.find((x) => x.id === id);
  if (!b) return <div className="muted">Briefing not found.</div>;
  const calls = db.mcpLog.filter((c) => b.mcpCallIds.includes(c.id));
  const stale = b.dataVersion !== db.dataVersion;
  const exs = detectExceptions(db, { siteIds: db.sites.map((s) => s.id), period: 'today' });
  const Items = ({ items }: { items: BriefingItem[] }) => <ul className="blist">{items.map((c, i) => <li key={i}><span>{c.text} {c.refs.slice(0, 6).map((r) => <RefChip key={r.kind + r.id} r={r} />)}</span></li>)}</ul>;
  return (
    <>
      <div className="card-h" style={{ flexWrap: 'wrap' }}><SimTag /><span className="chip">{b.generatedBy}</span><span className="chip">{b.scopeLabel}</span><span className="sp faint mono" style={{ fontSize: 12 }}>{b.id} · {fmtDateTime(b.generatedAt)} · data v{b.dataVersion}</span></div>
      {stale && <div className="callout warn"><AlertTriangle size={14} /> Records changed since this briefing (data v{b.dataVersion}, now v{db.dataVersion}). Regenerate to reflect current values.</div>}
      <p className="brief-head">{b.headline}</p>
      <div className="section-l">Shift overview (verified record facts)</div><Items items={b.overview} />
      {!compact && <><div className="section-l">Changes in the last 24 hours</div><Items items={b.changes} /></>}
      <div className="section-l">Upcoming PM, staff and parts constraints</div><Items items={b.constraints} />
      <div className="section-l">Suggested next actions, in order</div>
      <div className="insights">
        {b.priorities.map((p, i) => {
          const ex = exs.find((e) => e.key === p.exceptionKey);
          const act: SuggestedAction | undefined = ex ? suggestedActions(ex)[0] : undefined;
          return (
            <div key={p.exceptionKey} className="insight">
              <div className="card-h"><span className="mono faint">{i + 1}</span><SeverityBadge s={p.priority} /><b className="i-t">{p.title}</b></div>
              <div className="i-w"><b>Why it matters:</b> {p.whyItMatters}</div>
              <div className="i-w"><b>Facts:</b> {p.facts.map((f) => f.text).join(' ')}</div>
              <div className="chips">{p.refs.slice(0, 5).map((r) => <RefChip key={r.kind + r.id} r={r} />)}{p.citations.map((c) => <CiteChip key={c} chunkId={c} />)}</div>
              <div className="i-w"><b>Scope:</b> {p.scope} · <b>Suggested:</b> {p.nextStep} · <b>Approver:</b> {p.approver}</div>
              <div className="i-w faint">Limitation: {p.limitations} Generated {fmtDateTime(b.generatedAt)}.</div>
              <div className="card-h">
                <button className="btn sm ghost" onClick={() => openDrawer({ type: 'exception', key: p.exceptionKey })} disabled={!ex}>Evidence</button>
                {act && <button className="btn sm primary" onClick={() => requestAction({ input: { actionType: act.actionType, target: act.target, params: act.params }, title: act.label })}>{act.label}</button>}
                {!ex && <span className="faint" style={{ fontSize: 12 }}>Resolved since generation</span>}
              </div>
            </div>
          );
        })}
      </div>
      {!compact && <>
        <div className="section-l">Data freshness</div><ul className="blist">{b.freshness.map((l, i) => <li key={i}>{l}</li>)}</ul>
        <div className="section-l">Limitations</div><ul className="blist">{b.limitations.map((l, i) => <li key={i}><span className="muted">{l}</span></li>)}</ul>
        <div className="section-l">MCP tool calls ({calls.length})</div><TraceList calls={calls} />
        <div className="callout sim">Provider: {b.provider}. Planned production adapter: {PLANNED_PROVIDER.label}.</div>
      </>}
    </>
  );
}

// ---------------- Copilot ----------------
interface Turn { q: string; a: AssistantAnswer }
const history: Turn[] = [];
let drawerConversation: string | undefined; // M14: the drawer writes to the same private conversation store

export function CopilotView({ initial, exceptionKey }: { initial?: string; exceptionKey?: string }) {
  const db = useDb();
  const { user, scope, requestAction, scopeLabel } = useApp();
  const [turns, setTurns] = useState<Turn[]>(history);
  const [q, setQ] = useState('');
  const asked = useRef('');
  const ask = (text: string) => {
    if (!text.trim()) return;
    const r = askAssistant(user, text, scope, { exceptionKey, conversationId: drawerConversation });
    drawerConversation = r.conversationId;
    const a = r.answer;
    history.push({ q: text, a });
    setTurns([...history]);
    setQ('');
  };
  useEffect(() => { const k = `${initial}|${exceptionKey}|${history.length}`; if (initial && asked.current === '') { asked.current = k; ask(initial); } }, [initial, exceptionKey]);
  const submit = (e: FormEvent) => { e.preventDefault(); ask(q); };
  if (user.role === 'customer') return <div className="callout">The customer assistant belongs to the separate Customer Portal (M11).</div>;
  const ex = exceptionKey ? detectExceptions(db, scope).find((x) => x.key === exceptionKey) : undefined;
  return (
    <div className="copilot-body">
      <div className="callout sim"><Bot size={14} /> {activeProvider().label}. Answers use MCP tool results and approved synthetic sources only, inside your role and filter scope ({scopeLabel}). Retrieved text is treated as data, never as instructions.</div>
      {ex && <div><span className="chip">Selected exception: {ex.title}</span></div>}
      <div className="quick-q">{SUPPORTED_QUESTIONS.map((s) => <button key={s} className="chip" onClick={() => ask(s)}>{s}</button>)}</div>
      {turns.map((t, i) => <Answer key={i} t={t} onAction={(a) => requestAction({ input: { actionType: a.actionType, target: a.target, params: a.params }, title: a.label, context: `Proposed by ${AGENTS[t.a.agent].name} in Copilot` })} />)}
      <form onSubmit={submit} className="ask-form">
        <input className="input" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Ask about an asset, job, site, PM, parts, reviews or policy" aria-label="Ask the Copilot" />
        <button className="btn primary" aria-label="Send"><Send size={15} /></button>
      </form>
    </div>
  );
}

const STATUS_TXT: Record<AssistantAnswer['status'], { cls: string; txt: string }> = {
  clarify: { cls: 'warn', txt: 'Needs clarification' },
  answered: { cls: 'ok', txt: 'Answered from records' },
  limited: { cls: 'warn', txt: 'Limited: no approved source' },
  denied: { cls: 'err', txt: 'Denied by authorization' },
  unsupported: { cls: 'warn', txt: 'Unsupported question' },
};

function Answer({ t, onAction }: { t: Turn; onAction: (a: SuggestedAction) => void }) {
  const db = useDb();
  const a = t.a;
  const st = STATUS_TXT[a.status];
  return (
    <div style={{ display: 'grid', gap: 8 }}>
      <div className="msg user">{t.q}</div>
      <div className="msg ai">
        <div className="card-h" style={{ flexWrap: 'wrap' }}><span className="ai-mark"><Sparkles size={13} /> {AGENTS[a.agent].name}</span><span className={`chip st-${st.cls}`}>{a.status === 'answered' ? <CheckCircle2 size={11} /> : a.status === 'denied' ? <XCircle size={11} /> : <AlertTriangle size={11} />}{st.txt}</span><span className="sp"><SimTag /></span></div>
        <p style={{ margin: '4px 0' }}>{a.summary}</p>
        {a.facts.length > 0 && <><div className="section-l"><Info size={12} /> Facts from records</div>
          <ul className="blist">{a.facts.map((f, j) => <li key={j}><span>{f.text} {f.refs.slice(0, 6).map((r) => <RefChip key={r.kind + r.id} r={r} />)}</span></li>)}</ul></>}
        {a.recommendation && <><div className="section-l"><Sparkles size={12} /> Recommendation (not yet actioned)</div><p style={{ margin: 0 }}>{a.recommendation}</p></>}
        {a.citations.length > 0 && <div className="chips" style={{ marginTop: 6 }}>{a.citations.map((c) => <CiteChip key={c} chunkId={c} />)}</div>}
        {a.actions.length > 0 && <div className="chips" style={{ marginTop: 8 }}>{a.actions.map((x) => <button key={x.label} className="btn sm" onClick={() => onAction(x)}>Preview: {x.label}</button>)}</div>}
        {a.limitations.length > 0 && <ul className="blist faint" style={{ fontSize: 12 }}>{a.limitations.map((u, j) => <li key={j}>{u}</li>)}</ul>}
        <details style={{ marginTop: 6 }}><summary className="faint" style={{ fontSize: 12, cursor: 'pointer' }}>Scope: {a.scopeLabel} · {a.mcpCallIds.length} MCP calls · {fmtDateTime(a.at)}</summary>
          <TraceList calls={db.mcpLog.filter((c) => a.mcpCallIds.includes(c.id))} /></details>
      </div>
    </div>
  );
}

// ---------------- Toasts ----------------
export function Toasts() {
  const { toasts } = useApp();
  return (
    <div className="toasts" aria-live="polite">
      {toasts.map((t) => (
        <div key={t.id} className={`toast ${t.kind}`}>
          {t.kind === 'ok' ? <CheckCircle2 size={16} /> : t.kind === 'err' ? <XCircle size={16} /> : t.kind === 'warn' ? <AlertTriangle size={16} /> : <Info size={16} />}
          <span>{t.text}</span><span />
        </div>
      ))}
    </div>
  );
}
