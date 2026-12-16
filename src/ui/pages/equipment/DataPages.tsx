import { AlertTriangle, Camera, CheckCircle2, FileWarning, Link2, ScanLine, Search, ShieldAlert, Unplug, XCircle } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { DAY, fmtDate, fmtDateTime, ms, nowMs } from '../../../domain/clock';
import { applicableDocIds, assetVisible, isPassive, modelOf, openJobs, telemetryStatus } from '../../../domain/equipment';
import { can, inScope } from '../../../domain/rbac';
import type { Asset, ImportRow } from '../../../domain/types';
import { historySummary } from '../../../ai/equipment-agents';
import { ActionError, ERROR_LABEL } from '../../../services/errors';
import type { PreviewInput } from '../../../services/operations';
import { cancelImport, lookupAsset, previewFleetImport, recordObservation, resolveDataReview, setImportDecision } from '../../../services/equipment';
import { useApp, useDb } from '../../app-state';
import { AvailabilityBadge, Empty, RefChip, SimTag, WOBadge } from '../../components/primitives';
import { custName, EqTabs, go, ModeStrip, PageTitle, siteName, TelemetryBadge, typeName } from './common';

// ---------------- S08: import & mapping ----------------
const OUT_CLS: Record<ImportRow['outcome'], string> = { Update: 'tel-ok', 'Already applied': 'tel-na', 'Duplicate in file': 'tel-na', Unmapped: 'sev-Medium', 'Held for review': 'sev-Medium', Invalid: 'sev-High', Conflict: 'sev-Medium' };
export function ImportPage() {
  const db = useDb();
  const { user, requestAction, toast } = useApp();
  const open = [...db.imports].reverse().find((b) => b.createdBy === user.id && b.status === 'Previewed');
  const last = [...db.imports].reverse().find((b) => b.status === 'Committed');
  const [view, setView] = useState<string | undefined>(open?.id);
  const b = db.imports.find((x) => x.id === (view ?? open?.id));
  const maps = db.mappings.filter((m) => !m.assetId || inScope(user, db, db.assets.find((a) => a.id === m.assetId)?.siteId ?? ''));
  const [mapFilter, setMapFilter] = useState('Unmapped');
  if (!can(user.role, 'import.preview')) return <div className="page eq"><div className="card" role="alert">Fleet import preview is limited to Operations and Maintenance Managers and Administrators.</div></div>;
  const preview = () => { try { const x = previewFleetImport(user); setView(x.id); } catch (e) { toast('err', (e as Error).message); } };
  return (
    <div className="page eq">
      <PageTitle icon={<Unplug size={20} strokeWidth={1.5} />} title="Fleet import & mapping" sub="Preview a simulated fleet file, apply only allowed telemetry fields, and route everything uncertain to review. Source records never change custody, ownership, site or availability."
        actions={<button className="btn primary" onClick={preview}>Preview sample fleet file</button>} />
      <EqTabs current="equipment/import" />
      <ModeStrip />
      <section className="card"><div className="card-h"><h2>Source and field authority</h2><SimTag>Simulated read-only source</SimTag></div>
        <div className="tbl-wrap"><table className="tbl"><thead><tr><th>Field</th><th>Source of truth</th><th>From a fleet record</th></tr></thead>
          <tbody>
            <tr><td>Meter readings</td><td>Mapped fleet source (validated)</td><td>Applied after preview and plausibility checks</td></tr>
            <tr><td>Reported location</td><td>Transfer workflow</td><td>Shown as an observation; conflicts go to review</td></tr>
            <tr><td>Identity and ownership</td><td>Local registry (approved)</td><td>Never changed</td></tr>
            <tr><td>Availability and release</td><td>Governed workflows (M03, M05, M08)</td><td>Never changed</td></tr>
          </tbody></table></div>
        <p className="faint" style={{ fontSize: 12, margin: 0 }}>Vendor discovery, API authorization, write-back and live sync are M17 dependencies. {last ? `Last committed import ${last.id} on ${fmtDateTime(last.committedAt)}.` : 'No import committed yet.'}</p>
      </section>
      {b ? (
        <section className="card">
          <div className="card-h"><h2>{b.fileName}</h2><span className="mono faint">{b.id}</span><span className={`badge ${b.status === 'Committed' ? 'tel-ok' : b.status === 'Cancelled' ? 'tel-na' : 'sev-Medium'}`}>{b.status}</span>
            <span className="sp">{b.status === 'Previewed' && <><button className="btn" onClick={() => { cancelImport(user, b.id); setView(undefined); }}>Cancel preview</button>
              <button className="btn primary" disabled={!can(user.role, 'import.commit')} title={can(user.role, 'import.commit') ? undefined : 'Maintenance Manager or Administrator commits'} onClick={() => requestAction({ input: { actionType: 'commit_import', target: { kind: 'importBatch', id: b.id } }, title: b.fileName })}>Commit reviewed rows…</button></>}</span></div>
          <p className="faint" style={{ margin: 0, fontSize: 12 }}>Preview built on data version {b.dataVersion}. Nothing has changed yet{b.status === 'Committed' ? '; committed results are shown per row' : ''}.</p>
          <div className="tbl-wrap"><table className="tbl"><thead><tr><th>#</th><th>Event</th><th>External ID</th><th>Match</th><th>Outcome</th><th>Proposed changes</th><th>Reasons</th><th>Decision</th></tr></thead>
            <tbody>{b.rows.map((r) => <tr key={r.rowNo}><td>{r.rowNo}</td><td className="mono" style={{ fontSize: 12 }}>{r.eventId}</td><td className="mono" style={{ fontSize: 12 }}>{r.externalId}</td>
              <td>{r.matchAssetId ? <a className="mono" href={`#equipment/${r.matchAssetId}`}>{r.matchAssetId}</a> : r.candidateAssetId ? <span className="faint">Possible {r.candidateAssetId} (unconfirmed)</span> : <span className="faint">None</span>}</td>
              <td><span className={`badge ${OUT_CLS[r.outcome]}`}>{r.outcome}</span></td>
              <td style={{ fontSize: 12 }}>{r.diff.length ? r.diff.map((d) => <div key={d.field} className={d.allowed ? '' : 'faint'}>{d.allowed ? <CheckCircle2 size={11} /> : <XCircle size={11} />} {d.field}: {d.from} → {d.to}{d.note ? ` (${d.note})` : ''}</div>) : '—'}</td>
              <td style={{ fontSize: 12 }}>{r.reasons.join(' ') || '—'}{r.result && <div><b>{r.result}</b></div>}</td>
              <td>{b.status === 'Previewed' ? <select className="select" aria-label={`Decision for row ${r.rowNo}`} value={r.decision} onChange={(e) => { try { setImportDecision(user, b.id, r.rowNo, e.target.value as ImportRow['decision']); } catch (x) { toast('err', (x as Error).message); } }}>
                {(['Update', 'Conflict'].includes(r.outcome) ? ['Apply', 'Hold for review', 'Ignore'] : r.outcome === 'Unmapped' ? ['Hold for review', 'Ignore'] : r.outcome === 'Held for review' ? ['Hold for review', 'Ignore'] : ['Ignore']).map((d) => <option key={d}>{d}</option>)}</select> : r.decision}</td></tr>)}</tbody></table></div>
        </section>
      ) : <section className="card"><Empty>No open import preview. Preview the sample file to see matches, conflicts and validation results before anything changes.</Empty></section>}
      <section className="card"><div className="card-h"><Link2 size={16} /><h2>External mappings</h2>
        <span className="sp"><select className="select" aria-label="Mapping status" value={mapFilter} onChange={(e) => setMapFilter(e.target.value)}>{['Unmapped', 'Pending review', 'Confirmed', 'Retired', 'all'].map((s) => <option key={s} value={s}>{s === 'all' ? 'All' : s}</option>)}</select></span></div>
        <div className="tbl-wrap"><table className="tbl"><thead><tr><th>External ID</th><th>Source</th><th>Asset</th><th>Status</th><th>Version</th><th>Note</th><th /></tr></thead>
          <tbody>{maps.filter((m) => mapFilter === 'all' || m.status === mapFilter).slice(0, 60).map((m) => <tr key={m.id}><td className="mono">{m.externalId}</td><td>{m.sourceId}</td><td>{m.assetId ? <a className="mono" href={`#equipment/${m.assetId}`}>{m.assetId}</a> : m.candidateAssetId ? <span className="faint">candidate {m.candidateAssetId}</span> : '—'}</td><td>{m.status}</td><td>v{m.mappingVersion}</td><td style={{ fontSize: 12 }}>{m.note ?? ''}</td>
            <td>{(m.status === 'Unmapped' || m.status === 'Pending review') && can(user.role, 'mapping.confirm') && <button className="btn sm" onClick={() => requestAction({ input: { actionType: 'confirm_mapping', target: { kind: 'mapping', id: m.id }, params: { assetId: m.candidateAssetId && db.assets.find((a) => a.id === m.candidateAssetId)?.lifecycle === 'Active' ? m.candidateAssetId : '' } }, title: m.externalId })}>Confirm mapping…</button>}</td></tr>)}</tbody></table></div>
      </section>
    </div>
  );
}

