import { AlertTriangle, History, Workflow } from 'lucide-react';
import { fmtDateTime, fmtDay, ms } from '../../../domain/clock';
import { can } from '../../../domain/rbac';
import { ActionError } from '../../../services/errors';
import { advanceClock } from '../../../services/operations';
import { demoMeterScenario, processMeterEvent, runPmEvaluation } from '../../../services/pm';
import { useApp, useDb } from '../../app-state';
import { Empty } from '../../components/primitives';
import { PageTitle } from '../equipment/common';
import { AssetLink, OccLink, PmStrip, PmTabs, PolicyLink, userName } from './common';

export function PmHistory() {
  const db = useDb();
  const { user } = useApp();
  const rows = [...db.pmCompletions].sort((a, b) => b.actualAt.localeCompare(a.actualAt));
  return (
    <div className="page eq bd">
      <PageTitle icon={<History size={20} strokeWidth={1.5} />} title={<>Service history <span className="muted-serif">{rows.length} completions.</span></>}
        sub="Completed PM with the policy revision it ran under and the next occurrence derived from it. Completion here is a labeled demo fixture until M05 and M08 supply verified results." />
      <PmTabs current="preventive/history" />
      <PmStrip />
      <section className="card">
        {rows.length ? <div className="tbl-wrap"><table className="tbl"><thead><tr><th>Completion</th><th>Occurrence</th><th>Asset</th><th>Policy</th><th>Due</th><th>Completed</th><th>Result</th><th>Next</th><th>Verification</th><th>Source</th></tr></thead><tbody>
          {rows.map((c) => { const inst = db.pmInstances.find((i) => i.id === c.occurrenceId); const pol = db.pmDefs.find((p) => p.id === c.policyId); return (
            <tr key={c.id}><td>{c.id}</td><td><OccLink id={c.occurrenceId} /></td><td>{inst ? <AssetLink id={inst.assetId} /> : '—'}</td><td><PolicyLink p={pol} /></td><td>{fmtDay(ms(c.dueAt))}</td>
              <td>{fmtDateTime(c.actualAt)}{c.actualMeter != null ? ` · ${c.actualMeter} h` : ''}</td><td>{c.onTime ? 'On time' : `${c.lateDays} d late`}</td>
              <td>{c.nextOccurrenceId ? <OccLink id={c.nextOccurrenceId} /> : <span className="faint">{c.nextNote}</span>}</td><td>{c.verification}</td><td>{c.source}</td></tr>); })}
        </tbody></table></div> : <Empty>No completed PM yet.</Empty>}
        {!can(user.role, 'pm.completion.record') && <p className="faint" style={{ fontSize: 12 }}>Recording a completion fixture requires a maintenance manager or quality role.</p>}
      </section>
    </div>
  );
}

