import { ChevronLeft, ChevronRight, Download, MoreHorizontal, Plus, ScanLine, Search, Truck, Upload, X } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { fmtDate, fmtDateTime, nowISO } from '../../../domain/clock';
import { dueState, isPassive, lastService, modelOf, nextPm, openFaults, openJobs, primaryMeter, queryAssets, RELATIONSHIP, telemetryStatus, type RegistryFilters, type RegistrySort } from '../../../domain/equipment';
import { availabilityCounts } from '../../../domain/metrics';
import { can, siteScope } from '../../../domain/rbac';
import { AVAILABILITY_ORDER } from '../../../domain/workflow';
import { ZONES } from '../../../data/seed-equipment';
import { useApp, useDb } from '../../app-state';
import { AvailabilityBadge, Empty } from '../../components/primitives';
import { custName, downloadCsv, EqTabs, go, LifecycleBadge, ModeStrip, PageTitle, siteName, TelemetryBadge, typeName } from './common';

const KEY = 'tct-gse-demo:registry:v1';
interface RegState { f: RegistryFilters; sort: RegistrySort; dir: 1 | -1; page: number; size: number; selected?: string }
const load = (): RegState => { try { return { f: {}, sort: 'id', dir: 1, page: 1, size: 15, ...JSON.parse(sessionStorage.getItem(KEY) ?? '{}') }; } catch { return { f: {}, sort: 'id', dir: 1, page: 1, size: 15 }; } };

