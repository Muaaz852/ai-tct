import { AlertTriangle, Bot, CheckCircle2, FileSearch, Plus, Sparkles, Wand2 } from 'lucide-react';
import { useMemo, useState } from 'react';
import { normalizeCode } from '../../../domain/equipment';
import { can, inScope, siteScope } from '../../../domain/rbac';
import type { Asset } from '../../../domain/types';
import { REGISTRATION_DOCS, ZONES } from '../../../data/seed-equipment';
import { extractRegistration, type ExtractedField } from '../../../ai/equipment-agents';
import { checkDuplicates, type RegistrationFields } from '../../../services/equipment';
import { useApp, useDb } from '../../app-state';
import { SimTag } from '../../components/primitives';
import { EqTabs, PageTitle, siteName } from './common';

type F = { code: string; modelId: string; serial: string; year: string; siteId: string; zone: string; customerId: string; ownership: Asset['ownership']; ownerOrg: string; externalId: string; warrantyEnd: string; description: string };

export default function Register() {
  const db = useDb();
  const { user, requestAction } = useApp();
  const sites = siteScope(user, db);
  const [f, setF] = useState<F>({ code: '', modelId: '', serial: '', year: '', siteId: sites[0], zone: ZONES[sites[0]][0], customerId: '', ownership: 'TCT owned', ownerOrg: 'TCT (demo organization)', externalId: '', warrantyEnd: '', description: '' });
  const [docId, setDocId] = useState(REGISTRATION_DOCS[0].id);
  const [ext, setExt] = useState<ReturnType<typeof extractRegistration> | null>(null);
  const [aiFields, setAiFields] = useState<Record<string, ExtractedField>>({});
  const [confirmed, setConfirmed] = useState<Record<string, boolean>>({});
  const model = db.assetModels.find((m) => m.id === f.modelId);
  const dups = useMemo(() => checkDuplicates(db, user, { code: normalizeCode(f.code), serial: f.serial, externalId: f.externalId, modelId: f.modelId }), [db, user, f.code, f.serial, f.externalId, f.modelId]);
  const set = (p: Partial<F>) => setF((x) => ({ ...x, ...p }));
  if (!can(user.role, 'asset.register')) return <div className="page eq"><div className="card" role="alert">Your role cannot register equipment. Registration is limited to Maintenance Managers and Supervisors.</div></div>;

  const extract = () => { const r = extractRegistration(db, docId); setExt(r); setConfirmed({}); };
  const apply = () => {
    if (!ext) return;
    const p: Partial<F> = {};
    const map: Record<string, ExtractedField> = {};
    for (const x of ext.fields) { if (x.value && x.field in f) { (p as Record<string, string>)[x.field] = x.value; map[x.field] = x; } }
    if (p.siteId && !sites.includes(p.siteId)) delete p.siteId;
    if (p.zone && !(ZONES[p.siteId ?? f.siteId] ?? []).includes(p.zone)) delete p.zone;
    set(p);
    setAiFields(map);
  };
  const aiTag = (k: string) => {
    const x = aiFields[k];
    if (!x) return null;
    const edited = String((f as Record<string, string>)[k]) !== x.value;
    return <span className={`ai-tag conf-${x.confidence}`} title={`${x.evidence}${x.note ? ` · ${x.note}` : ''}`}><Sparkles size={10} />{edited ? 'AI value edited' : `AI ${x.confidence.toLowerCase()} confidence`}</span>;
  };
  const extraction = Object.values(aiFields).map((x) => ({ field: x.field, value: x.value, confidence: x.confidence, corrected: String((f as Record<string, string>)[x.field]) !== x.value || !!confirmed[x.field] }));
  const submit = () => {
    const fields: RegistrationFields = { code: f.code, modelId: f.modelId, serial: f.serial, year: f.year ? Number(f.year) : undefined, siteId: f.siteId, zone: f.zone, customerId: f.customerId || undefined, ownership: f.ownership,
      ownerOrg: f.ownerOrg, externalId: f.externalId || undefined, warrantyEnd: f.warrantyEnd ? new Date(`${f.warrantyEnd}T00:00:00+03:00`).toISOString() : undefined, description: f.description || undefined,
      sourceDocId: ext ? ext.doc.id : undefined, extraction: extraction.length ? extraction : undefined };
    requestAction({ input: { actionType: 'register_asset', target: { kind: 'new', id: 'asset' }, params: fields as unknown as Record<string, unknown> }, title: normalizeCode(f.code) || 'new asset', context: 'Creates a Registration Draft. It does not enter readiness or allocation until activated by a Maintenance Manager.' });
  };

  return (
    <div className="page eq">
      <PageTitle crumbs={<><a href="#equipment">Asset registry</a><span>/</span><b>Register asset</b></>} icon={<Plus size={20} strokeWidth={1.5} />} title="Register asset"
        sub="New equipment starts as a registration draft. It is checked for duplicates, reviewed, and activated by a Maintenance Manager before it counts in readiness." />
      <EqTabs current="equipment" />
      <div className="reg-layout">
        <section className="card">
          <fieldset className="fs"><legend>1. Identity</legend>
            <div className="form-grid">
              <label>Asset code {aiTag('code')}<input className="input mono" value={f.code} onChange={(e) => set({ code: e.target.value })} placeholder="e.g. GPU-031" /></label>
              <label>Internal ID<span className="input ro">Assigned on save (immutable UUID)</span></label>
              <label>Model {aiTag('modelId')}<select className="select" value={f.modelId} onChange={(e) => set({ modelId: e.target.value })}><option value="">Choose an approved model…</option>{db.assetModels.map((m) => <option key={m.id} value={m.id} disabled={m.status !== 'Approved'}>{m.model} · {m.powerType}{m.status !== 'Approved' ? ' (pending review)' : ''}</option>)}</select></label>
              <label>Serial {aiTag('serial')}<input className="input mono" value={f.serial} onChange={(e) => set({ serial: e.target.value })} /></label>
              <label>External fleet ID {aiTag('externalId')}<input className="input mono" value={f.externalId} onChange={(e) => set({ externalId: e.target.value })} placeholder="Optional; recorded as pending review" /></label>
              <label>Power<span className="input ro">{model ? `${model.powerType} (from model)` : '—'}</span></label>
            </div>
          </fieldset>
          <fieldset className="fs"><legend>2. Details</legend>
            <div className="form-grid">
              <label>Year {aiTag('year')}<input className="input" inputMode="numeric" value={f.year} onChange={(e) => set({ year: e.target.value })} />{aiFields.year?.confidence === 'Low' && <span className="chk"><input type="checkbox" checked={!!confirmed.year} onChange={(e) => setConfirmed({ ...confirmed, year: e.target.checked })} /> I checked this against the source</span>}</label>
              <label className="full">Description<input className="input" value={f.description} onChange={(e) => set({ description: e.target.value })} /></label>
            </div>
            <p className="faint" style={{ fontSize: 12, margin: 0 }}>Rated specifications are taken only from approved documents; none are entered here.</p>
          </fieldset>
          <fieldset className="fs"><legend>3. Relationships</legend>
            <div className="form-grid">
              <label>Site {aiTag('siteId')}<select className="select" value={f.siteId} onChange={(e) => set({ siteId: e.target.value, zone: ZONES[e.target.value][0], customerId: '' })}>{sites.map((s) => <option key={s} value={s}>{siteName(db, s)}</option>)}</select></label>
              <label>Workshop / zone {aiTag('zone')}<select className="select" value={f.zone} onChange={(e) => set({ zone: e.target.value })}>{(ZONES[f.siteId] ?? []).map((z) => <option key={z}>{z}</option>)}</select></label>
              <label>Owner {aiTag('ownerOrg')}<input className="input" value={f.ownerOrg} onChange={(e) => set({ ownerOrg: e.target.value })} /></label>
              <label>Relationship<select className="select" value={f.ownership} onChange={(e) => set({ ownership: e.target.value as F['ownership'] })}>{['TCT owned', 'Leased to customer', 'Customer owned', 'Rental pool'].map((o) => <option key={o}>{o}</option>)}</select></label>
              <label className="full">Service customer (may differ from owner)<select className="select" value={f.customerId} onChange={(e) => set({ customerId: e.target.value })}><option value="">None / rental pool</option>{db.customers.filter((c) => c.siteIds.includes(f.siteId)).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</select></label>
            </div>
          </fieldset>
          <fieldset className="fs"><legend>4. Lifecycle</legend>
            <div className="form-grid">
              <label>Lifecycle on save<span className="input ro">Registration Draft</span></label>
              <label>Availability<span className="input ro">Not in service until activation and authorized release</span></label>
              <label>Warranty end<input className="input" type="date" value={f.warrantyEnd} onChange={(e) => set({ warrantyEnd: e.target.value })} /></label>
            </div>
          </fieldset>
          <fieldset className="fs"><legend>5–7. Meters, maintenance and documents (from the model)</legend>
            {model ? <ul className="blist">
              <li>Meters: {model.meters.length ? model.meters.map((m) => `${m.label}${m.unit ? ` (${m.unit}, ${m.source.toLowerCase()})` : ''}`).join('; ') : 'not configured'}</li>
              <li>PM template: {model.pmPolicyId ? db.pmPolicies.find((p) => p.id === model.pmPolicyId)?.name : 'No configured PM policy'} (approved intervals cannot be edited here)</li>
              <li>Approved documents: {model.docIds.length ? model.docIds.join(', ') : 'none linked for this model'}</li>
            </ul> : <p className="faint" style={{ margin: 0 }}>Choose a model to see its meters, PM template and approved documents.</p>}
          </fieldset>
          <fieldset className="fs"><legend>8. Initial checks</legend>
            {dups.length ? <ul className="checks">{dups.map((d, i) => <li key={i} className={d.blocking ? 'bad' : 'warn'}>{d.blocking ? <AlertTriangle size={14} /> : <AlertTriangle size={14} />}<span><b>{d.blocking ? 'Blocking duplicate' : 'Possible duplicate (review)'}</b> · {d.reason}{d.visible && d.assetId ? <> · <a href={`#equipment/${d.assetId}`}>{d.assetId}</a></> : null}</span></li>)}</ul>
              : <p className="ok-line"><CheckCircle2 size={14} /> No duplicate code, external ID or serial found in records you can see.</p>}
            <div className="card-h"><span className="faint" style={{ fontSize: 12 }}>The preview re-checks every rule at the service layer before anything is saved.</span><span className="sp"><a className="btn" href="#equipment">Cancel</a><button className="btn primary" onClick={submit}>Preview registration</button></span></div>
          </fieldset>
        </section>

        <aside className="card ai-card" aria-label="Asset Registration Agent">
          <div className="card-h"><Bot size={18} /><h2>Registration assistant</h2><SimTag /></div>
          <p className="muted" style={{ margin: 0, fontSize: 13 }}>Extracts suggested fields from a synthetic registration record. You review every value; nothing is saved until you confirm the preview.</p>
          <label>Source record<select className="select" value={docId} onChange={(e) => { setDocId(e.target.value); setExt(null); }}>{REGISTRATION_DOCS.map((d) => <option key={d.id} value={d.id}>{d.id} · {d.title}</option>)}</select></label>
          <pre className="docpre">{REGISTRATION_DOCS.find((d) => d.id === docId)!.lines.join('\n')}</pre>
          <button className="btn" onClick={extract}><FileSearch size={15} />Extract fields</button>
          {ext && (
            <>
              <div className="tbl-wrap"><table className="tbl"><thead><tr><th>Field</th><th>Suggested</th><th>Confidence</th></tr></thead>
                <tbody>{ext.fields.map((x) => <tr key={x.field}><td>{x.label}<div className="faint" style={{ fontSize: 11 }}>{x.evidence}</div></td><td className="mono">{x.value || '—'}{x.note && <div className="faint" style={{ fontSize: 11, fontFamily: 'var(--font-ui)' }}>{x.note}</div>}</td><td><span className={`badge conf-${x.confidence}`}>{x.confidence}</span></td></tr>)}</tbody></table></div>
              <div className="callout"><b>Unresolved:</b> {ext.unresolved.join('; ')}.</div>
              <button className="btn primary" onClick={apply}><Wand2 size={15} />Use suggestions in the form</button>
              <p className="faint" style={{ fontSize: 11, margin: 0 }}>{ext.mode}. Values are suggestions with evidence; low-confidence values must be checked before the preview passes.</p>
            </>
          )}
          {!inScope(user, db, f.siteId) && <div className="callout err">The selected site is outside your scope.</div>}
        </aside>
      </div>
    </div>
  );
}
