import {
  AlertTriangle, ArrowLeft, Bot, CheckCircle2, ClipboardList, FileText, Gauge, History, MapPin, MoreHorizontal, Pencil, Printer, QrCode, Send, ShieldAlert, Sparkles, Truck, X, XCircle,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { DAY, fmtDate, fmtDateTime, fmtDuration, ms, nowISO, nowMs } from '../../../domain/clock';
import {
  acceptedReadings, activeRental, applicableDocIds, assetVisible, dataGaps, dueState, lastAccepted, lastService, modelOf, nextPm, openFaults, openJobs, RELATIONSHIP, telemetryStatus,
} from '../../../domain/equipment';
import { can, ROLES } from '../../../domain/rbac';
import type { ActionType, Asset, MeterObservation } from '../../../domain/types';
import { ZONES } from '../../../data/seed-equipment';
import { assetIntelligence, historySummary } from '../../../ai/equipment-agents';
import { retrieve } from '../../../ai/rag';
import { ActionError, ERROR_LABEL } from '../../../services/errors';
import { attemptRelease } from '../../../services/operations';
import { EDITABLE_FIELDS, FIELD_LABEL, submitMeterObservation, type EditableField, type MeterOutcome } from '../../../services/equipment';
import { useApp, useDb } from '../../app-state';
import { AvailabilityBadge, CiteChip, Empty, Fact, RefChip, SimTag, WOBadge } from '../../components/primitives';
import { custName, go, LifecycleBadge, PageTitle, QrLabel, siteName, TelemetryBadge, typeName } from './common';

const TABS = [['overview', 'Overview'], ['history', 'Maintenance history'], ['meters', 'Meters & fleet'], ['documents', 'Documents'], ['ownership', 'Ownership & location'], ['insights', 'AI insights'], ['audit', 'Audit']] as const;
type Tab = (typeof TABS)[number][0];

export default function AssetProfile({ id, tab: tab0 }: { id: string; tab?: string }) {
  const db = useDb();
  const app = useApp();
  const { user, requestAction, openDrawer, toast } = app;
  const a = db.assets.find((x) => x.id === id);
  const [dialog, setDialog] = useState<'' | 'edit' | 'meter' | 'qr'>(tab0 === 'qr' ? 'qr' : '');
  const tab: Tab = (TABS.some(([k]) => k === tab0) ? tab0 : 'overview') as Tab;
  useEffect(() => { if (tab0 === 'qr') setDialog('qr'); }, [tab0]);
  if (!a || !assetVisible(db, user, a) || user.role === 'customer') {
    return (
      <div className="page eq"><div className="card" role="alert"><h2 style={{ margin: 0 }}><ShieldAlert size={18} /> Access denied or not found</h2>
        <p className="muted">This equipment record is not available to your account. No details are shown.</p><a className="btn" href="#equipment">Back to registry</a></div></div>
    );
  }
  const m = modelOf(db, a);
  const tel = telemetryStatus(db, a);
  const isTech = user.role === 'technician';
  const act = (actionType: ActionType, params?: Record<string, unknown>, target: { kind: 'asset' | 'transfer'; id: string } = { kind: 'asset', id: a.id }) =>
    requestAction({ input: { actionType, target, params }, title: a.id });
  const gaps = dataGaps(db, a);

  return (
    <div className="page eq profile">
      <PageTitle crumbs={<><a href="#equipment"><ArrowLeft size={13} /> Asset registry</a><span>/</span><span>{typeName(db, a.typeId)}</span><span>/</span><b>{a.id}</b></>}
        icon={<Truck size={20} strokeWidth={1.5} />}
        title={<span className="mono-title">{a.id}</span>}
        sub={<>{typeName(db, a.typeId)} · {a.manufacturer} {m?.model ?? a.model} · {siteName(db, a.siteId)}, {a.zone}{a.customerId ? ` · serviced for ${custName(db, a.customerId)}` : ''}</>}
        actions={<>
          {!isTech && can(user.role, 'asset.edit') && <button className="btn" onClick={() => setDialog('edit')}><Pencil size={15} />Edit details</button>}
          {can(user.role, 'meter.submit') && a.lifecycle === 'Active' && <button className="btn" onClick={() => setDialog('meter')}><Gauge size={15} />Record reading</button>}
          <button className="btn" onClick={() => setDialog('qr')}><QrCode size={15} />QR label</button>
          <button className="btn" onClick={() => openDrawer({ type: 'copilot', question: `Show relevant documentation for ${a.id} and tell me what service history says about recurring issues` })}><Sparkles size={15} />Ask Copilot</button>
          {!isTech && <MoreMenu items={[
            ...(a.lifecycle === 'Registration Draft' ? [{ label: 'Activate registration', ok: can(user.role, 'asset.activate'), run: () => act('activate_registration') }] : []),
            { label: 'Draft service request', ok: can(user.role, 'wo.createDraft') && a.lifecycle === 'Active', run: () => act('create_service_request_draft', { note: '' }) },
            { label: 'Request supervisor review', ok: can(user.role, 'followup.request'), run: () => act('request_asset_review', { note: 'Review repeat-fault evidence and open records' }) },
            { label: 'Propose transfer', ok: can(user.role, 'asset.transfer.propose') && a.lifecycle === 'Active', run: () => act('propose_transfer', { toSiteId: '', toZone: '', reason: '' }) },
            { label: 'Retire / archive', ok: can(user.role, 'asset.archive') && a.lifecycle === 'Active', run: () => act('archive_asset', { reason: '' }) },
            { label: 'Release to service', ok: true, run: () => { try { attemptRelease(user, a.id); } catch (e) { toast('err', (e as Error).message); } } },
          ]} />}
        </>} />

      <section className="asset-head card" aria-label="Status summary">
        <div className="ah-grid">
          <div><div className="ah-l">Lifecycle</div><LifecycleBadge l={a.lifecycle} /></div>
          <div><div className="ah-l">Availability</div>{a.lifecycle === 'Active' ? <><AvailabilityBadge a={a.availability} /><div className="faint ah-s">since {fmtDateTime(a.availabilitySince)}</div></> : <span className="faint">Not in service ({a.lifecycle.toLowerCase()})</span>}</div>
          <div><div className="ah-l">Relationship</div><span className="chip">{RELATIONSHIP[a.ownership]}</span><div className="faint ah-s">Owner {a.ownerOrg}</div></div>
          <div><div className="ah-l">Fleet data</div><TelemetryBadge s={tel} at={a.meterReadAt} /><div className="faint ah-s">{tel === 'Not applicable' ? 'Non-powered: calendar maintenance' : a.meterReadAt ? `Read ${fmtDateTime(a.meterReadAt)}` : 'No reading'}</div></div>
          <div><div className="ah-l">Service plan</div><DueLine id={a.id} /></div>
          <div><div className="ah-l">Data quality</div>{gaps.length ? <span className="badge sev-Medium"><AlertTriangle size={11} />{gaps.length} gap{gaps.length > 1 ? 's' : ''}</span> : <span className="badge tel-ok"><CheckCircle2 size={11} />No known gaps</span>}</div>
        </div>
        {a.lifecycle === 'Registration Draft' && <div className="callout warn"><AlertTriangle size={14} /> Registration draft. {a.registrationNote} It is excluded from readiness and allocation until a Maintenance Manager activates it; activation still requires authorized release (M08).</div>}
      </section>

      <nav className="tabs" aria-label="Asset sections">
        {TABS.filter(([k]) => !(isTech && k === 'audit')).map(([k, l]) => <a key={k} className="tab" href={`#equipment/${a.id}/${k}`} aria-current={tab === k ? 'page' : undefined}>{l}</a>)}
      </nav>

      {tab === 'overview' && <Overview a={a} />}
      {tab === 'history' && <HistoryTab a={a} />}
      {tab === 'meters' && <MetersTab a={a} onRecord={() => setDialog('meter')} />}
      {tab === 'documents' && <DocumentsTab a={a} />}
      {tab === 'ownership' && <OwnershipTab a={a} />}
      {tab === 'insights' && <InsightsTab a={a} />}
      {tab === 'audit' && !isTech && <AuditTab a={a} />}

      {dialog === 'edit' && <EditDialog a={a} onClose={() => setDialog('')} />}
      {dialog === 'meter' && <MeterDialog a={a} onClose={() => setDialog('')} />}
      {dialog === 'qr' && <Dialog title={`QR label · ${a.id}`} onClose={() => { setDialog(''); if (tab0 === 'qr') go(`equipment/${a.id}`); }}>
        <QrLabel a={a} />
        <div className="card-h" style={{ marginTop: 12 }}><span className="sp"><button className="btn" onClick={() => window.print()}><Printer size={15} />Print label</button></span></div>
      </Dialog>}
    </div>
  );
}

function DueLine({ id }: { id: string }) {
  const db = useDb();
  const n = nextPm(db, id);
  const s = dueState(db, id);
  if (!n) return <span className="faint">No configured PM policy</span>;
  return <><span className={`badge ${s === 'Overdue' ? 'sev-High' : s === 'Due ≤ 7 days' ? 'sev-Medium' : 'tel-na'}`}>{s}</span><div className="faint ah-s">{n.id} · {fmtDate(n.dueAt)}</div></>;
}

function MoreMenu({ items }: { items: { label: string; ok: boolean; run: () => void }[] }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => { if (!open) return; const f = (e: MouseEvent) => { if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false); }; document.addEventListener('mousedown', f); return () => document.removeEventListener('mousedown', f); }, [open]);
  return (
    <div className="rowmenu" ref={ref}>
      <button className="btn" aria-expanded={open} onClick={() => setOpen(!open)}><MoreHorizontal size={15} />Actions</button>
      {open && <div className="menu right" role="menu">{items.map((i) => <button key={i.label} role="menuitem" disabled={!i.ok} title={i.ok ? undefined : 'Not available for your role or this record'} onClick={() => { setOpen(false); i.run(); }}>{i.label}</button>)}</div>}
    </div>
  );
}

