import { Activity, Boxes, ChevronDown, FileText, FileWarning, Lock, QrCode, ScanLine, Truck, Unplug } from 'lucide-react';
import QRCode from 'qrcode';
import { useEffect, useState, type ReactNode } from 'react';
import { fmtDateTime } from '../../../domain/clock';
import type { TelemetryStatus } from '../../../domain/equipment';
import type { Asset, DB } from '../../../domain/types';
import { useApp, useDb } from '../../app-state';

export const go = (hash: string) => { location.hash = hash; };
export const siteName = (db: DB, id?: string) => db.sites.find((s) => s.id === id)?.name ?? '—';
export const custName = (db: DB, id?: string) => (id ? db.customers.find((c) => c.id === id)?.name ?? id : '—');
export const typeName = (db: DB, id: string) => db.equipmentTypes.find((t) => t.id === id)?.name ?? id;

export const EQ_TABS: { route: string; label: string; icon: ReactNode }[] = [
  { route: 'equipment', label: 'Asset registry', icon: <Truck size={14} strokeWidth={1.6} /> },
  { route: 'equipment/models', label: 'Types & models', icon: <Boxes size={14} strokeWidth={1.6} /> },
  { route: 'equipment/documents', label: 'Documents', icon: <FileText size={14} strokeWidth={1.6} /> },
  { route: 'equipment/import', label: 'Import & mapping', icon: <Unplug size={14} strokeWidth={1.6} /> },
  { route: 'equipment/exceptions', label: 'Data exceptions', icon: <FileWarning size={14} strokeWidth={1.6} /> },
  { route: 'equipment/lookup', label: 'QR lookup', icon: <ScanLine size={14} strokeWidth={1.6} /> },
];

/** Title block in the champagne/serif style: icon tile, serif title, sentence subtitle, actions on the right. */
export function PageTitle({ icon, title, sub, actions, crumbs }: { icon: ReactNode; title: ReactNode; sub?: ReactNode; actions?: ReactNode; crumbs?: ReactNode }) {
  return (
    <header className="ptitle">
      {crumbs && <div className="ptitle-crumbs">{crumbs}</div>}
      <div className="ptitle-row">
        <div className="ptitle-icon" aria-hidden>{icon}</div>
        <div className="ptitle-text"><h1 className="display">{typeof title === 'string' ? <><em>{title.split(' ')[0]}</em>{title.slice(title.split(' ')[0].length)}</> : title}</h1>{sub && <p className="muted">{sub}</p>}</div>
        {actions && <div className="ptitle-actions">{actions}</div>}
      </div>
    </header>
  );
}

export function EqTabs({ current, counts }: { current: string; counts?: Partial<Record<string, number>> }) {
  const { user } = useApp();
  const tabs = EQ_TABS.filter((t) => user.role !== 'technician' || ['equipment/lookup'].includes(t.route));
  return <TabsNav label="Equipment sections" current={current} items={tabs.map((t) => ({ ...t, count: counts?.[t.route] }))} />;
}

/** One small badge instead of long disclaimers; the full statement is in the tooltip. */
export function DemoBadge({ note }: { note?: string }) {
  return <div className="demo-badge-row"><span className="demo-badge" title={note ?? 'Synthetic demo records and fictional names. AI, fleet telemetry and integrations are simulated. Not an approved TCT system.'}><Lock size={11} /> Demo data</span></div>;
}
export function ModeStrip() { return <DemoBadge />; }

export interface TabDef { route: string; label: ReactNode; icon?: ReactNode; count?: number }
/** Shows the first few tabs and tucks the rest behind "More". The active tab is always visible. */
export function TabsNav({ items, current, label, primary = 4 }: { items: TabDef[]; current: string; label: string; primary?: number }) {
  const [open, setOpen] = useState(false);
  const activeIdx = items.findIndex((t) => current === t.route || (current.startsWith(t.route + '/') && t.route.includes('/')));
  const visible = items.slice(0, primary);
  if (activeIdx >= primary) visible[primary - 1] = items[activeIdx];
  const rest = items.filter((t) => !visible.includes(t));
  const Tab = ({ t }: { t: TabDef }) => (
    <a href={`#${t.route}`} className="tab" aria-current={current === t.route ? 'page' : undefined} onClick={() => setOpen(false)}>
      {t.icon}{t.label}{t.count ? <span className="tab-n">{t.count}</span> : null}
    </a>
  );
  return (
    <nav className="tabs smart-tabs" aria-label={label}>
      {visible.map((t) => <Tab key={t.route} t={t} />)}
      {rest.length > 0 && (
        <div className="tab-more">
          <button className="tab" aria-expanded={open} onClick={() => setOpen(!open)}>More<ChevronDown size={13} /></button>
          {open && <div className="menu tab-menu">{rest.map((t) => <Tab key={t.route} t={t} />)}</div>}
        </div>)}
    </nav>
  );
}

export function TelemetryBadge({ s, at }: { s: TelemetryStatus; at?: string | null }) {
  const cls = s === 'Connected' ? 'tel-ok' : s === 'Stale' ? 'tel-stale' : s === 'Error' ? 'tel-err' : s === 'Unmapped' ? 'tel-unm' : 'tel-na';
  return <span className={`badge ${cls}`} title={at ? `Last reading ${fmtDateTime(at)}` : undefined}><Activity size={11} />{s}</span>;
}
export function LifecycleBadge({ l }: { l: Asset['lifecycle'] }) {
  return <span className={`badge life-${l.replace(/\s/g, '')}`}>{l}</span>;
}

export function QrSvg({ value, size = 168 }: { value: string; size?: number }) {
  const [svg, setSvg] = useState('');
  useEffect(() => { QRCode.toString(value, { type: 'svg', margin: 1, errorCorrectionLevel: 'M', color: { dark: '#14120f', light: '#ffffff' } }).then(setSvg).catch(() => setSvg('')); }, [value]);
  return <div className="qr" style={{ width: size, height: size }} role="img" aria-label="QR code for the asset lookup link" dangerouslySetInnerHTML={{ __html: svg }} />;
}

export function QrLabel({ a }: { a: Asset }) {
  const db = useDb();
  const url = `${location.origin}${location.pathname}#equipment/q/${a.qrToken}`;
  return (
    <div className="qr-label" id="qr-label">
      <QrSvg value={url} />
      <div>
        <div className="mono" style={{ fontSize: 22, fontWeight: 600 }}>{a.id}</div>
        <div className="muted">{typeName(db, a.typeId)}</div>
        <div className="faint mono" style={{ fontSize: 11 }}>Lookup token {a.qrToken}</div>
        <div className="faint" style={{ fontSize: 11, marginTop: 6 }}>Opens a protected lookup. No serial, customer or site data is encoded. Access is checked for every scan.</div>
      </div>
    </div>
  );
}

export const QrIcon = QrCode;

export function downloadCsv(name: string, rows: (string | number | undefined | null)[][]) {
  const esc = (v: unknown) => { const s = v == null ? '' : String(v); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  const blob = new Blob([rows.map((r) => r.map(esc).join(',')).join('\n')], { type: 'text/csv' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}
