import { ChevronLeft, ChevronRight, Play, X } from 'lucide-react';
import { useSyncExternalStore } from 'react';
import { store } from '../../data/store';
import { availabilityCounts, openIncidents, openWorkOrders } from '../../domain/metrics';
import { ActionError } from '../../services/errors';
import { demoFleetEvents, ingestFleetEvent } from '../../services/operations';
import { useApp, useDb } from '../app-state';

interface Tour { step: number; base?: { breakdowns: number; unavailable: number; jobs: number }; newFault?: string }
let tour: Tour | null = null;
const subs = new Set<() => void>();
const set = (t: Tour | null) => { tour = t; subs.forEach((f) => f()); };
const useTour = () => useSyncExternalStore((cb) => { subs.add(cb); return () => { subs.delete(cb); }; }, () => tour);
export const startGuidedDemo = () => { location.hash = 'operations'; set({ step: 0 }); };

const STEPS = [
  { title: 'Follow one breakdown', body: 'In four short steps you will see a breakdown reported, triaged, turned into a job, and reflected back on the Command Center.', go: 'operations' },
  { title: '1 · A breakdown is reported', body: 'A fleet alert arrives. Press the button to replay it: the asset is marked as broken down and a new incident opens for triage.', go: 'breakdowns' },
  { title: '2 · A supervisor triages it', body: 'Open the new incident under "Needs triage" and press "Review and confirm triage". You confirm priority and impact; nothing changes without you.', go: 'breakdowns/triage' },
  { title: '3 · A repair job is created', body: 'On the Recovery page, each triaged incident shows its linked job, technicians and parts. Open the incident and create or link the repair job.', go: 'breakdowns/recovery' },
  { title: '4 · The Command Center updates', body: 'Back on the Command Center the numbers now include your incident.', go: 'operations' },
];

export function GuidedDemoHost() {
  const t = useTour();
  const db = useDb();
  const { user, scope, toast } = useApp();
  if (!t) return null;
  const s = STEPS[t.step];
  const now = { breakdowns: openIncidents(db, scope).length, unavailable: availabilityCounts(db, scope).unavailable, jobs: openWorkOrders(db, scope).length };
  const goTo = (n: number) => { const ns = Math.max(0, Math.min(STEPS.length - 1, n)); location.hash = STEPS[ns].go; set({ ...t, step: ns, base: t.base ?? (ns > 0 ? now : undefined) }); };
  const replay = () => {
    const base = t.base ?? now;
    try {
      const r = ingestFleetEvent(user, demoFleetEvents(store.get()).newAlert);
      if (r.outcome === 'recorded') { toast('warn', `Alert received: ${r.assetId} set to Breakdown, incident ${r.faultId} opened.`); set({ ...t, base, newFault: r.faultId }); }
      else if (r.outcome === 'duplicate') toast('info', 'This demo alert was already replayed. Reset demo data in Demo settings to run it again.');
      else toast('err', `Event rejected: ${r.reason}`);
    } catch (e) { toast('err', e instanceof ActionError ? e.message : (e as Error).message); }
  };
  return (
    <aside className="tour" role="dialog" aria-label="Guided demo">
      <div className="tour-h"><span className="tour-n">Guided demo · {t.step + 1} of {STEPS.length}</span><button className="btn icon ghost sm" aria-label="Close guided demo" onClick={() => set(null)}><X size={14} /></button></div>
      <h3>{s.title}</h3>
      <p>{s.body}</p>
      {t.step === 1 && <button className="btn primary sm" onClick={replay} disabled={!!t.newFault}>{t.newFault ? `Incident ${t.newFault} opened` : 'Replay fleet alert'}</button>}
      {t.step === 4 && t.base && (
        <div className="tour-cmp">
          {([['Open breakdowns', t.base.breakdowns, now.breakdowns], ['Unavailable assets', t.base.unavailable, now.unavailable], ['Open work orders', t.base.jobs, now.jobs]] as const).map(([l, a, b]) => (
            <div key={l}><span>{l}</span><b>{a} → {b}</b></div>))}
        </div>)}
      <div className="tour-f">
        <button className="btn sm ghost" onClick={() => goTo(t.step - 1)} disabled={t.step === 0}><ChevronLeft size={14} />Back</button>
        {t.step < STEPS.length - 1 ? <button className="btn sm primary" onClick={() => goTo(t.step + 1)}>{t.step === 0 ? 'Start' : 'Next'}<ChevronRight size={14} /></button> : <button className="btn sm primary" onClick={() => set(null)}>Finish</button>}
      </div>
    </aside>
  );
}

export function GuidedDemoButton() {
  return <button className="btn" onClick={startGuidedDemo}><Play size={14} />Guided demo</button>;
}