export function Dialog({ title, onClose, children, wide }: { title: string; onClose: () => void; children: ReactNode; wide?: boolean }) {
  useEffect(() => { const f = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); }; window.addEventListener('keydown', f); return () => window.removeEventListener('keydown', f); }, [onClose]);
  return (
    <div className="modal" role="dialog" aria-modal="true" aria-label={title}>
      <div className={`modal-card ${wide ? 'wide' : ''}`}>
        <div className="card-h"><h2 style={{ margin: 0, flex: 1 }}>{title}</h2><button className="btn icon ghost" aria-label="Close" onClick={onClose}><X size={16} /></button></div>
        {children}
      </div>
    </div>
  );
}

// ---------------- Overview ----------------
function Overview({ a }: { a: Asset }) {
  const db = useDb();
  const { user } = useApp();
  const m = modelOf(db, a);
  const inc = openFaults(db, a.id);
  const jobs = openJobs(db, a.id).filter((w) => user.role !== 'technician' || w.assignedTechnicianId === user.technicianId);
  const meter = m?.meters.find((x) => x.primary);
  const docs = applicableDocIds(db, a);
  const ls = lastService(db, a.id);
  const gaps = dataGaps(db, a);
  const rental = activeRental(db, a.id);
  return (
    <div className="grid two">
      <section className="card"><div className="card-h"><h2>Identity</h2></div>
        <div className="facts">
          <Fact l="Asset code">{a.id}</Fact>
          <Fact l="Internal ID"><span className="mono" style={{ fontSize: 12 }}>{a.uuid}</span> <span className="faint">(immutable)</span></Fact>
          <Fact l="Serial">{a.serial || <span className="txt-bad">Not recorded</span>}</Fact>
          <Fact l="Manufacturer / model">{a.manufacturer} · {m?.model ?? a.model} {m?.mappingStatus === 'Uncertain' && <span className="badge sev-Medium">Unconfirmed model</span>}</Fact>
          <Fact l="Power">{m?.powerType ?? 'Unknown'}</Fact>
          <Fact l="Year">{a.year || <span className="faint">Unknown</span>}</Fact>
          <Fact l="External IDs">{db.mappings.filter((x) => x.assetId === a.id || x.candidateAssetId === a.id).map((x) => <span key={x.id} className="chip ref" title={x.note}>{x.externalId} · {x.status}</span>)}{!db.mappings.some((x) => x.assetId === a.id || x.candidateAssetId === a.id) && <span className="faint">None</span>}</Fact>
          {a.description && <Fact l="Description">{a.description}</Fact>}
          {a.tags.length > 0 && <Fact l="Tags">{a.tags.map((t) => <span key={t} className="chip">{t}</span>)}</Fact>}
        </div>
      </section>
      <section className="card"><div className="card-h"><h2>Current readiness and open work</h2></div>
        <div className="facts">
          <Fact l="Availability">{a.lifecycle === 'Active' ? <AvailabilityBadge a={a.availability} /> : a.lifecycle}</Fact>
          <Fact l="Open incidents">{inc.length ? inc.map((f) => <RefChip key={f.id} r={{ kind: 'fault', id: f.id }} />) : <span className="faint">None</span>}</Fact>
          <Fact l="Open jobs">{jobs.length ? jobs.map((w) => <span key={w.id} className="inline"><RefChip r={{ kind: 'workOrder', id: w.id }} /> <WOBadge s={w.status} /></span>) : <span className="faint">None{user.role === 'technician' ? ' assigned to you' : ''}</span>}</Fact>
          <Fact l="Rental">{rental ? `${rental.id} on hire to ${custName(db, rental.customerId)} until ${fmtDate(rental.end)}` : <span className="faint">None</span>}</Fact>
          <Fact l="Last service">{ls ? <><RefChip r={{ kind: ls.ref.startsWith('WO') ? 'workOrder' : 'serviceRecord', id: ls.ref }} /> {fmtDate(ls.at)}</> : <span className="faint">No completed service recorded</span>}</Fact>
          <Fact l="Service plan">{m?.pmPolicyId ? <>{db.pmPolicies.find((p) => p.id === m.pmPolicyId)?.name} <DueLine id={a.id} /></> : <span className="faint">No configured PM policy</span>}</Fact>
          <Fact l="Latest meter">{meter?.unit == null ? <span className="faint">Not applicable (calendar-only)</span> : a.meterHours == null ? <span className="faint">No reading</span> : <>{a.meterHours.toLocaleString()} {meter.unit} · {fmtDateTime(a.meterReadAt ?? undefined)} · {meter.source}</>}</Fact>
          <Fact l="Approved documents">{docs.length ? docs.length : <span className="txt-bad">None linked</span>}</Fact>
        </div>
        <div className="section-l">Known data gaps</div>
        {gaps.length ? <ul className="blist">{gaps.map((g) => <li key={g}>{g}</li>)}</ul> : <p className="faint" style={{ margin: 0 }}>No gaps detected by the data quality checks.</p>}
        <p className="faint" style={{ fontSize: 12, margin: 0 }}>Readiness is a ground equipment operational indicator. It is not aircraft airworthiness or authorization to return to service.</p>
      </section>
    </div>
  );
}

