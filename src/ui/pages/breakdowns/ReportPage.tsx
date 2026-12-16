import { AlertTriangle, Bot, CheckCircle2, FileUp, Mic, PlusCircle, ScanLine, Send, Sparkles, XCircle } from 'lucide-react';
import { useMemo, useRef, useState } from 'react';
import { nowISO } from '../../../domain/clock';
import { can } from '../../../domain/rbac';
import type { FaultReport, IncidentCategory, IncidentImpact, ReportChannel } from '../../../domain/types';
import { INTAKE_SAMPLES } from '../../../data/seed-incidents';
import { extractIntake, type IntakeSuggestion } from '../../../ai/incident-agents';
import { ActionError } from '../../../services/errors';
import { previewReportIntake, submitFaultReport, type ReportInput } from '../../../services/incidents';
import { useApp, useDb } from '../../app-state';
import { SimTag } from '../../components/primitives';
import { ModeStrip, PageTitle, siteName } from '../equipment/common';
import { BdTabs, isReporterOnly } from './common';

const CATEGORIES: IncidentCategory[] = ['Electrical output', 'Drive / traction', 'Hydraulic', 'Conveyor', 'Structural / body', 'Cooling', 'Safety equipment', 'Engine', 'Other / unclassified'];
const IMPACTS: { v: IncidentImpact; l: string }[] = [
  { v: 'Unavailable', l: 'Cannot be used' }, { v: 'Reduced availability', l: 'Usable with reduced performance' }, { v: 'Uncertain', l: 'Not sure' }, { v: 'No operational impact', l: 'No operational impact' },
];
const kindOf = (type: string): FaultReport['attachments'][number]['kind'] => (type.startsWith('image/') ? 'photo' : type.startsWith('audio/') ? 'voice' : 'document');
const newKey = () => `rpt-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;

export default function ReportPage() {
  const db = useDb();
  const { user, toast } = useApp();
  const defaultChannel: ReportChannel = user.role === 'customer' ? 'Customer portal' : user.role === 'technician' ? 'Technician mobile' : user.role === 'supervisor' ? 'Supervisor' : 'Service desk';
  const empty = { channel: defaultChannel as ReportChannel, assetText: '', location: '', observedAt: '', symptom: '', category: '' as '' | IncidentCategory, impact: 'Uncertain' as IncidentImpact, contactPreference: 'In-app' as NonNullable<FaultReport['contactPreference']>, statusAsReported: '' };
  const [form, setForm] = useState(empty);
  const [files, setFiles] = useState<FaultReport['attachments']>([]);
  const [note, setNote] = useState('');
  const [transcriptSim, setTranscriptSim] = useState(false);
  const [sugg, setSugg] = useState<IntakeSuggestion | null>(null);
  const [accepted, setAccepted] = useState<boolean | undefined>(undefined);
  const [key, setKey] = useState(newKey);
  const [receipt, setReceipt] = useState<{ id: string; routing: string; incidentId?: string; replayed: boolean } | null>(null);
  const [err, setErr] = useState('');
  const [touched, setTouched] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const voiceSupported = typeof window !== 'undefined' && ('SpeechRecognition' in window || 'webkitSpeechRecognition' in window);

  const input: ReportInput = {
    channel: form.channel, assetText: form.assetText.trim() || undefined, location: form.location.trim() || undefined,
    observedAt: form.observedAt ? new Date(form.observedAt).toISOString() : undefined, symptom: form.symptom, category: form.category || undefined, impact: form.impact,
    contactPreference: form.contactPreference, statusAsReported: form.statusAsReported || undefined, attachments: files, transcript: note.trim() || undefined, transcriptSimulated: transcriptSim || undefined,
    aiAccepted: accepted, submitKey: key,
  };
  const pre = useMemo(() => previewReportIntake(db, user, input), [db, user, JSON.stringify(input)]); // eslint-disable-line react-hooks/exhaustive-deps
  const set = (p: Partial<typeof form>) => setForm((f) => ({ ...f, ...p }));

  if (!can(user.role, 'incident.report')) {
    return <div className="page eq"><div className="card" role="alert"><h2 style={{ margin: 0 }}>Reporting not available</h2><p className="muted">Your role cannot submit fault reports.</p></div></div>;
  }

  const extract = () => {
    if (note.trim().length < 10) { setErr('Add a note or choose a demo transcript first.'); return; }
    setErr('');
    setSugg(extractIntake(note, form.assetText));
    setAccepted(undefined);
  };
  const apply = () => {
    if (!sugg) return;
    set({
      assetText: form.assetText || sugg.assetCode || '', location: form.location || (sugg.location ? sugg.location.replace(/\b\w/g, (c) => c.toUpperCase()) : ''),
      symptom: form.symptom || note.trim(), category: form.category || sugg.category, impact: form.impact === 'Uncertain' ? sugg.impact : form.impact,
    });
    setAccepted(true);
    toast('info', 'Suggestions applied. Review every field before submitting; the original note is kept.');
  };
  const onFiles = (list: FileList | null) => {
    if (!list) return;
    const add = [...list].map((f) => ({ name: f.name, type: f.type || 'unknown', sizeKb: Math.ceil(f.size / 1024), kind: kindOf(f.type) }));
    setFiles((x) => [...x, ...add].slice(0, 6));
    if (fileRef.current) fileRef.current.value = '';
  };
  const submit = () => {
    setTouched(true);
    if (!pre.ok) return;
    try {
      const r = submitFaultReport(user, input);
      setReceipt({ id: r.report.id, routing: r.routing, incidentId: r.incidentId, replayed: r.replayed });
      toast('ok', `Report ${r.report.id} received.`);
    } catch (e) {
      setErr(e instanceof ActionError ? e.message : String(e));
    }
  };
  const again = () => { setForm(empty); setFiles([]); setNote(''); setSugg(null); setAccepted(undefined); setReceipt(null); setTouched(false); setErr(''); setKey(newKey()); };
  const assetOptions = db.assets.filter((a) => a.lifecycle === 'Active' && (user.role === 'customer' ? a.customerId === user.customerScope : user.siteScope === 'all' || user.siteScope.includes(a.siteId)));

  if (receipt) {
    return (
      <div className="page eq bd">
        <PageTitle icon={<CheckCircle2 size={20} strokeWidth={1.5} />} title={receipt.replayed ? 'Already received' : 'Report received'} sub={`Receipt ${receipt.id} · ${new Date(nowISO()).toLocaleString('en-GB', { timeZone: 'Asia/Riyadh' })} (demo clock)`} />
        <BdTabs current="breakdowns/new" />
        <section className="card receipt" role="status">
          <div className="receipt-id mono">{receipt.id}</div>
          <p>{receipt.routing}</p>
          <ul className="blist">
            <li>Equipment status was not changed. A supervisor validates the impact during triage.</li>
            <li>No work order was created. A corrective job is drafted only after triage, with a preview.</li>
            {files.length > 0 && <li>{files.length} attachment{files.length > 1 ? 's' : ''} recorded as metadata only (demo; files are not uploaded).</li>}
          </ul>
          <div className="row-actions">
            {receipt.incidentId && !isReporterOnly(user.role) && <a className="btn primary" href={`#breakdowns/${receipt.incidentId}`}>Open incident {receipt.incidentId}</a>}
            {receipt.incidentId && user.role === 'customer' && <a className="btn primary" href={`#breakdowns/${receipt.incidentId}`}>View case {receipt.incidentId}</a>}
            <a className="btn" href="#breakdowns">{isReporterOnly(user.role) ? 'My reports' : 'Incident queue'}</a>
            <button className="btn" onClick={again}><PlusCircle size={15} />Report another</button>
          </div>
        </section>
      </div>
    );
  }

  const fieldErr = (k: string) => (touched || (k === 'asset' && form.assetText) || (k === 'attachments' && files.length)) && pre.errors[k] ? <span className="field-err" role="alert">{pre.errors[k]}</span> : null;

  return (
    <div className="page eq bd">
      <PageTitle icon={<PlusCircle size={20} strokeWidth={1.5} />} title="Report a fault"
        sub={user.role === 'customer' ? 'Tell us what you observed. We confirm the equipment and impact; nothing changes until our team reviews it.' : 'Record what was observed. Submitting creates a receipt and routes it for triage. It never changes equipment status or creates a work order.'} />
      <BdTabs current="breakdowns/new" />
      {!isReporterOnly(user.role) && <ModeStrip />}

      <div className="report-layout">
        <section className="card" aria-label="Report form">
          <div className="form-grid">
            {!isReporterOnly(user.role) && (
              <label>Channel<select className="select" value={form.channel} onChange={(e) => set({ channel: e.target.value as ReportChannel })}>
                {(['Service desk', 'Supervisor', 'Technician mobile'] as ReportChannel[]).map((c) => <option key={c}>{c}</option>)}</select></label>
            )}
            <label>Equipment ID or QR token<span className="input-row"><input className="input mono" list="bd-assets" placeholder={user.role === 'customer' ? 'e.g. GPU-024 (leave blank if unsure)' : 'e.g. BTT-106 or scan'} value={form.assetText} onChange={(e) => set({ assetText: e.target.value })} aria-invalid={!!pre.errors.asset} />
              <a className="btn icon" href="#equipment/lookup" title="Scan a QR label (opens lookup)" aria-label="Scan QR label"><ScanLine size={15} /></a></span>
              <datalist id="bd-assets">{assetOptions.map((a) => <option key={a.id} value={a.id}>{a.model} · {siteName(db, a.siteId)}</option>)}</datalist>
              {fieldErr('asset')}{pre.asset && <span className="field-ok"><CheckCircle2 size={12} /> {pre.asset.id} · {pre.asset.model} · {siteName(db, pre.asset.siteId)}</span>}</label>
            <label>Location<input className="input" placeholder="e.g. Stand 14, Workshop A1" value={form.location} onChange={(e) => set({ location: e.target.value })} /></label>
            <label>When was it observed?<input className="input" type="datetime-local" value={form.observedAt} onChange={(e) => set({ observedAt: e.target.value })} />{fieldErr('observedAt')}<span className="faint" style={{ fontSize: 11.5 }}>Leave blank to use the time of submission</span></label>
            <label className="full">What did you observe? (required)<textarea className="input" rows={3} placeholder="Describe the symptom in your own words. No diagnosis needed." value={form.symptom} onChange={(e) => set({ symptom: e.target.value })} aria-invalid={touched && !!pre.errors.symptom} />{fieldErr('symptom')}</label>
            <label>Operational impact<select className="select" value={form.impact} onChange={(e) => set({ impact: e.target.value as IncidentImpact })}>{IMPACTS.map((i) => <option key={i.v} value={i.v}>{i.l}</option>)}</select></label>
            <label>Category (optional)<select className="select" value={form.category} onChange={(e) => set({ category: e.target.value as IncidentCategory })}><option value="">Let the team classify</option>{CATEGORIES.map((c) => <option key={c}>{c}</option>)}</select></label>
            <label>Status as you saw it (optional)<input className="input" placeholder="e.g. Tagged out by the operator" value={form.statusAsReported} onChange={(e) => set({ statusAsReported: e.target.value })} /></label>
            <label>How should we contact you?<select className="select" value={form.contactPreference} onChange={(e) => set({ contactPreference: e.target.value as typeof form.contactPreference })}>{['In-app', 'Phone (demo)', 'Email (demo)'].map((c) => <option key={c}>{c}</option>)}</select></label>
            <div className="full">
              <div className="f-lbl">Photos, documents or voice notes (optional)</div>
              <div className="attach-row">
                <button type="button" className="btn" onClick={() => fileRef.current?.click()}><FileUp size={15} />Add files</button>
                <input ref={fileRef} type="file" multiple hidden accept="image/jpeg,image/png,application/pdf,audio/*" onChange={(e) => onFiles(e.target.files)} />
                <span className="faint" style={{ fontSize: 12 }}>JPEG, PNG, PDF or audio, up to 10 MB each. Demo: only file name, type and size are recorded.</span>
              </div>
              {files.length > 0 && <ul className="file-list">{files.map((f, i) => <li key={i}><span className="mono">{f.name}</span> <span className="faint">{f.type} · {f.sizeKb} KB</span><button className="linkbtn" onClick={() => setFiles((x) => x.filter((_, j) => j !== i))}>Remove</button></li>)}</ul>}
              {fieldErr('attachments')}
            </div>
          </div>
          {fieldErr('form')}
          {err && <div className="callout err" role="alert"><XCircle size={14} /> {err}</div>}
          <div className="route-box" aria-live="polite">
            <div className="section-l">What happens when you submit</div>
            <p style={{ margin: '4px 0' }}>{pre.route}</p>
            {pre.missing.length > 0 && <p className="faint" style={{ margin: 0, fontSize: 12.5 }}>Missing facts: {pre.missing.join(', ')}. You can still submit; the team will follow up.</p>}
            <p className="faint" style={{ margin: 0, fontSize: 12.5 }}>{pre.note}</p>
          </div>
          <div className="row-actions" style={{ justifyContent: 'flex-end' }}>
            <button className="btn" onClick={again}>Clear</button>
            <button className="btn primary" onClick={submit} disabled={touched && !pre.ok}><Send size={15} />Submit report</button>
          </div>
        </section>

        <aside className="card ai-intake" aria-label="AI intake assistant">
          <div className="card-h"><h2><Bot size={16} /> Intake assistant</h2><SimTag /></div>
          <p className="faint" style={{ fontSize: 12.5, marginTop: 0 }}>Paste a note or use a demo transcript. The assistant suggests fields from the wording only; you confirm each one. It never diagnoses or gives repair steps.</p>
          <div className="voice-row">
            <button className="btn" disabled={!voiceSupported} title={voiceSupported ? 'Voice capture is disabled in this demo; use a transcript' : 'Voice capture is not supported in this browser'} onClick={() => toast('info', 'Live voice capture is not enabled in this prototype. Use a demo transcript.')}><Mic size={15} />Record voice</button>
            <span className="faint" style={{ fontSize: 12 }}>{voiceSupported ? 'Speech-to-text is not connected in this prototype.' : 'Voice capture is not supported here.'} Use a demo transcript instead.</span>
          </div>
          <label className="f-lbl" style={{ marginTop: 8 }}>Demo transcript
            <select className="select" value="" onChange={(e) => { const s = INTAKE_SAMPLES.find((x) => x.id === e.target.value); if (s) { setNote(s.text); setTranscriptSim(true); if (!isReporterOnly(user.role)) set({ channel: s.channel === 'Customer portal' ? form.channel : s.channel }); setSugg(null); } }}>
              <option value="">Choose a sample…</option>{INTAKE_SAMPLES.filter((s) => user.role !== 'customer' || s.channel === 'Customer portal').map((s) => <option key={s.id} value={s.id}>{s.label}</option>)}</select></label>
          <label className="f-lbl">Note or transcript<textarea className="input" rows={5} value={note} onChange={(e) => { setNote(e.target.value); setTranscriptSim(false); }} placeholder="e.g. GPU zero two four at workshop A1, output dropped around seven forty…" /></label>
          {transcriptSim && <div className="faint" style={{ fontSize: 11.5 }}>Simulated transcript (synthetic demo text, not a recording).</div>}
          <button className="btn" onClick={extract}><Sparkles size={15} />Suggest fields</button>
          {sugg && (
            <div className="sugg">
              <div className="section-l">Suggestions to confirm</div>
              <dl className="sugg-dl">
                <dt>Title</dt><dd>{sugg.title}</dd>
                <dt>Equipment</dt><dd className="mono">{sugg.assetCode ?? <span className="faint">Not found in the note</span>}</dd>
                <dt>Location</dt><dd>{sugg.location ?? <span className="faint">Not stated</span>}</dd>
                <dt>Observed</dt><dd>{sugg.observedTime ?? <span className="faint">Not stated</span>}</dd>
                <dt>Category</dt><dd>{sugg.category} <span className="faint">(routing only)</span></dd>
                <dt>Impact</dt><dd>{sugg.impact}</dd>
              </dl>
              <p className="faint" style={{ fontSize: 12, margin: '4px 0' }}>{sugg.urgencyHint}</p>
              {sugg.evidence.length > 0 && <div className="evid">{sugg.evidence.map((e) => <span key={e.field + e.quote} className="chip">{e.field}: “{e.quote}”</span>)}</div>}
              {sugg.missing.length > 0 && <p style={{ fontSize: 12.5, margin: '6px 0' }}><AlertTriangle size={12} /> Missing: {sugg.missing.join(', ')}</p>}
              {sugg.hazardNote && <div className="callout warn"><AlertTriangle size={14} /> {sugg.hazardNote}</div>}
              <div className="row-actions">
                <button className="btn primary sm" onClick={apply}>Apply to form</button>
                <button className="btn sm" onClick={() => { setAccepted(false); setSugg(null); }}>Dismiss</button>
              </div>
              <p className="faint" style={{ fontSize: 11.5, margin: 0 }}>{sugg.limitations.join(' ')}</p>
            </div>
          )}
        </aside>
      </div>
    </div>
  );
}