// ---------------- Data exceptions ----------------
interface DQRow { key: string; kind: string; level: 'High' | 'Medium' | 'Low'; assetId?: string; text: string; since?: string; action?: { label: string; run: () => void }; resolve?: string }
export function DataExceptionsPage() {
  const db = useDb();
  const { user, requestAction, toast } = useApp();
  const [kind, setKind] = useState('');
  const [note, setNote] = useState<Record<string, string>>({});
  const vis = (id?: string) => !id || (() => { const a = db.assets.find((x) => x.id === id); return !!a && assetVisible(db, user, a); })();
  const act = (actionType: PreviewInput['actionType'], target: PreviewInput['target'], params: Record<string, unknown>, title: string) => requestAction({ input: { actionType, target, params }, title });
  const rows: DQRow[] = useMemo(() => {
    const out: DQRow[] = [];
    for (const r of db.dataReviews.filter((x) => x.status === 'Open' && vis(x.assetId))) {
      const o = r.kind === 'Meter held' ? db.meterObs.find((m) => m.id === r.ref) : undefined;
      const m = r.kind === 'Unmapped external ID' ? db.mappings.find((x) => x.externalId === r.ref) : undefined;
      out.push({ key: r.id, kind: r.kind, level: r.kind === 'Location conflict' || r.kind === 'Serial duplicate' ? 'High' : 'Medium', assetId: r.assetId, text: r.detail, since: r.createdAt,
        action: o && can(user.role, 'meter.review') ? { label: 'Review reading…', run: () => act('review_meter', { kind: 'meterObs', id: o.id }, { decision: 'Reject', reason: '' }, `${o.id} on ${o.assetId}`) }
          : m && can(user.role, 'mapping.confirm') ? { label: 'Confirm mapping…', run: () => act('confirm_mapping', { kind: 'mapping', id: m.id }, { assetId: m.candidateAssetId ?? '' }, m.externalId) } : undefined,
        resolve: !['Meter held', 'Unmapped external ID'].includes(r.kind) ? r.id : undefined });
    }
    for (const a of db.assets.filter((x) => x.lifecycle === 'Active' && vis(x.id))) {
      const t = telemetryStatus(db, a);
      if (t === 'Stale') out.push({ key: `stale:${a.id}`, kind: 'Stale fleet data', level: 'Low', assetId: a.id, text: `Last reading ${fmtDateTime(a.meterReadAt ?? undefined)}. Also listed in the Command Center queue. No last value is invented.`, since: a.meterReadAt ?? undefined, action: { label: 'Open in Command Center', run: () => go('operations-queue') } });
      if (t === 'Unmapped') out.push({ key: `unm:${a.id}`, kind: 'No fleet mapping', level: 'Low', assetId: a.id, text: 'Powered asset without a confirmed fleet mapping; readings are manual.', action: { label: 'Open mappings', run: () => go('equipment/import') } });
      if (!a.serial) out.push({ key: `serial:${a.id}`, kind: 'Missing mandatory field', level: 'Medium', assetId: a.id, text: 'Serial number not recorded.', action: { label: 'Edit details', run: () => go(`equipment/${a.id}`) } });
      if (!applicableDocIds(db, a).length && !isPassive(db, a)) out.push({ key: `docs:${a.modelId}:${a.id}`, kind: 'No approved document', level: 'Low', assetId: a.id, text: `No approved document linked for ${modelOf(db, a)?.model}. The assistant will not give technical guidance.` });
      if (a.warrantyEnd && ms(a.warrantyEnd) > nowMs() && ms(a.warrantyEnd) - nowMs() < 30 * DAY) out.push({ key: `war:${a.id}`, kind: 'Warranty nearing expiry', level: 'Low', assetId: a.id, text: `Warranty ends ${fmtDate(a.warrantyEnd)}. Owner notified; no replacement assumed.` });
    }
    for (const a of db.assets.filter((x) => x.lifecycle === 'Registration Draft' && vis(x.id))) out.push({ key: `draft:${a.id}`, kind: 'Registration draft', level: 'Medium', assetId: a.id, text: a.registrationNote ?? 'Awaiting activation.', since: a.availabilitySince, action: can(user.role, 'asset.activate') ? { label: 'Activate…', run: () => act('activate_registration', { kind: 'asset', id: a.id }, {}, a.id) } : undefined });
    for (const t of db.transfers.filter((x) => x.status === 'Awaiting approval' && vis(x.assetId))) out.push({ key: t.id, kind: 'Transfer awaiting approval', level: 'Medium', assetId: t.assetId, text: `${t.id}: ${siteName(db, t.fromSiteId)} → ${siteName(db, t.toSiteId)} (${t.toZone}). ${t.reason}`, since: t.requestedAt, action: can(user.role, 'asset.transfer.approve') ? { label: 'Approve…', run: () => act('approve_transfer', { kind: 'transfer', id: t.id }, {}, `${t.id} · ${t.assetId}`) } : undefined });
    for (const k of db.knowledge.filter((x) => x.status === 'Pending review' && x.audience.includes(user.role))) out.push({ key: `doc:${k.id}@${k.revision}`, kind: 'Document pending review', level: 'Low', text: `${k.id} rev ${k.revision}: ${k.title}`, action: { label: 'Open review queue', run: () => go('equipment/documents') } });
    return out;
  }, [db, user]);
  const kinds = [...new Set(rows.map((r) => r.kind))];
  const shown = rows.filter((r) => !kind || r.kind === kind).sort((a, b) => ['High', 'Medium', 'Low'].indexOf(a.level) - ['High', 'Medium', 'Low'].indexOf(b.level));
  const resolve = (id: string, outcome: 'Resolved' | 'Ignored') => { try { resolveDataReview(user, id, outcome, note[id] ?? ''); toast('ok', `${id} ${outcome.toLowerCase()}.`); } catch (e) { toast('err', e instanceof ActionError ? `${ERROR_LABEL[e.code]}: ${e.message}` : String(e)); } };
  return (
    <div className="page eq">
      <PageTitle icon={<FileWarning size={20} strokeWidth={1.5} />} title="Data exceptions" sub="Asset Data Quality Agent findings and items waiting for an authorized decision. Each fix goes through a preview or a recorded resolution; nothing is overwritten automatically." />
      <EqTabs current="equipment/exceptions" counts={{ 'equipment/exceptions': rows.length }} />
      <section className="card">
        <div className="pills" role="group" aria-label="Filter by kind"><button className="pill" aria-pressed={!kind} onClick={() => setKind('')}>All<span className="pill-n">{rows.length}</span></button>{kinds.map((k) => <button key={k} className="pill" aria-pressed={kind === k} onClick={() => setKind(k)}>{k}<span className="pill-n">{rows.filter((r) => r.kind === k).length}</span></button>)}</div>
        {shown.length ? <div className="tbl-wrap"><table className="tbl"><thead><tr><th>Level</th><th>Kind</th><th>Asset</th><th>Detail</th><th>Since</th><th>Next step</th></tr></thead>
          <tbody>{shown.map((r) => <tr key={r.key}><td><span className={`badge sev-${r.level}`}>{r.level}</span></td><td>{r.kind}</td><td>{r.assetId ? <a className="mono" href={`#equipment/${r.assetId}`}>{r.assetId}</a> : '—'}</td><td style={{ fontSize: 13 }}>{r.text}</td><td className="nowrap">{r.since ? fmtDateTime(r.since) : '—'}</td>
            <td className="dq-act">{r.action && <button className="btn sm" onClick={r.action.run}>{r.action.label}</button>}
              {r.resolve && <div className="dq-res"><input className="input" placeholder="Resolution note" aria-label={`Resolution note for ${r.key}`} value={note[r.resolve] ?? ''} onChange={(e) => setNote({ ...note, [r.resolve!]: e.target.value })} /><button className="btn sm" onClick={() => resolve(r.resolve!, 'Resolved')}>Resolve</button></div>}</td></tr>)}</tbody></table></div>
          : <Empty>No data exceptions in your scope.</Empty>}
      </section>
    </div>
  );
}