// ---------------- History ----------------
function HistoryTab({ a }: { a: Asset }) {
  const db = useDb();
  const { user } = useApp();
  const [type, setType] = useState('all');
  const [range, setRange] = useState('all');
  const since = range === 'all' ? 0 : nowMs() - Number(range) * DAY;
  const own = (techId?: string) => user.role !== 'technician' || techId === user.technicianId;
  const rows = useMemo(() => [
    ...db.faults.filter((f) => f.assetId === a.id).map((f) => ({ at: f.reportedAt, kind: 'Incident', ref: { kind: 'fault' as const, id: f.id }, text: `${f.symptom} · ${f.severity} · ${f.source}`, status: f.status, tech: '' })),
    ...db.workOrders.filter((w) => w.assetId === a.id && own(w.assignedTechnicianId)).map((w) => ({ at: w.createdAt, kind: w.type, ref: { kind: 'workOrder' as const, id: w.id }, text: `${w.title}${w.holdReason ? ` (hold: ${w.holdReason})` : ''}`, status: w.status, tech: db.technicians.find((t) => t.id === w.assignedTechnicianId)?.name ?? '' })),
    ...db.serviceRecords.filter((r) => r.assetId === a.id).map((r) => ({ at: r.startedAt, kind: r.kind === 'Repair' ? 'Corrective' : 'Preventive', ref: { kind: 'serviceRecord' as const, id: r.id }, text: r.summary, status: 'Completed (history)', tech: db.technicians.find((t) => t.id === r.technicianId)?.name ?? '' })),
    ...db.reviews.filter((r) => r.assetId === a.id).map((r) => ({ at: r.submittedAt, kind: 'Quality review', ref: { kind: 'review' as const, id: r.id }, text: `${r.workOrderId}${r.missingItems.length ? ` · missing ${r.missingItems.join(', ')}` : ''}`, status: r.status, tech: '' })),
  ].filter((r) => ms(r.at) >= since && (type === 'all' || r.kind === type)).sort((x, y) => y.at.localeCompare(x.at)), [db, a.id, type, range]);
  const dt = db.downtime.filter((d) => d.assetId === a.id).sort((x, y) => y.start.localeCompare(x.start));
  const sum = historySummary(db, user, a);
  const sixty = db.faults.filter((f) => f.assetId === a.id && ms(f.reportedAt) >= nowMs() - 60 * DAY && !['Duplicate', 'Cancelled'].includes(f.status));
  return (
    <div className="grid two">
      <section className="card span-2"><div className="card-h"><h2>Maintenance history</h2>
        <span className="sp"><select className="select" aria-label="Type" value={type} onChange={(e) => setType(e.target.value)}>{['all', 'Incident', 'Corrective', 'Preventive', 'Inspection', 'Investigation', 'Quality review'].map((t) => <option key={t} value={t}>{t === 'all' ? 'All types' : t}</option>)}</select>
          <select className="select" aria-label="Period" value={range} onChange={(e) => setRange(e.target.value)}>{[['all', 'All time'], ['30', 'Last 30 days'], ['60', 'Last 60 days'], ['180', 'Last 180 days']].map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></span></div>
        {sixty.length >= 2 && <div className={`callout ${sixty.length >= 3 ? 'warn' : ''}`}><AlertTriangle size={14} /> {sixty.length} similar incident record(s) in 60 days ({sixty.map((f) => f.id).join(', ')}). {sixty.length >= 3 ? 'Matches the repeat-fault review rule (KB-MNT-010).' : 'Watch level.'} This is an observation from linked records, not a confirmed root cause.</div>}
        {rows.length ? <div className="tbl-wrap"><table className="tbl"><thead><tr><th>Date</th><th>Type</th><th>Record</th><th>Detail</th><th>Technician</th><th>Status</th></tr></thead>
          <tbody>{rows.map((r) => <tr key={r.ref.id}><td className="nowrap">{fmtDateTime(r.at)}</td><td>{r.kind}</td><td><RefChip r={r.ref} /></td><td>{r.text}</td><td>{r.tech || <span className="faint">—</span>}</td><td>{r.status}</td></tr>)}</tbody></table></div>
          : <Empty>No history recorded for these filters.{user.role === 'technician' ? ' Technicians see only their own work orders.' : ''}</Empty>}
      </section>
      <section className="card"><div className="card-h"><h2>Downtime intervals</h2></div>
        {dt.length ? <ul className="blist">{dt.map((d) => <li key={d.id}><span className="mono">{d.id}</span> {d.reason} · {d.planned ? 'planned' : 'unplanned'} · {fmtDateTime(d.start)} → {d.end ? fmtDateTime(d.end) : <b>open</b>} ({fmtDuration(((d.end ? ms(d.end) : nowMs()) - ms(d.start)) / 3600_000)}) {d.workOrderId && <RefChip r={{ kind: 'workOrder', id: d.workOrderId }} />}</li>)}</ul> : <Empty>No downtime recorded.</Empty>}
      </section>
      <section className="card"><div className="card-h"><h2>Equipment History Agent</h2><SimTag /></div>
        <ul className="blist">{sum.facts.map((f, i) => <li key={i}>{f.text}</li>)}</ul>
        <p className="faint" style={{ fontSize: 12, margin: 0 }}>{sum.limitations.join(' ')}</p>
      </section>
    </div>
  );
}

// ---------------- Meters ----------------
function Spark({ obs }: { obs: MeterObservation[] }) {
  if (obs.length < 2) return null;
  const xs = obs.map((o) => ms(o.measuredAt));
  const ys = obs.map((o) => o.value);
  const [x0, x1, y0, y1] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
  const W = 520, H = 120, P = 8;
  const pt = (o: MeterObservation) => [P + ((ms(o.measuredAt) - x0) / Math.max(1, x1 - x0)) * (W - 2 * P), H - P - ((o.value - y0) / Math.max(1, y1 - y0)) * (H - 2 * P)];
  const d = obs.map((o, i) => `${i ? 'L' : 'M'}${pt(o).map((v) => v.toFixed(1)).join(',')}`).join(' ');
  return (
    <svg className="spark" viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`Accepted readings from ${ys[0]} to ${ys.at(-1)}`}>
      <path d={d} fill="none" stroke="var(--chart-1)" strokeWidth="2" strokeLinejoin="round" />
      {obs.map((o) => { const [x, y] = pt(o); return <circle key={o.id} cx={x} cy={y} r="4" fill="var(--bg-surface)" stroke="var(--chart-1)" strokeWidth="2"><title>{`${o.value} ${o.unit} · ${fmtDateTime(o.measuredAt)} · ${o.source}`}</title></circle>; })}
    </svg>
  );
}