export function PmExceptions() {
  const db = useDb();
  const { user, requestAction } = useApp();
  const open = db.pmExceptions.filter((e) => e.status !== 'Resolved').sort((a, b) => a.severity.localeCompare(b.severity));
  const closed = db.pmExceptions.filter((e) => e.status === 'Resolved');
  const slots = db.pmProposals.filter((p) => p.status === 'Awaiting approval');
  const pols = db.pmDefs.filter((p) => p.state === 'Pending approval');
  const ens = db.pmEnrollments.filter((e) => e.state === 'Pending approval');
  return (
    <div className="page eq bd">
      <PageTitle icon={<AlertTriangle size={20} strokeWidth={1.5} />} title={<>Exceptions &amp; approvals <span className="muted-serif">{open.length} open.</span></>}
        sub="Data gaps, suspect meters, deferral requests and items waiting on a decision. Each exception shows the facts, the next step and its owner." />
      <PmTabs current="preventive/exceptions" />
      <PmStrip />
      <section className="card"><h3>Exceptions</h3>
        {open.length ? <div className="tbl-wrap"><table className="tbl"><thead><tr><th>Exception</th><th>Kind</th><th>Severity</th><th>Asset</th><th>Detail</th><th>Next step</th><th>Status</th><th /></tr></thead><tbody>
          {open.map((e) => (
            <tr key={e.id}><td>{e.id}</td><td>{e.kind}</td><td><span className={`badge sev-${e.severity}`}>{e.severity}</span></td><td><AssetLink id={e.assetId} />{e.occurrenceId ? <> <OccLink id={e.occurrenceId} /></> : null}</td>
              <td>{e.detail}<div className="faint" style={{ fontSize: 11 }}>{e.facts.join(' · ')}</div></td><td>{e.nextStep}</td><td>{e.status}{e.ownerUserId ? ` · ${userName(db, e.ownerUserId)}` : ''}</td>
              <td><div style={{ display: 'flex', gap: 6 }}>
                {e.kind === 'Deferral request' && e.status === 'Open' && can(user.role, 'pm.policy.approve') && <button className="btn sm primary" onClick={() => requestAction({ input: { actionType: 'pm_decide_deferral', target: { kind: 'pmException', id: e.id }, params: { decision: 'Route', note: '' } }, title: e.id })}>Decide</button>}
                {e.status === 'Open' && e.kind !== 'Deferral request' && can(user.role, 'pm.acknowledge') && <button className="btn sm" onClick={() => requestAction({ input: { actionType: 'pm_ack_exception', target: { kind: 'pmException', id: e.id } }, title: e.id })}>Acknowledge</button>}
              </div></td></tr>))}
        </tbody></table></div> : <Empty>No open PM exceptions.</Empty>}
        {closed.length ? <p className="faint" style={{ fontSize: 12 }}>{closed.length} resolved exception(s) are kept in the audit trail.</p> : null}
      </section>
      <section className="card"><h3>Waiting for approval</h3>
        {slots.length + pols.length + ens.length === 0 ? <Empty>Nothing is waiting for approval.</Empty> : <ul className="plain">
          {pols.map((p) => <li key={p.id}>Policy <a href={`#preventive/policies/${encodeURIComponent(p.id)}`}>{p.code} r{p.revision}</a> awaits review.</li>)}
          {ens.map((e) => <li key={e.id}>Enrollment {e.id} for <AssetLink id={e.assetId} /> awaits approval{can(user.role, 'pm.enroll') && <> <button className="btn sm primary" onClick={() => requestAction({ input: { actionType: 'pm_approve_enrollment', target: { kind: 'pmEnrollment', id: e.id } }, title: e.id })}>Approve</button></>}.</li>)}
          {slots.map((s) => <li key={s.id}>Slot proposal {s.id} for <OccLink id={s.occurrenceId} /> on {fmtDay(ms(s.slotStart))}{can(user.role, 'assignment.approve') && <> <button className="btn sm primary" onClick={() => requestAction({ input: { actionType: 'pm_decide_slot', target: { kind: 'pmProposal', id: s.id }, params: { decision: 'Confirm' } }, title: s.id })}>Confirm</button> <button className="btn sm" onClick={() => requestAction({ input: { actionType: 'pm_decide_slot', target: { kind: 'pmProposal', id: s.id }, params: { decision: 'Reject' } }, title: s.id })}>Reject</button></>}</li>)}
        </ul>}
      </section>
    </div>
  );
}