export default function Registry() {
  const db = useDb();
  const { user, requestAction, openDrawer } = useApp();
  const [st, setSt] = useState<RegState>(load);
  useEffect(() => { try { sessionStorage.setItem(KEY, JSON.stringify(st)); } catch { /* ignore */ } }, [st]);
  const f = st.f;
  const setF = (p: Partial<RegistryFilters>) => setSt((s) => ({ ...s, page: 1, f: { ...s.f, ...p } }));
  const rows = useMemo(() => queryAssets(db, user, f, st.sort, st.dir), [db, user, JSON.stringify(f), st.sort, st.dir]);
  const sites = siteScope(user, db);
  const scope = { siteIds: f.siteIds?.length ? f.siteIds : sites, period: 'today' as const, customerId: f.customerId, typeId: f.typeId as never };
  const av = availabilityCounts(db, scope);
  const all = queryAssets(db, user, { lifecycle: 'Active' });
  const staleN = all.filter((a) => ['Stale', 'Unmapped', 'Error'].includes(telemetryStatus(db, a))).length;
  const drafts = queryAssets(db, user, { lifecycle: 'Registration Draft' }).length;
  const pages = Math.max(1, Math.ceil(rows.length / st.size));
  const page = Math.min(st.page, pages);
  const shown = rows.slice((page - 1) * st.size, page * st.size);
  const applied = Object.entries(f).filter(([k, v]) => v != null && v !== '' && !(Array.isArray(v) && !v.length) && k !== 'q');
  const searchRef = useRef<HTMLInputElement>(null);

  const label = (k: string, v: unknown): string => {
    if (k === 'siteIds') return `Site: ${(v as string[]).map((s) => siteName(db, s)).join(', ')}`;
    if (k === 'customerId') return `Customer: ${custName(db, String(v))}`;
    if (k === 'typeId') return `Category: ${typeName(db, String(v))}`;
    if (k === 'modelId') return `Model: ${db.assetModels.find((m) => m.id === v)?.model}`;
    if (k === 'openJob') return 'Has open job';
    if (k === 'lifecycle') return `Lifecycle: ${v === 'all' ? 'All' : v}`;
    return `${k[0].toUpperCase()}${k.slice(1)}: ${String(v)}`;
  };
  const quick: [string, string, Partial<RegistryFilters>, number][] = [
    ['all', 'All active', {}, all.length],
    ['unavail', 'Breakdown', { availability: 'Breakdown' }, all.filter((a) => a.availability === 'Breakdown').length],
    ['due', 'Service overdue', { due: 'Overdue' }, all.filter((a) => dueState(db, a.id) === 'Overdue').length],
    ['stale', 'Stale data', { telemetry: 'Stale' }, all.filter((a) => telemetryStatus(db, a) === 'Stale').length],
    ['passive', 'Non-powered', { power: 'non-powered' }, all.filter((a) => isPassive(db, a)).length],
    ['drafts', 'Registration drafts', { lifecycle: 'Registration Draft' }, drafts],
  ];
  const quickActive = (q: Partial<RegistryFilters>) => JSON.stringify({ ...q }) === JSON.stringify(Object.fromEntries(Object.entries(f).filter(([k, v]) => k !== 'q' && v != null && v !== '')));

  const exportCsv = () => downloadCsv(`asset-registry-${new Date().toISOString().slice(0, 10)}.csv`, [
    ['Asset', 'Category', 'Manufacturer', 'Model', 'Site', 'Zone', 'Service customer', 'Relationship', 'Lifecycle', 'Availability', 'Telemetry', 'Last service', 'Next due'],
    ...rows.map((a) => [a.id, typeName(db, a.typeId), a.manufacturer, modelOf(db, a)?.model, siteName(db, a.siteId), a.zone, custName(db, a.customerId), RELATIONSHIP[a.ownership], a.lifecycle, a.availability, telemetryStatus(db, a), lastService(db, a.id)?.at?.slice(0, 10), nextPm(db, a.id)?.dueAt.slice(0, 10)]),
  ]);

  return (
    <div className="page eq">
      <PageTitle icon={<Truck size={20} strokeWidth={1.5} />} title="Asset registry"
        sub="Every ground support unit TCT tracks, with its current status and next service."
        actions={<>
          <a className="btn" href="#equipment/lookup"><ScanLine size={15} />QR lookup</a>
          {can(user.role, 'import.preview') && <a className="btn" href="#equipment/import"><Upload size={15} />Import preview</a>}
          <button className="btn" onClick={exportCsv} title="Exports only the rows you are authorized to see, with current filters"><Download size={15} />Export</button>
          {can(user.role, 'asset.register') && <a className="btn primary" href="#equipment/new"><Plus size={15} />Register asset</a>}
        </>} />
      <EqTabs current="equipment" counts={{ equipment: all.length }} />
      <ModeStrip />

      <section className="kpis eq-kpis" aria-label="Registry summary">
        <button className="kpi" onClick={() => setSt((s) => ({ ...s, page: 1, f: { q: f.q } }))}><div className="k-label">Total active assets</div><div className="k-val">{av.total}</div><div className="k-sub">Retired and draft records excluded</div></button>
        <button className="kpi" onClick={() => setF({ availability: undefined })}><div className="k-label">Ready (available + in use)</div><div className="k-val">{av.operational}<small> / {av.total}</small></div><div className="k-sub">{av.pct == null ? 'N/A' : `${av.pct.toFixed(av.pct % 1 ? 1 : 0)}% readiness, as in the Command Center`}</div></button>
        <button className="kpi" onClick={() => setF({ availability: 'Breakdown' })}><div className="k-label">Unavailable</div><div className="k-val">{av.total - av.operational}</div><div className="k-sub">{av.counts.Breakdown} breakdown · {av.counts.Maintenance} maintenance · {av.counts['Awaiting Authorized Release']} awaiting release</div></button>
        <button className="kpi" onClick={() => setF({ telemetry: 'Stale' })}><div className="k-label">Stale or unlinked fleet records</div><div className="k-val">{staleN}</div><div className="k-sub">Source health only, never availability</div></button>
        <button className="kpi" onClick={() => setF({ lifecycle: 'Registration Draft' })}><div className="k-label">Registration drafts</div><div className="k-val">{drafts}</div><div className="k-sub">Not counted until activated</div></button>
      </section>

      <section className="card" aria-label="Asset list">
        <div className="reg-search">
          <label className="search-field"><Search size={15} /><input ref={searchRef} className="input" placeholder="Search asset code, serial, model, external ID, site or customer" value={f.q ?? ''} onChange={(e) => setF({ q: e.target.value })} aria-label="Search assets" /></label>
          <select className="select" aria-label="Site" value={f.siteIds?.[0] ?? ''} onChange={(e) => setF({ siteIds: e.target.value ? [e.target.value] : undefined, zone: undefined })}>
            <option value="">All my sites</option>{sites.map((s) => <option key={s} value={s}>{siteName(db, s)}</option>)}</select>
          <select className="select" aria-label="Workshop or zone" value={f.zone ?? ''} onChange={(e) => setF({ zone: e.target.value || undefined })}>
            <option value="">All zones</option>{(f.siteIds?.length ? f.siteIds : sites).flatMap((s) => ZONES[s] ?? []).map((z) => <option key={z}>{z}</option>)}</select>
          <select className="select" aria-label="Customer" value={f.customerId ?? ''} onChange={(e) => setF({ customerId: e.target.value || undefined })}>
            <option value="">All customers</option>{db.customers.filter((c) => c.siteIds.some((s) => sites.includes(s))).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</select>
          <select className="select" aria-label="Category" value={f.typeId ?? ''} onChange={(e) => setF({ typeId: e.target.value || undefined, modelId: undefined })}>
            <option value="">All categories</option>{db.equipmentTypes.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}</select>
          <details className="more-filters">
            <summary className="btn">More filters{applied.length ? ` · ${applied.length}` : ''}</summary>
            <div className="mf-grid">
              <label>Model<select className="select" value={f.modelId ?? ''} onChange={(e) => setF({ modelId: e.target.value || undefined })}><option value="">Any</option>{db.assetModels.filter((m) => !f.typeId || m.categoryId === f.typeId).map((m) => <option key={m.id} value={m.id}>{m.model}</option>)}</select></label>
              <label>Relationship<select className="select" value={f.ownership ?? ''} onChange={(e) => setF({ ownership: e.target.value || undefined })}><option value="">Any</option>{Object.entries(RELATIONSHIP).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></label>
              <label>Lifecycle<select className="select" value={f.lifecycle ?? 'Active'} onChange={(e) => setF({ lifecycle: e.target.value === 'Active' ? undefined : e.target.value })}>{['Active', 'Registration Draft', 'Retired', 'all'].map((l) => <option key={l} value={l}>{l === 'all' ? 'All lifecycles' : l}</option>)}</select></label>
              <label>Availability<select className="select" value={f.availability ?? ''} onChange={(e) => setF({ availability: e.target.value || undefined })}><option value="">Any</option>{AVAILABILITY_ORDER.map((a) => <option key={a}>{a}</option>)}</select></label>
              <label>Telemetry<select className="select" value={f.telemetry ?? ''} onChange={(e) => setF({ telemetry: e.target.value || undefined })}><option value="">Any</option>{['Connected', 'Stale', 'Unmapped', 'Error', 'Not applicable'].map((t) => <option key={t}>{t}</option>)}</select></label>
              <label>Power<select className="select" value={f.power ?? ''} onChange={(e) => setF({ power: (e.target.value || undefined) as RegistryFilters['power'] })}><option value="">Any</option><option value="powered">Powered</option><option value="non-powered">Non-powered</option></select></label>
              <label>Service due<select className="select" value={f.due ?? ''} onChange={(e) => setF({ due: e.target.value || undefined })}><option value="">Any</option>{['Overdue', 'Due ≤ 7 days', 'Scheduled', 'No PM policy'].map((t) => <option key={t}>{t}</option>)}</select></label>
              <label>Meter type<select className="select" value={f.meterType ?? ''} onChange={(e) => setF({ meterType: e.target.value || undefined })}><option value="">Any</option>{[['engine_hours', 'Engine hours'], ['operating_hours', 'Operating hours'], ['odometer_km', 'Odometer (km)'], ['calendar', 'Calendar only']].map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></label>
              <label>Tag<select className="select" value={f.tag ?? ''} onChange={(e) => setF({ tag: e.target.value || undefined })}><option value="">Any</option>{[...new Set(db.assets.flatMap((a) => a.tags))].map((t) => <option key={t}>{t}</option>)}</select></label>
              <label className="chk"><input type="checkbox" checked={!!f.openJob} onChange={(e) => setF({ openJob: e.target.checked || undefined })} /> Has open job</label>
            </div>
          </details>
          <select className="select" aria-label="Sort" value={`${st.sort}:${st.dir}`} onChange={(e) => { const [s, d] = e.target.value.split(':'); setSt((x) => ({ ...x, sort: s as RegistrySort, dir: Number(d) as 1 | -1 })); }}>
            {[['id:1', 'Asset ID'], ['site:1', 'Site'], ['availability:1', 'Availability (unavailable first)'], ['nextDue:1', 'Next due'], ['lastService:-1', 'Last service (recent)'], ['freshness:1', 'Oldest data first']].map(([v, l]) => <option key={v} value={v}>{l}</option>)}
          </select>
        </div>
        <div className="pills" role="group" aria-label="Quick views">
          {quick.map(([k, l, q, n]) => <button key={k} className="pill" aria-pressed={quickActive(q)} onClick={() => setSt((s) => ({ ...s, page: 1, f: { q: s.f.q, ...q } }))}>{l}<span className="pill-n">{n}</span></button>)}
        </div>
        {applied.length > 0 && (
          <div className="chips">
            {applied.map(([k, v]) => <button key={k} className="chip" onClick={() => setF({ [k]: undefined } as never)} aria-label={`Remove filter ${label(k, v)}`}>{label(k, v)} <X size={11} /></button>)}
            <button className="linkbtn" onClick={() => setSt((s) => ({ ...s, page: 1, f: {} }))}>Reset filters</button>
          </div>
        )}
        <div className="faint" style={{ fontSize: 12 }} aria-live="polite">{rows.length} result{rows.length === 1 ? '' : 's'} · {siteScope(user, db).length === db.sites.length ? 'authorized for all sites' : `authorized for ${sites.map((s) => siteName(db, s)).join(', ')}`}</div>

        {shown.length ? (
          <div className="tbl-wrap">
            <table className="tbl reg-tbl">
              <thead><tr><th>Asset</th><th>Make / model</th><th>Site · zone</th><th>Service customer</th><th>Relationship</th><th>Availability</th><th>Open work</th><th>Last service</th><th>Next due</th><th>Meter</th><th>Fleet data</th><th><span className="sr-only">Actions</span></th></tr></thead>
              <tbody>
                {shown.map((a) => {
                  const m = modelOf(db, a);
                  const pm = nextPm(db, a.id);
                  const ls = lastService(db, a.id);
                  const jobs = openJobs(db, a.id);
                  const inc = openFaults(db, a.id);
                  const meter = primaryMeter(db, a);
                  const tel = telemetryStatus(db, a);
                  return (
                    <tr key={a.id} className={`click ${st.selected === a.id ? 'sel' : ''}`} onClick={() => { setSt((s) => ({ ...s, selected: a.id })); go(`equipment/${a.id}`); }}>
                      <td><a className="mono strong" href={`#equipment/${a.id}`} onClick={(e) => e.stopPropagation()}>{a.id}</a><div className="faint" style={{ fontSize: 12 }}>{typeName(db, a.typeId)}</div></td>
                      <td>{a.manufacturer}<div className="faint" style={{ fontSize: 12 }}>{m?.model ?? a.model}</div></td>
                      <td>{siteName(db, a.siteId)}<div className="faint" style={{ fontSize: 12 }}>{a.zone}</div></td>
                      <td>{a.customerId ? custName(db, a.customerId) : <span className="faint">Pool</span>}</td>
                      <td><span className="chip">{RELATIONSHIP[a.ownership]}</span></td>
                      <td>{a.lifecycle === 'Active' ? <AvailabilityBadge a={a.availability} /> : <LifecycleBadge l={a.lifecycle} />}</td>
                      <td>{inc.length || jobs.length ? <span className="mono" style={{ fontSize: 12 }}>{[...inc.filter((x) => !x.workOrderId).map((x) => x.id), ...jobs.map((w) => w.id)].slice(0, 2).join(', ')}{inc.length + jobs.length > 2 ? ' …' : ''}</span> : <span className="faint">—</span>}</td>
                      <td className="nowrap">{ls ? fmtDate(ls.at) : <span className="faint">None recorded</span>}</td>
                      <td className="nowrap">{pm ? <span className={pm.overdue ? 'txt-bad' : ''}>{fmtDate(pm.dueAt)}{pm.overdue ? ' · overdue' : ''}</span> : <span className="faint">No PM policy</span>}</td>
                      <td className="num">{meter?.unit == null ? <span className="faint">Not applicable</span> : a.meterHours == null ? <span className="faint">No reading</span> : `${a.meterHours.toLocaleString()} ${meter.unit}`}</td>
                      <td><TelemetryBadge s={tel} at={a.meterReadAt} /></td>
                      <td onClick={(e) => e.stopPropagation()}><RowMenu id={a.id} canTransfer={can(user.role, 'asset.transfer.propose')} canDraft={can(user.role, 'wo.createDraft')} onAction={(t) => {
                        if (t === 'qr') go(`equipment/${a.id}/qr`);
                        else if (t === 'meter') go(`equipment/${a.id}/meters`);
                        else if (t === 'drawer') openDrawer({ type: 'record', ref: { kind: 'asset', id: a.id } });
                        else if (t === 'transfer') requestAction({ input: { actionType: 'propose_transfer', target: { kind: 'asset', id: a.id }, params: { toSiteId: '', toZone: '', reason: '' } }, title: a.id });
                        else if (t === 'draft') requestAction({ input: { actionType: 'create_service_request_draft', target: { kind: 'asset', id: a.id }, params: { note: '' } }, title: a.id });
                      }} /></td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ) : <Empty>No assets match these filters in your authorized scope. <button className="linkbtn" onClick={() => setSt((s) => ({ ...s, f: {} }))}>Reset filters</button></Empty>}

        <div className="pager">
          <span className="faint">Showing {rows.length ? (page - 1) * st.size + 1 : 0}–{Math.min(page * st.size, rows.length)} of {rows.length}</span>
          <select className="select" aria-label="Rows per page" value={st.size} onChange={(e) => setSt((s) => ({ ...s, size: Number(e.target.value), page: 1 }))}>{[15, 25, 50].map((n) => <option key={n} value={n}>{n} per page</option>)}</select>
          <button className="btn sm icon" aria-label="Previous page" disabled={page <= 1} onClick={() => setSt((s) => ({ ...s, page: page - 1 }))}><ChevronLeft size={14} /></button>
          <span className="mono" style={{ fontSize: 12 }}>{page} / {pages}</span>
          <button className="btn sm icon" aria-label="Next page" disabled={page >= pages} onClick={() => setSt((s) => ({ ...s, page: page + 1 }))}><ChevronRight size={14} /></button>
        </div>
        <p className="faint" style={{ fontSize: 12, margin: 0 }}>Records cannot be deleted. Retirement goes through an authorized preview, and statuses change only through their governed workflows. Data as of {fmtDateTime(nowISO())} (demo clock).</p>
      </section>
    </div>
  );
}

function RowMenu({ id, onAction, canTransfer, canDraft }: { id: string; onAction: (t: string) => void; canTransfer: boolean; canDraft: boolean }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const f = (e: MouseEvent) => { if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false); };
    document.addEventListener('mousedown', f);
    return () => document.removeEventListener('mousedown', f);
  }, [open]);
  const items: [string, string, boolean][] = [['view', 'View asset', true], ['drawer', 'Quick view', true], ['qr', 'Show QR label', true], ['meter', 'Record meter reading', true], ['transfer', 'Propose transfer', canTransfer], ['draft', 'Draft service request', canDraft]];
  return (
    <div className="rowmenu" ref={ref}>
      <button className="btn sm icon ghost" aria-label={`Actions for ${id}`} aria-expanded={open} onClick={() => setOpen(!open)}><MoreHorizontal size={15} /></button>
      {open && (
        <div className="menu" role="menu">
          {items.map(([k, l, ok]) => <button key={k} role="menuitem" disabled={!ok} title={ok ? undefined : 'Your role cannot do this'} onClick={() => { setOpen(false); if (k === 'view') go(`equipment/${id}`); else onAction(k); }}>{l}</button>)}
        </div>
      )}
    </div>
  );
}