function MetersTab({ a, onRecord }: { a: Asset; onRecord: () => void }) {
  const db = useDb();
  const { user, requestAction } = useApp();
  const m = modelOf(db, a);
  const maps = db.mappings.filter((x) => x.assetId === a.id || x.candidateAssetId === a.id);
  return (
    <div className="grid two">
      {(m?.meters ?? []).map((meter) => {
        const all = db.meterObs.filter((o) => o.assetId === a.id && o.meterId === meter.id).sort((x, y) => y.measuredAt.localeCompare(x.measuredAt));
        const acc = acceptedReadings(db, a.id, meter.id);
        return (
          <section className="card" key={meter.id}>
            <div className="card-h"><h2>{meter.label}</h2><span className="chip">{meter.unit ?? 'no unit'}</span><span className="chip">{meter.source}</span>
              {meter.unit != null && can(user.role, 'meter.submit') && a.lifecycle === 'Active' && <span className="sp"><button className="btn sm" onClick={onRecord}><Gauge size={13} />Record reading</button></span>}</div>
            {meter.unit == null ? <Empty>Not applicable. {m?.note ?? 'This equipment has no meter.'} Maintenance follows the calendar; no reading is shown or estimated.</Empty> : (
              <>
                {acc.length >= 2 ? <Spark obs={acc} /> : <p className="faint">Not enough accepted readings for a trend.</p>}
                <div className="tbl-wrap"><table className="tbl"><thead><tr><th>Reading time</th><th className="num">Value</th><th>Source</th><th>Received</th><th>Quality</th><th>By</th></tr></thead>
                  <tbody>{all.slice(0, 12).map((o) => <tr key={o.id} className={o.quality === 'Rejected' ? 'dim' : ''}><td className="nowrap">{fmtDateTime(o.measuredAt)}</td><td className="num">{o.value.toLocaleString()} {o.unit}{o.offset ? <div className="faint" style={{ fontSize: 11 }}>offset {o.offset}</div> : null}</td><td>{o.source}<div className="faint mono" style={{ fontSize: 11 }}>{o.sourceRef}</div></td><td className="nowrap">{fmtDateTime(o.receivedAt)}</td>
                    <td><span className={`badge ${o.quality.startsWith('Accepted') ? 'tel-ok' : o.quality === 'Held for review' ? 'sev-Medium' : o.quality === 'Corrected' ? 'tel-na' : 'sev-High'}`}>{o.quality}</span>{o.reason && <div className="faint" style={{ fontSize: 11 }}>{o.reason}</div>}
                      {o.quality === 'Held for review' && can(user.role, 'meter.review') && <div><button className="linkbtn" onClick={() => requestAction({ input: { actionType: 'review_meter', target: { kind: 'meterObs', id: o.id }, params: { decision: 'Reject', reason: '' } }, title: `${o.id} on ${a.id}` })}>Review</button></div>}</td>
                    <td>{db.users.find((u) => u.id === o.actorUserId)?.name ?? (o.actorUserId === 'SYSTEM' ? 'Fleet gateway (simulated)' : o.actorUserId)}</td></tr>)}</tbody></table></div>
              </>
            )}
          </section>
        );
      })}
      <section className="card"><div className="card-h"><h2>Fleet source mapping</h2><SimTag>Simulated gateway</SimTag></div>
        <div className="facts">
          <Fact l="Telemetry status"><TelemetryBadge s={telemetryStatus(db, a)} at={a.meterReadAt} /></Fact>
          <Fact l="Freshness threshold">{db.integrations.find((i) => i.id === 'INT-FLEET')?.staleThresholdHours ?? 24} h (fleet source policy; calendar-only equipment is never stale)</Fact>
        </div>
        {maps.length ? <div className="tbl-wrap"><table className="tbl"><thead><tr><th>External ID</th><th>Source</th><th>Status</th><th>Field authority</th><th>Effective</th></tr></thead>
          <tbody>{maps.map((x) => <tr key={x.id}><td className="mono">{x.externalId}</td><td>{x.sourceId}</td><td>{x.status}{x.note && <div className="faint" style={{ fontSize: 11 }}>{x.note}</div>}</td><td style={{ fontSize: 12 }}>{Object.entries(x.fieldAuthority).map(([k, v]) => `${k}: ${v}`).join(' · ')}</td><td className="nowrap">{fmtDate(x.effectiveFrom)}</td></tr>)}</tbody></table></div>
          : <Empty>No external fleet mapping. {modelOf(db, a)?.powerType === 'Non-powered' ? 'Not applicable for non-powered equipment.' : 'Readings are manual until a mapping is confirmed.'}</Empty>}
        <p className="faint" style={{ fontSize: 12, margin: 0 }}>Fleet events may update meter readings only. Location, custody, ownership and availability never change from a fleet event.</p>
      </section>
    </div>
  );
}