export function PmAutomation() {
  const db = useDb();
  const { user, toast } = useApp();
  const rules = db.automationRules.filter((r) => r.id === 'AR-04' || /^AR-2[3-7]$/.test(r.id));
  const runs = [...db.pmRuns].sort((a, b) => b.at.localeCompare(a.at)).slice(0, 40);
  const run = (fn: () => string) => { try { toast('ok', fn()); } catch (e) { toast('err', e instanceof ActionError ? e.message : String(e)); } };
  const ok = can(user.role, 'pm.evaluate');
  const cross = () => run(() => {
    const a = db.assets.find((x) => x.id === 'GPU-022');
    const r = processMeterEvent(user, { assetId: 'GPU-022', value: (a?.meterHours ?? 0) + 1, sourceRef: `auto-GPU-022-${db.dataVersion}`, source: 'Fleet telemetry' });
    return `Reading ${r.outcome.toLowerCase()}. ${r.qualified.length ? `${r.qualified.join(', ')} qualified` : 'No threshold reached'}${r.jobs.length ? `; ${r.jobs.join(', ')} drafted once` : ''}.`;
  });
  const inject = (k: 'wrong_unit' | 'rollback' | 'future') => run(() => { const r = demoMeterScenario(user, k, 'GPU-022'); return `Injected ${k.replace('_', ' ')}: ${r.outcome}${r.held?.length ? ` (${r.held.join(' ')})` : ''}. The reading was not used for PM.`; });
  return (
    <div className="page eq bd">
      <PageTitle icon={<Workflow size={20} strokeWidth={1.5} />} title={<>PM automation <span className="muted-serif">{runs.length} recent runs.</span></>}
        sub="Rules that evaluate due status, qualify meter crossings and draft jobs once. The scheduler and telemetry are simulated in this prototype." />
      <PmTabs current="preventive/automation" />
      <PmStrip />
      <section className="card"><h3>Rules</h3>
        <div className="tbl-wrap"><table className="tbl"><thead><tr><th>Rule</th><th>Name</th><th>Module</th><th>Enabled</th><th>Description</th></tr></thead><tbody>
          {rules.map((r) => <tr key={r.id}><td>{r.id}</td><td>{r.name}</td><td>{r.module}</td><td>{r.enabled ? 'On' : 'Off'}</td><td>{r.action}</td></tr>)}
        </tbody></table></div>
      </section>
      <section className="card"><h3>Demo controls <b className="sim">Simulated</b></h3>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <button className="btn primary" disabled={!ok} onClick={() => run(() => { const s = runPmEvaluation(user); return `Evaluation: ${s.jobsDrafted.length} job draft(s), ${s.notified} notification(s), ${s.noOps} no-op(s), ${s.exceptionsRaised} exception(s) raised.`; })}>Run demo evaluation</button>
          <button className="btn" disabled={!ok} onClick={cross}>GPU-022 meter crossing (replayable)</button>
          <button className="btn" disabled={!ok} onClick={() => inject('wrong_unit')}>Inject wrong unit</button>
          <button className="btn" disabled={!ok} onClick={() => inject('rollback')}>Inject meter rollback</button>
          <button className="btn" disabled={!ok} onClick={() => inject('future')}>Inject future timestamp</button>
          <button className="btn" disabled={!can(user.role, 'demo.reset')} onClick={() => run(() => { advanceClock(user, 24); return 'Demo clock advanced by 24 hours.'; })}>Advance clock 24 h</button>
        </div>
        {!ok && <p className="faint" style={{ fontSize: 12 }}>Your role cannot run PM automation.</p>}
      </section>
      <section className="card"><h3>Run history</h3>
        {runs.length ? <div className="tbl-wrap"><table className="tbl"><thead><tr><th>Run</th><th>When</th><th>Rule</th><th>Outcome</th><th>Occurrence</th><th>Detail</th><th>Retries</th></tr></thead><tbody>
          {runs.map((r) => <tr key={r.id}><td>{r.id}</td><td>{fmtDateTime(r.at)}</td><td>{r.ruleId} r{r.ruleRevision}</td><td>{r.outcome}</td><td>{r.occurrenceId ? <OccLink id={r.occurrenceId} /> : '—'}</td><td>{r.detail}</td><td>{r.retries}</td></tr>)}
        </tbody></table></div> : <Empty>No runs yet.</Empty>}
      </section>
    </div>
  );
}
