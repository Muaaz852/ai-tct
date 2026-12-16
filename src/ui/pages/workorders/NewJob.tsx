import { FilePlus2, Sparkles } from 'lucide-react';
import { useState } from 'react';
import { fmtDay, ms } from '../../../domain/clock';
import { incidentState } from '../../../domain/incidents';
import { can, siteScope } from '../../../domain/rbac';
import type { WOSource, WOType } from '../../../domain/types';
import { existingJobFor, PRIORITY_LABEL, templatesFor } from '../../../domain/workorders';
import { WO_TYPES } from '../../../services/workorders';
import { useApp, useDb } from '../../app-state';
import { Empty } from '../../components/primitives';
import { PageTitle, siteName } from '../equipment/common';
import { WoLink, WoStrip, WoTabs } from './common';

const SOURCES: WOSource[] = ['Manual request', 'Incident', 'PM occurrence', 'Service request', 'Follow-up'];

/** S03: create a draft job from a request, incident, PM occurrence, service request or follow-up. Always a preview; never auto-dispatched. */
export default function NewJob() {
  const db = useDb();
  const { user, requestAction, openDrawer } = useApp();
  const pre = new URLSearchParams(location.hash.split('?')[1] ?? '');
  const sites = siteScope(user, db);
  const assets = db.assets.filter((a) => a.lifecycle === 'Active' && sites.includes(a.siteId));
  const [assetId, setAsset] = useState(pre.get('asset') ?? '');
  const [source, setSource] = useState<WOSource>((pre.get('fault') ? 'Incident' : pre.get('pm') ? 'PM occurrence' : 'Manual request'));
  const [link, setLink] = useState(pre.get('fault') ?? pre.get('pm') ?? '');
  const [type, setType] = useState<WOType>(pre.get('pm') ? 'Preventive' : 'Corrective');
  const [priority, setPriority] = useState('P3');
  const [title, setTitle] = useState('');
  const [scope, setScope] = useState('');
  const [est, setEst] = useState(2);
  const [templateId, setTemplate] = useState('');
  const [reason, setReason] = useState('');
  const asset = db.assets.find((a) => a.id === assetId);
  const canCreate = can(user.role, 'wo.createDraft') || (type === 'Preventive' && can(user.role, 'wo.createPmDraft'));

  const options: { id: string; label: string }[] = !asset ? [] :
    source === 'Incident' ? db.faults.filter((f) => f.assetId === asset.id && !['Resolved', 'Cancelled / Duplicate'].includes(incidentState(db, f))).map((f) => ({ id: f.id, label: `${f.id} · ${f.severity} · ${f.symptom.slice(0, 60)}` }))
    : source === 'PM occurrence' ? db.pmInstances.filter((i) => i.assetId === asset.id && i.status === 'Scheduled').map((i) => ({ id: i.id, label: `${i.id} · due ${fmtDay(ms(i.dueAt))}` }))
    : source === 'Service request' ? db.serviceRequests.filter((r) => r.assetId === asset.id).map((r) => ({ id: r.id, label: `${r.id} · ${r.summary.slice(0, 60)}` }))
    : source === 'Follow-up' ? db.workOrders.filter((w) => w.assetId === asset.id && w.status === 'Closed').map((w) => ({ id: w.id, label: `${w.id} · ${w.title}` })) : [];
  const dup = asset ? existingJobFor(db, { assetId: asset.id, faultId: source === 'Incident' ? link : undefined, pmInstanceId: source === 'PM occurrence' ? link : undefined, serviceRequestId: source === 'Service request' ? link : undefined }) : undefined;
  const tpls = asset ? templatesFor(db, asset.typeId, type) : [];
  const params = {
    assetId, type, priority, title, scope, estimatedHours: est, source, templateId: templateId || undefined, originalReport: source === 'Incident' ? db.faults.find((f) => f.id === link)?.symptom : title,
    faultId: source === 'Incident' ? link : undefined, pmInstanceId: source === 'PM occurrence' ? link : undefined, serviceRequestId: source === 'Service request' ? link : undefined, reworkOf: source === 'Follow-up' ? link : undefined,
    distinctScopeReason: reason || undefined,
  };
  const prefill = () => {
    const f = db.faults.find((x) => x.id === link);
    const i = db.pmInstances.find((x) => x.id === link);
    if (f) { setTitle(f.symptom.slice(0, 70)); setScope(`Diagnose and repair: ${f.symptom}. Confirm safe operation before submitting.`); setPriority(f.severity === 'Critical' ? 'P1' : f.severity === 'Major' ? 'P2' : 'P3'); setType('Corrective'); }
    if (i) { setTitle(`Planned service ${i.id}`); setScope(`Perform the approved preventive service for occurrence ${i.id} using the bound template.`); setType('Preventive'); }
    if (!templateId && tpls[0]) setTemplate(tpls[0].id);
  };

  return (
    <div className="page eq bd">
      <PageTitle icon={<FilePlus2 size={20} strokeWidth={1.5} />} title="New job draft" sub="Creates a Draft only. Triage confirms priority and template; assignment is a separate, previewed step."
        actions={<button className="btn" onClick={() => openDrawer({ type: 'copilot', question: `Create a corrective work order for ${assetId || 'GPU-024'}` })}><Sparkles size={15} />Draft with Copilot</button>} />
      <WoTabs current="work-orders/new" />
      <WoStrip />
      {!canCreate && <div className="callout warn">Your role can view this form but cannot create {type === 'Preventive' ? 'preventive' : ''} job drafts. Confirm will be refused.</div>}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(340px, 1fr))', gap: 12 }}>
        <section className="card" aria-label="Job details">
          <div className="form-grid">
            <label>Asset<select className="select" value={assetId} onChange={(e) => { setAsset(e.target.value); setLink(''); setTemplate(''); }}>
              <option value="">Choose…</option>{assets.map((a) => <option key={a.id} value={a.id}>{a.id} · {a.model} · {siteName(db, a.siteId).replace('Demo ', '')} · {a.availability}</option>)}</select></label>
            <label>Source<select className="select" value={source} onChange={(e) => { setSource(e.target.value as WOSource); setLink(''); }}>{SOURCES.map((s) => <option key={s}>{s}</option>)}</select></label>
            {source !== 'Manual request' && <label className="full">Linked {source.toLowerCase()}<select className="select" value={link} onChange={(e) => setLink(e.target.value)} disabled={!asset}>
              <option value="">{asset ? (options.length ? 'Choose…' : 'None open on this asset') : 'Choose an asset first'}</option>{options.map((o) => <option key={o.id} value={o.id}>{o.label}</option>)}</select></label>}
            {link && <div className="full"><button className="btn sm" onClick={prefill}>Prefill from {link}</button> <span className="faint" style={{ fontSize: 12 }}>Copies recorded facts only; review before preview.</span></div>}
            <label>Job type<select className="select" value={type} onChange={(e) => { setType(e.target.value as WOType); setTemplate(''); }}>{WO_TYPES.map((t) => <option key={t}>{t}</option>)}</select></label>
            <label>Priority<select className="select" value={priority} onChange={(e) => setPriority(e.target.value)}>{Object.entries(PRIORITY_LABEL).map(([k, v]) => <option key={k} value={k}>{k} · {v}</option>)}</select></label>
            <label className="full">Title<input className="input" value={title} onChange={(e) => setTitle(e.target.value)} placeholder="e.g. Output voltage out of tolerance under load" /></label>
            <label className="full">Approved scope<textarea className="input" rows={3} value={scope} onChange={(e) => setScope(e.target.value)} placeholder="What the technician is authorized to do" /></label>
            <label>Planning estimate (h)<input className="input" type="number" min={0.5} max={24} step={0.5} value={est} onChange={(e) => setEst(Number(e.target.value))} /></label>
          </div>
          {dup && <div className="callout warn" style={{ marginTop: 8 }} role="alert">
            <b>{dup.id}</b> ({dup.status}) already covers this source. <WoLink id={dup.id} /> Open it instead{source === 'Incident' ? ', or record why this is a distinct scope:' : '.'}
            {source === 'Incident' && <input className="input" style={{ marginTop: 6 }} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Distinct scope reason (10+ characters)" />}
          </div>}
          <div style={{ display: 'flex', gap: 8, marginTop: 12 }}>
            <button className="btn primary" disabled={!asset} onClick={() => requestAction({ input: { actionType: 'wo_create_draft', target: { kind: 'new', id: 'workOrder' }, params }, title: `New ${type.toLowerCase()} job on ${assetId}` })}>Preview draft</button>
            <a className="btn" href="#work-orders">Cancel</a>
          </div>
        </section>
        <section className="card" aria-label="Approved templates">
          <div className="card-h"><h2>Approved templates</h2><span className="chip sim">Demo fixtures</span></div>
          {!asset ? <Empty>Choose an asset to see applicable templates.</Empty> : tpls.length ? (
            <div style={{ display: 'grid', gap: 8 }}>
              {tpls.map((t) => (
                <label key={t.id} className="card" style={{ padding: 8, display: 'block', fontWeight: 400, cursor: 'pointer', borderColor: templateId === t.id ? 'var(--accent)' : undefined }}>
                  <input type="radio" name="tpl" checked={templateId === t.id} onChange={() => setTemplate(t.id)} /> <b>{t.id}</b> {t.name}
                  <ul className="blist" style={{ marginTop: 6 }}>{t.tasks.map((k) => <li key={k.label}>{k.label}{k.required ? '' : ' (optional)'}{k.evidence ? ' · evidence required' : ''}</li>)}</ul>
                  <div className="faint" style={{ fontSize: 11 }}>Source {t.kbRef}. Synthetic steps, not OEM procedures.</div>
                </label>))}
              <button className="btn sm ghost" onClick={() => setTemplate('')}>No template yet (bind at triage)</button>
            </div>) : <Empty>No approved template for {asset.typeId} {type.toLowerCase()} jobs. Draft templates and superseded revisions are never offered.</Empty>}
        </section>
      </div>
    </div>
  );
}