// ---------------- Documents ----------------
function DocumentsTab({ a }: { a: Asset }) {
  const db = useDb();
  const { user, openDrawer } = useApp();
  const docs = db.knowledge.filter((k) => (k.assetIds?.includes(a.id) || (k.modelIds?.includes(a.modelId) && !k.assetIds)) && k.audience.includes(user.role));
  const cur = docs.filter((k) => k.status === 'Approved (demo)');
  const hist = docs.filter((k) => k.status !== 'Approved (demo)');
  const pol = db.knowledge.filter((k) => !k.modelIds && !k.assetIds && k.status === 'Approved (demo)' && (k.appliesTo.includes('ALL') || k.appliesTo.includes(a.typeId)) && k.audience.includes(user.role) && /PM|MNT|QA/.test(k.id));
  const r = retrieve(db, 'service manual bulletin output alarm review', { role: user.role, modelId: a.modelId, assetId: a.id, equipmentType: a.typeId, technicalOnly: true, k: 3 });
  return (
    <div className="grid two">
      <section className="card span-2"><div className="card-h"><h2>Approved for use</h2><span className="faint">{modelOf(db, a)?.model}</span></div>
        {cur.length ? <div className="tbl-wrap"><table className="tbl"><thead><tr><th>Document</th><th>Type</th><th>Revision</th><th>Effective</th><th>Applicability</th><th>Index</th><th>Sections</th></tr></thead>
          <tbody>{cur.map((k) => <tr key={`${k.id}@${k.revision}`}><td><b>{k.title}</b><div className="faint mono" style={{ fontSize: 11 }}>{k.id} · {k.fileRef}</div></td><td>{k.docType}</td><td className="mono">rev {k.revision}</td><td className="nowrap">{fmtDate(k.effectiveFrom)}{k.expiresAt && <div className="faint" style={{ fontSize: 11 }}>expires {fmtDate(k.expiresAt)}</div>}</td><td style={{ fontSize: 12 }}>{k.assetIds ? `Asset ${k.assetIds.join(', ')}` : `Model ${k.modelIds?.join(', ')}`}</td><td><span className="badge tel-ok">{k.indexStatus}</span></td>
            <td>{k.chunks.map((c) => <CiteChip key={c.id} chunkId={c.id} />)}</td></tr>)}</tbody></table></div>
          : <div className="callout warn"><FileText size={14} /> No approved document is linked to this model for your role. The assistant will not give manufacturer guidance without an approved source. <a className="linkbtn" href="#equipment/documents">Open document library</a></div>}
        <p className="faint" style={{ fontSize: 12, margin: 0 }}>Synthetic sample documents. They stand in for manufacturer material and contain no repair procedures. Download is disabled in this demo; production serves files through a permission-checked link.</p>
      </section>
      <section className="card"><div className="card-h"><h2>Applicable company policies</h2></div>
        {pol.length ? <ul className="blist">{pol.map((k) => <li key={k.id}>{k.title} · rev {k.revision} <CiteChip chunkId={k.chunks[0].id} /></li>)}</ul> : <Empty>None.</Empty>}
      </section>
      <section className="card"><div className="card-h"><h2>Revision history</h2></div>
        {hist.length ? <ul className="blist">{hist.map((k) => <li key={`${k.id}@${k.revision}`}><span className="mono">{k.id} rev {k.revision}</span> · {k.status === 'Obsolete' ? `Superseded by ${k.supersededBy}` : k.status} · {k.indexStatus} <button className="linkbtn" onClick={() => openDrawer({ type: 'record', ref: { kind: 'knowledge', id: k.chunks[0].id } })}>view</button></li>)}</ul> : <Empty>No earlier revisions.</Empty>}
        <p className="faint" style={{ fontSize: 12, margin: 0 }}>Superseded revisions stay available for audit and are never used for current advice. RAG check now: {r.hits.length} current passage(s), {r.excludedObsolete.length} superseded excluded.</p>
      </section>
    </div>
  );
}