// ---------------- S05: QR and mobile lookup ----------------
export function LookupPage({ token }: { token?: string }) {
  const db = useDb();
  const { user, toast } = useApp();
  const [code, setCode] = useState('');
  const [result, setResult] = useState<ReturnType<typeof lookupAsset> | null>(null);
  const [cam, setCam] = useState<'' | 'starting' | 'on' | 'unsupported' | 'denied'>('');
  const video = useRef<HTMLVideoElement>(null);
  const stream = useRef<MediaStream | null>(null);
  useEffect(() => { if (token) setResult(lookupAsset(user, token)); }, [token, user.id]);
  useEffect(() => () => stream.current?.getTracks().forEach((t) => t.stop()), []);
  const find = (v: string) => { if (!v.trim()) return; setResult(lookupAsset(user, v)); };
  const scan = async () => {
    const BD = (window as unknown as { BarcodeDetector?: new (o: { formats: string[] }) => { detect: (v: HTMLVideoElement) => Promise<{ rawValue: string }[]> } }).BarcodeDetector;
    if (!navigator.mediaDevices?.getUserMedia || !BD) { setCam('unsupported'); return; }
    setCam('starting');
    try {
      stream.current = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
      if (video.current) { video.current.srcObject = stream.current; await video.current.play(); }
      setCam('on');
      const det = new BD({ formats: ['qr_code'] });
      const loop = async () => {
        if (!stream.current || !video.current) return;
        try { const r = await det.detect(video.current); if (r[0]) { const v = r[0].rawValue.split('#equipment/q/')[1] ?? r[0].rawValue; stream.current.getTracks().forEach((t) => t.stop()); stream.current = null; setCam(''); find(v); return; } } catch { /* keep scanning */ }
        requestAnimationFrame(loop);
      };
      loop();
    } catch { setCam('denied'); }
  };
  const a = result?.ok ? result.asset : undefined;
  return (
    <div className="page eq lookup">
      <PageTitle icon={<ScanLine size={20} strokeWidth={1.5} />} title="Equipment lookup" sub="Scan a QR label or type an asset code. Access is checked for every lookup." />
      <EqTabs current="equipment/lookup" />
      <section className="card lookup-card">
        <form className="lookup-form" onSubmit={(e) => { e.preventDefault(); find(code); }}>
          <label className="search-field"><Search size={16} /><input className="input" value={code} onChange={(e) => setCode(e.target.value)} placeholder="Asset code, e.g. GPU-024" aria-label="Asset code" autoCapitalize="characters" /></label>
          <button className="btn primary" type="submit">Find</button>
          <button className="btn" type="button" onClick={scan}><Camera size={15} />Scan QR</button>
        </form>
        <video ref={video} className={`cam ${cam === 'on' ? 'on' : ''}`} muted playsInline aria-label="Camera preview" />
        {cam === 'starting' && <p className="faint">Starting camera…</p>}
        {cam === 'unsupported' && <div className="callout warn" role="status"><AlertTriangle size={14} /> Camera scanning is not supported in this browser. Type the asset code printed on the label instead. Nothing was scanned.</div>}
        {cam === 'denied' && <div className="callout warn" role="status"><AlertTriangle size={14} /> Camera permission was denied or unavailable. Nothing was scanned. Type the asset code printed on the label instead.</div>}
        {result && !result.ok && <div className="callout err" role="alert"><ShieldAlert size={14} /> {result.message}</div>}
      </section>
      {a && <CompactAsset a={a} onObs={(kind, note) => { try { const id = recordObservation(user, a.id, kind, note, ['photo-draft.jpg']); toast('ok', `${kind} ${id} saved as a draft for supervisor review. No status changed.`); } catch (e) { toast('err', (e as Error).message); } }} />}
      {!a && !result && <p className="faint" style={{ padding: '0 4px' }}>Tip: try GPU-024 or BTT-106. A technician at Demo Site A cannot open Site B equipment.</p>}
      <p className="faint" style={{ fontSize: 12, padding: '0 4px' }}>{db.assets.filter((x) => x.lifecycle === 'Active' && inScope(user, db, x.siteId)).length} assets available to your account.</p>
    </div>
  );
}