// ---------------- Ownership & location ----------------
function OwnershipTab({ a }: { a: Asset }) {
  const db = useDb();
  const { user, requestAction } = useApp();
  const hist = db.assignments.filter((s) => s.assetId === a.id).sort((x, y) => y.effectiveFrom.localeCompare(x.effectiveFrom));
  const trs = db.transfers.filter((t) => t.assetId === a.id).sort((x, y) => y.requestedAt.localeCompare(x.requestedAt));
  const rental = db.rentals.filter((r) => r.assetId === a.id);
  return (
    <div className="grid two">
      <section className="card"><div className="card-h"><h2>Current relationship</h2></div>
        <div className="facts">
          <Fact l="Owning organization">{a.ownerOrg}</Fact>
          <Fact l="Relationship">{RELATIONSHIP[a.ownership]} <span className="faint">(contract meaning to confirm with TCT)</span></Fact>
          <Fact l="Service customer">{a.customerId ? <RefChip r={{ kind: 'customer', id: a.customerId }} label={custName(db, a.customerId)} /> : 'Rental pool (none)'}</Fact>
          <Fact l="Site / zone"><MapPin size={13} /> {siteName(db, a.siteId)} · {a.zone}</Fact>
          <Fact l="Custodian">{a.custodian}</Fact>
          <Fact l="Rental">{rental.length ? rental.map((r) => `${r.id} ${r.status} ${fmtDate(r.start)}–${fmtDate(r.end)}`).join('; ') : 'None'}</Fact>
          <Fact l="Onboarded">{fmtDate(a.onboardedAt)}</Fact>
          <Fact l="Warranty">{a.warrantyEnd ? `Ends ${fmtDate(a.warrantyEnd)}${ms(a.warrantyEnd) - nowMs() < 30 * DAY && ms(a.warrantyEnd) > nowMs() ? ' (within 30 days; owner notified)' : ''}` : 'Not recorded'}</Fact>
        </div>
        {can(user.role, 'asset.transfer.propose') && a.lifecycle === 'Active' && <button className="btn" onClick={() => requestAction({ input: { actionType: 'propose_transfer', target: { kind: 'asset', id: a.id }, params: { toSiteId: '', toZone: '', reason: '' } }, title: a.id })}><Send size={14} />Propose transfer</button>}
      </section>
      <section className="card"><div className="card-h"><h2>Transfer requests</h2></div>
        {trs.length ? <ul className="blist">{trs.map((t) => <li key={t.id}><span className="mono">{t.id}</span> {siteName(db, t.fromSiteId)} → {siteName(db, t.toSiteId)} ({t.toZone}) · <b>{t.status}</b> · requested by {db.users.find((u) => u.id === t.requestedBy)?.name} {fmtDateTime(t.requestedAt)}{t.decidedBy ? ` · decided by ${db.users.find((u) => u.id === t.decidedBy)?.name}` : ''}
          {t.status === 'Awaiting approval' && can(user.role, 'asset.transfer.approve') && <span className="inline"> <button className="btn sm" onClick={() => requestAction({ input: { actionType: 'approve_transfer', target: { kind: 'transfer', id: t.id } }, title: `${t.id} · ${a.id}` })}>Approve</button> <button className="btn sm ghost" onClick={() => requestAction({ input: { actionType: 'reject_transfer', target: { kind: 'transfer', id: t.id }, params: { reason: '' } }, title: `${t.id} · ${a.id}` })}>Reject</button></span>}</li>)}</ul> : <Empty>No transfer requests.</Empty>}
      </section>
      <section className="card span-2"><div className="card-h"><h2>Assignment history (effective-dated)</h2></div>
        <div className="tbl-wrap"><table className="tbl"><thead><tr><th>Effective from</th><th>Effective to</th><th>Site · zone</th><th>Service customer</th><th>Custodian</th><th>Reason</th><th>Request</th></tr></thead>
          <tbody>{hist.map((s) => <tr key={s.id}><td className="nowrap">{fmtDateTime(s.effectiveFrom)}</td><td className="nowrap">{s.effectiveTo ? fmtDateTime(s.effectiveTo) : <b>Current</b>}</td><td>{siteName(db, s.siteId)} · {s.zone}</td><td>{custName(db, s.customerId)}</td><td>{s.custodian}</td><td>{s.reason}</td><td className="mono">{s.requestId ?? '—'}</td></tr>)}</tbody></table></div>
        <p className="faint" style={{ fontSize: 12, margin: 0 }}>Corrections add a new effective-dated record. Earlier jobs and downtime keep the site where they happened.</p>
      </section>
    </div>
  );
}

// ---------------- AI insights ----------------
function InsightsTab({ a }: { a: Asset }) {
  const db = useDb();
  const { user, requestAction, openDrawer } = useApp();
  const x = assetIntelligence(db, a);
  return (
    <div className="grid two">
      <section className="card span-2 ai-card"><div className="card-h"><Bot size={18} /><h2>Equipment intelligence</h2><SimTag>{x.mode}</SimTag><span className="sp faint">Generated {fmtDateTime(x.generatedAt)} · scope {a.id}</span></div>
        <div className={`callout ${x.status === 'Insufficient data' ? 'warn' : ''}`}>{x.status === 'Insufficient data' ? 'Insufficient data. This is not the same as low risk.' : x.status === 'No indicators' ? 'No rule-based indicators for this asset at the moment.' : `${x.indicators.length} indicator(s) from linked records.`} Rule-based demo score, not validated predictive health.</div>
        {x.indicators.map((i) => (
          <div key={i.id} className={`insight lvl-${i.level}`}>
            <div className="card-h"><b>{i.kind}</b><span className={`badge ${i.level === 'High' ? 'sev-High' : i.level === 'Medium' ? 'sev-Medium' : 'sev-Low'}`}>{i.level}</span><span className="sp faint" style={{ fontSize: 12 }}>{i.rule}</span></div>
            <div><span className="overline">Fact</span> {i.fact}</div>
            {i.recommendation && <div><span className="overline">Recommendation</span> {i.recommendation}</div>}
            <div className="chips">{i.evidence.map((e) => <RefChip key={`${e.kind}${e.id}`} r={e} />)}</div>
          </div>
        ))}
        <div className="section-l">Limitations</div>
        <ul className="blist">{x.limitations.map((l) => <li key={l}>{l}</li>)}</ul>
        <div className="card-h">
          {can(user.role, 'followup.request') && <button className="btn" onClick={() => requestAction({ input: { actionType: 'request_asset_review', target: { kind: 'asset', id: a.id }, params: { note: 'Review repeat-fault evidence and open records' } }, title: a.id })}><ClipboardList size={14} />Request supervisor review</button>}
          <button className="btn" onClick={() => openDrawer({ type: 'copilot', question: `What insights do you have for ${a.id}?` })}><Sparkles size={14} />Discuss with Copilot</button>
          <span className="sp faint" style={{ fontSize: 12 }}>Approval route: site supervisor reviews; nothing changes without a confirmed preview.</span>
        </div>
      </section>
    </div>
  );
}

// ---------------- Audit ----------------
function AuditTab({ a }: { a: Asset }) {
  const db = useDb();
  const refs = new Set([a.id, ...db.transfers.filter((t) => t.assetId === a.id).map((t) => t.id), ...db.meterObs.filter((o) => o.assetId === a.id).map((o) => o.id), ...db.workOrders.filter((w) => w.assetId === a.id).map((w) => w.id)]);
  const rows = db.audit.filter((x) => refs.has(x.entityId) || x.detail.includes(a.id)).sort((x, y) => y.at.localeCompare(x.at)).slice(0, 80);
  return (
    <section className="card"><div className="card-h"><History size={16} /><h2>Audit trail</h2><span className="sp faint">{rows.length} entries</span></div>
      {rows.length ? <div className="tbl-wrap"><table className="tbl"><thead><tr><th>Time</th><th>Actor</th><th>Change</th><th>Previous → new</th><th>Detail / reason</th><th>Via</th><th>ID</th></tr></thead>
        <tbody>{rows.map((x) => <tr key={x.id}><td className="nowrap">{fmtDateTime(x.at)}</td><td>{db.users.find((u) => u.id === x.actorUserId)?.name ?? x.actorUserId}<div className="faint" style={{ fontSize: 11 }}>{ROLES[x.actorRole]?.label}</div></td><td>{x.action}{x.outcome && x.outcome !== 'success' ? <span className="badge sev-High" style={{ marginInlineStart: 6 }}>{x.outcome}</span> : null}</td><td style={{ fontSize: 12 }}>{x.before || x.after ? `${x.before ?? '—'} → ${x.after ?? '—'}` : '—'}</td><td style={{ fontSize: 12 }}>{x.detail}</td><td>{x.via}</td><td className="mono" style={{ fontSize: 11 }}>{x.id}</td></tr>)}</tbody></table></div>
        : <Empty>No audit entries yet.</Empty>}
    </section>
  );
}