function CompactAsset({ a, onObs }: { a: Asset; onObs: (k: 'Observation' | 'Breakdown report draft', note: string) => void }) {
  const db = useDb();
  const { user } = useApp();
  const [note, setNote] = useState('');
  const [kind, setKind] = useState<'Observation' | 'Breakdown report draft'>('Observation');
  const jobs = openJobs(db, a.id).filter((w) => user.role !== 'technician' || w.assignedTechnicianId === user.technicianId);
  const docs = db.knowledge.filter((k) => k.status === 'Approved (demo)' && (k.assetIds?.includes(a.id) || (k.modelIds?.includes(a.modelId) && !k.assetIds)) && k.audience.includes(user.role));
  const h = historySummary(db, user, a);
  return (
    <section className="card compact">
      <div className="card-h"><span className="mono" style={{ fontSize: 22, fontWeight: 600 }}>{a.id}</span>{a.lifecycle === 'Active' ? <AvailabilityBadge a={a.availability} /> : <span className="badge tel-na">{a.lifecycle}</span>}<TelemetryBadge s={telemetryStatus(db, a)} at={a.meterReadAt} />
        {user.role !== 'technician' && <span className="sp"><button className="btn sm" onClick={() => go(`equipment/${a.id}`)}>Full profile</button></span>}</div>
      <div className="muted">{typeName(db, a.typeId)} · {modelOf(db, a)?.model} · {siteName(db, a.siteId)}, {a.zone}{a.customerId ? ` · ${custName(db, a.customerId)}` : ''}</div>
      <div className="section-l">{user.role === 'technician' ? 'Your open jobs' : 'Open jobs'}</div>
      {jobs.length ? <ul className="blist">{jobs.map((w) => <li key={w.id}><RefChip r={{ kind: 'workOrder', id: w.id }} /> <WOBadge s={w.status} /> {w.title}</li>)}</ul> : <p className="faint" style={{ margin: 0 }}>None{user.role === 'technician' ? ' assigned to you' : ''}.</p>}
      <div className="section-l">History</div>
      <ul className="blist">{h.facts.slice(0, 4).map((f, i) => <li key={i}>{f.text}</li>)}</ul>
      <div className="section-l">Approved knowledge</div>
      {docs.length ? <ul className="blist">{docs.map((k) => <li key={k.id}>{k.title} · rev {k.revision}</li>)}</ul> : <p className="faint" style={{ margin: 0 }}>No approved document for this model.</p>}
      {can(user.role, 'observation.record') && a.lifecycle === 'Active' && (
        <div className="obs">
          <div className="section-l">Record an observation</div>
          <div className="seg" role="group" aria-label="Observation type">{(['Observation', 'Breakdown report draft'] as const).map((k) => <button key={k} aria-pressed={kind === k} onClick={() => setKind(k)}>{k}</button>)}</div>
          <textarea className="input" rows={3} value={note} onChange={(e) => setNote(e.target.value)} placeholder="What did you observe?" aria-label="Observation note" />
          <div className="card-h"><span className="faint" style={{ fontSize: 12 }}>Photo or voice note is kept as a draft placeholder; nothing uploads or changes status automatically.</span><span className="sp"><button className="btn primary" disabled={note.trim().length < 5} onClick={() => { onObs(kind, note); setNote(''); }}>Save draft</button></span></div>
        </div>
      )}
      <p className="faint" style={{ fontSize: 11, margin: 0 }}>{h.limitations.join(' ')}</p>
    </section>
  );
}
export { CheckCircle2 };