// ---------------- Dialogs ----------------
function EditDialog({ a, onClose }: { a: Asset; onClose: () => void }) {
  const db = useDb();
  const { user, requestAction } = useApp();
  const [v, setV] = useState<Record<EditableField, string>>({ serial: a.serial, year: String(a.year || ''), zone: a.zone, custodian: a.custodian, description: a.description ?? '', tags: a.tags.join(', '), warrantyEnd: a.warrantyEnd?.slice(0, 10) ?? '', customerId: a.customerId ?? '' });
  const [reason, setReason] = useState('');
  const identity = can(user.role, 'asset.editIdentity');
  const changes: Partial<Record<EditableField, unknown>> = {};
  for (const k of EDITABLE_FIELDS) {
    const cur = k === 'tags' ? a.tags.join(', ') : k === 'warrantyEnd' ? a.warrantyEnd?.slice(0, 10) ?? '' : k === 'year' ? String(a.year || '') : String((a as unknown as Record<string, unknown>)[k] ?? '');
    if (v[k] !== cur) changes[k] = k === 'tags' ? v[k].split(',').map((t) => t.trim()).filter(Boolean) : k === 'warrantyEnd' ? (v[k] ? new Date(`${v[k]}T00:00:00+03:00`).toISOString() : '') : v[k];
  }
  const n = Object.keys(changes).length;
  const field = (k: EditableField, input: ReactNode, note?: string) => <label key={k}>{FIELD_LABEL[k]}{input}{note && <span className="faint" style={{ fontSize: 11 }}>{note}</span>}</label>;
  return (
    <Dialog title={`Edit details · ${a.id}`} onClose={onClose}>
      <p className="muted" style={{ marginTop: 0 }}>Only governed metadata can be edited here. Availability, lifecycle, model and maintenance intervals change only through their workflows. Every change is previewed, version-checked and audited.</p>
      <div className="form-grid">
        {field('serial', <input className="input" value={v.serial} disabled={!identity} onChange={(e) => setV({ ...v, serial: e.target.value })} />, identity ? 'Identity field: reason required' : 'Maintenance Manager only')}
        {field('year', <input className="input" inputMode="numeric" value={v.year} onChange={(e) => setV({ ...v, year: e.target.value })} />)}
        {field('zone', <select className="select" value={v.zone} onChange={(e) => setV({ ...v, zone: e.target.value })}>{(ZONES[a.siteId] ?? []).map((z) => <option key={z}>{z}</option>)}</select>, 'Within the current site. Moving sites needs a transfer.')}
        {field('custodian', <input className="input" value={v.custodian} onChange={(e) => setV({ ...v, custodian: e.target.value })} />)}
        {field('customerId', <select className="select" value={v.customerId} disabled={!identity} onChange={(e) => setV({ ...v, customerId: e.target.value })}><option value="">Rental pool (none)</option>{db.customers.filter((c) => c.siteIds.includes(a.siteId)).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</select>, identity ? 'Relationship field: reason required' : 'Maintenance Manager only')}
        {field('warrantyEnd', <input className="input" type="date" value={v.warrantyEnd} onChange={(e) => setV({ ...v, warrantyEnd: e.target.value })} />)}
        {field('tags', <input className="input" value={v.tags} onChange={(e) => setV({ ...v, tags: e.target.value })} />, 'Comma separated')}
        <label className="full">{FIELD_LABEL.description}<input className="input" value={v.description} onChange={(e) => setV({ ...v, description: e.target.value })} /></label>
        <label className="full">Reason for change<input className="input" value={reason} placeholder="e.g. Nameplate verified during inspection" onChange={(e) => setReason(e.target.value)} /></label>
      </div>
      <div className="card-h" style={{ marginTop: 12 }}><span className="faint">{n} field(s) changed · record version {a.version}</span><span className="sp"><button className="btn" onClick={onClose}>Cancel</button>
        <button className="btn primary" disabled={!n} onClick={() => { onClose(); requestAction({ input: { actionType: 'update_asset_metadata', target: { kind: 'asset', id: a.id }, params: { changes, reason } }, title: a.id }); }}>Preview changes</button></span></div>
    </Dialog>
  );
}

function MeterDialog({ a, onClose }: { a: Asset; onClose: () => void }) {
  const db = useDb();
  const { user, toast } = useApp();
  const meters = (modelOf(db, a)?.meters ?? []).filter((m) => m.unit != null);
  const [meterId, setMeterId] = useState(meters[0]?.id ?? '');
  const meter = meters.find((m) => m.id === meterId);
  const prev = meter ? lastAccepted(db, a.id, meter.id) : undefined;
  const [value, setValue] = useState('');
  const [unit, setUnit] = useState(meter?.unit ?? 'h');
  const [at, setAt] = useState(() => new Date(nowMs() + 3 * 3600_000).toISOString().slice(0, 16));
  const [res, setRes] = useState<MeterOutcome | { error: ActionError } | null>(null);
  useEffect(() => { setUnit(meter?.unit ?? 'h'); }, [meterId]);
  if (!meters.length) return <Dialog title={`Meter reading · ${a.id}`} onClose={onClose}><Empty>This equipment is calendar-only. No meter reading applies.</Empty></Dialog>;
  const submit = () => {
    try { setRes(submitMeterObservation(user, { assetId: a.id, meterId, value: value === '' ? NaN : Number(value), unit, measuredAt: new Date(`${at}:00+03:00`).toISOString(), source: 'Manual' })); }
    catch (e) { setRes({ error: e instanceof ActionError ? e : new ActionError('validation', String(e)) }); }
  };
  return (
    <Dialog title={`Record meter reading · ${a.id}`} onClose={onClose}>
      <p className="muted" style={{ marginTop: 0 }}>Readings are validated against the last accepted value, unit and time. Suspicious values are held for review, never applied silently. {meter?.source === 'Fleet telemetry' && a.telemetrySourceId ? 'This meter is reported by the fleet source; a manual entry is stored as a cross-check and does not overwrite it.' : ''}</p>
      <div className="form-grid">
        <label>Meter<select className="select" value={meterId} onChange={(e) => setMeterId(e.target.value)}>{meters.map((m) => <option key={m.id} value={m.id}>{m.label} ({m.unit})</option>)}</select></label>
        <label>Last accepted<span className="input ro">{prev ? `${prev.value} ${prev.unit} · ${fmtDateTime(prev.measuredAt)}` : 'None'}</span></label>
        <label>Value<input className="input" inputMode="decimal" value={value} onChange={(e) => setValue(e.target.value)} placeholder={prev ? String(prev.value) : ''} /></label>
        <label>Unit<select className="select" value={unit} onChange={(e) => setUnit(e.target.value as 'h')}>{['h', 'km', 'cycles'].map((u) => <option key={u}>{u}</option>)}</select></label>
        <label className="full">Reading time (AST)<input className="input" type="datetime-local" value={at} onChange={(e) => setAt(e.target.value)} /></label>
      </div>
      {res && ('error' in res ? <div className="callout err" role="alert"><XCircle size={14} /> <b>{ERROR_LABEL[res.error.code]}</b> {res.error.message}</div>
        : <div className={`callout ${res.outcome.startsWith('Accepted') ? 'ok' : res.outcome === 'Duplicate' ? '' : res.outcome === 'Held for review' ? 'warn' : 'err'}`} role="status"><b>{res.outcome}</b> · {res.id}. {res.reasons.join(' ')}</div>)}
      <div className="card-h" style={{ marginTop: 12 }}><span className="sp"><button className="btn" onClick={onClose}>Close</button><button className="btn primary" onClick={() => { submit(); toast('info', 'Reading validated; see the result in the dialog.'); }}>Submit reading</button></span></div>
      <p className="faint" style={{ fontSize: 11, margin: '8px 0 0' }}>Server time {fmtDateTime(nowISO())} (demo clock). PM triggers from meters are evaluated in M04.</p>
    </Dialog>
  );
}
