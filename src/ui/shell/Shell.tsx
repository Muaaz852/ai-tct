import { woTabsFor } from '../pages/workorders/common';
import { plTabsFor } from '../pages/planning/common';
import {
  AlertOctagon, BarChart3, Bell, Bot, Building2, CalendarCheck, CalendarClock, CalendarRange, ChevronDown, ClipboardList, FlaskConical, Globe, HardHat, Languages,
  LayoutDashboard, Layers, Users, Wrench, Menu, Moon, Package, PanelLeftClose, PanelLeftOpen, Plug, Radar, RotateCcw, Search, Settings, ShieldCheck, Sparkles, Sun, Truck, Workflow,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { store } from '../../data/store';
import { fmtDateTime, fmtTime, nowISO } from '../../domain/clock';
import { PERIODS } from '../../domain/metrics';
import { ActionError } from '../../services/errors';
import { can, canAccessModule, ROLES, siteScope } from '../../domain/rbac';
import type { ModuleId } from '../../domain/types';
import { MODULES, type ModuleDef } from '../../modules/registry';
import { assetVisible } from '../../domain/equipment';
import { demoFleetEvents, ingestFleetEvent, markNotificationsRead } from '../../services/operations';
import { useApp, useDb, useTick } from '../app-state';

const ICONS: Record<ModuleId, ReactNode> = {
  M01: <LayoutDashboard size={17} strokeWidth={1.5} />, M02: <Truck size={17} strokeWidth={1.5} />, M03: <AlertOctagon size={17} strokeWidth={1.5} />,
  M04: <CalendarClock size={17} strokeWidth={1.5} />, M05: <ClipboardList size={17} strokeWidth={1.5} />, M06: <CalendarRange size={17} strokeWidth={1.5} />,
  M07: <HardHat size={17} strokeWidth={1.5} />, M08: <ShieldCheck size={17} strokeWidth={1.5} />, M09: <Package size={17} strokeWidth={1.5} />,
  M10: <Building2 size={17} strokeWidth={1.5} />, M11: <Globe size={17} strokeWidth={1.5} />, M12: <CalendarCheck size={17} strokeWidth={1.5} />,
  M13: <BarChart3 size={17} strokeWidth={1.5} />, M14: <Bot size={17} strokeWidth={1.5} />, M15: <Radar size={17} strokeWidth={1.5} />,
  M16: <Workflow size={17} strokeWidth={1.5} />, M17: <Plug size={17} strokeWidth={1.5} />, M18: <Settings size={17} strokeWidth={1.5} />,
};
export const moduleIcon = (id: ModuleId) => ICONS[id];

const GROUP_ICON: Record<string, ReactNode> = {
  Workspace: <LayoutDashboard size={17} strokeWidth={1.5} />, 'Coming soon': <Layers size={17} strokeWidth={1.5} />, Operations: <LayoutDashboard size={17} strokeWidth={1.5} />, Maintenance: <Wrench size={17} strokeWidth={1.5} />, Resources: <Layers size={17} strokeWidth={1.5} />,
  Customers: <Users size={17} strokeWidth={1.5} />, 'Insight & AI': <Sparkles size={17} strokeWidth={1.5} />, Platform: <Settings size={17} strokeWidth={1.5} />,
};

const SECTIONS: { label: string; labelAr: string; ids: ModuleId[] }[] = [
  { label: 'Workspace', labelAr: 'مساحة العمل', ids: ['M01', 'M02', 'M03', 'M04', 'M05', 'M06'] },
  { label: 'Coming soon', labelAr: 'قريباً', ids: ['M07', 'M08', 'M09', 'M10', 'M11', 'M12', 'M13', 'M15', 'M16', 'M17', 'M18'] },
];

export function Sidebar({ current, sub }: { current: ModuleDef; sub: string }) {
  const { user, collapsed, set, lang, setMobileNav, site } = useApp();
  const db = useDb();
  const sites = siteScope(user, db);
  const ar = lang === 'ar';
  const [closed, setClosed] = useState<Record<string, boolean>>({ 'Coming soon': true });
  return (
    <nav className="sidebar" aria-label="Modules">
      <div className="brand">
        <div className="brand-mark" aria-hidden>TCT</div>
        <div className="brand-text"><div className="brand-name">TCT Operations demo</div><div className="brand-sub">{ar ? 'نموذج تجريبي' : 'Demo prototype'}</div></div>
      </div>
      <label className="cur-site"><span>Current site</span>
        <select className="select" value={site} onChange={(e) => set({ site: e.target.value })} aria-label="Current site">
          {sites.length > 1 && <option value="all">All permitted sites ({sites.length})</option>}
          {sites.map((id) => <option key={id} value={id}>{db.sites.find((x) => x.id === id)?.name}</option>)}
        </select>
      </label>
      {SECTIONS.map((s) => {
        const items = s.ids.filter((id) => canAccessModule(user.role, id)).map((id) => MODULES.find((m) => m.id === id)!);
        if (!items.length) return null;
        return (
          <div key={s.label} className="nav-sec">
            {(() => { const open = !closed[s.label] || items.some((m) => m.id === current.id); return (<>
            <button className="nav-gh" aria-expanded={open} onClick={() => setClosed({ ...closed, [s.label]: open })}>
              {GROUP_ICON[s.label]}<span className="lbl">{ar ? s.labelAr : s.label}</span><ChevronDown size={14} className={`chev ${open ? 'open' : ''}`} />
            </button>
            <div className="nav-body" hidden={!open && !collapsed}>
            {items.map((m) => (
              <div key={m.id}>
                <a href={`#${m.route}`} className="nav-item" aria-current={m.id === current.id && (m.id === 'M01' ? sub === 'operations' : m.id === 'M02' ? !/^equipment\/(new|models|documents|import|exceptions|lookup)$/.test(sub) : m.id === 'M03' ? !/^breakdowns\/(new|events|triage|recovery|repeat-faults|activity)$/.test(sub) : m.id === 'M04' ? sub === 'preventive' : m.id === 'M05' ? sub === 'work-orders' : m.id === 'M06' ? sub === 'planning' : true) ? 'page' : undefined} title={`${m.id} ${m.title}${m.status === 'pending' ? ' (planned)' : ''}`} onClick={() => setMobileNav(false)}>
                  {ICONS[m.id]}<span className="lbl">{ar ? m.navAr : m.nav}</span>{m.status === 'pending' ? <span className="pend">{m.id}</span> : <span className="live-dot" title="Implemented">Live</span>}
                </a>
                {m.id === 'M02' && current.id === 'M02' && user.role !== 'technician' && (
                  <div className="subnav">
                    {[['equipment/new', 'Register asset'], ['equipment/models', 'Types & models'], ['equipment/documents', 'Documents'], ['equipment/import', 'Import & mapping'], ['equipment/exceptions', 'Data exceptions'], ['equipment/lookup', 'QR lookup']].map(([r, l]) => (
                      <a key={r} href={`#${r}`} className="nav-item sub" aria-current={sub === r ? 'page' : undefined} onClick={() => setMobileNav(false)}><span className="lbl">{l}</span></a>
                    ))}
                  </div>
                )}
                {m.id === 'M03' && current.id === 'M03' && !['customer', 'technician', 'storekeeper'].includes(user.role) && (
                  <div className="subnav">
                    {[['breakdowns/new', 'Report a fault'], ['breakdowns/events', 'Fleet events'], ['breakdowns/triage', 'Triage & escalations'], ['breakdowns/recovery', 'Recovery'], ['breakdowns/repeat-faults', 'Repeat faults'], ['breakdowns/activity', 'Activity']].map(([r, l]) => (
                      <a key={r} href={`#${r}`} className="nav-item sub" aria-current={sub === r ? 'page' : undefined} onClick={() => setMobileNav(false)}><span className="lbl">{l}</span></a>
                    ))}
                  </div>
                )}
                {m.id === 'M04' && current.id === 'M04' && (
                  <div className="subnav">
                    {[['preventive/policies', 'Policies'], ['preventive/enrollments', 'Enrollments'], ['preventive/due', 'Due board'], ['preventive/calendar', 'Calendar'], ['preventive/history', 'Service history'], ['preventive/exceptions', 'Exceptions & approvals'], ['preventive/automation', 'Automation']].map(([r, l]) => (
                      <a key={r} href={`#${r}`} className="nav-item sub" aria-current={sub.startsWith(r) ? 'page' : undefined} onClick={() => setMobileNav(false)}><span className="lbl">{l}</span></a>
                    ))}
                  </div>
                )}
                {m.id === 'M05' && current.id === 'M05' && (
                  <div className="subnav">
                    {woTabsFor(user.role).filter((t) => t.route !== 'work-orders').map((t) => (
                      <a key={t.route} href={`#${t.route}`} className="nav-item sub" aria-current={sub.split('?')[0] === t.route ? 'page' : undefined} onClick={() => setMobileNav(false)}><span className="lbl">{t.label}</span></a>
                    ))}
                  </div>
                )}
                {m.id === 'M06' && current.id === 'M06' && (
                  <div className="subnav">
                    {plTabsFor(user.role).filter((t) => t.route !== 'planning').map((t) => (
                      <a key={t.route} href={`#${t.route}`} className="nav-item sub" aria-current={sub.split('?')[0] === t.route ? 'page' : undefined} onClick={() => setMobileNav(false)}><span className="lbl">{t.label}</span></a>
                    ))}
                  </div>
                )}
                {m.id === 'M01' && current.id === 'M01' && user.role !== 'technician' && (
                  <div className="subnav">
                    {[['operations-queue', 'Priority queue'], ['operations-briefing', 'AI briefing'], ['operations-activity', 'Activity & audit']].map(([r, l]) => (
                      <a key={r} href={`#${r}`} className="nav-item sub" aria-current={sub === r ? 'page' : undefined} onClick={() => setMobileNav(false)}><span className="lbl">{l}</span></a>
                    ))}
                  </div>
                )}
              </div>
            ))}
            {s.label === 'Workspace' && (
              <a href="#ai-copilot" className="nav-item" aria-current={sub === 'ai-copilot' ? 'page' : undefined} onClick={() => setMobileNav(false)}><Sparkles size={17} strokeWidth={1.5} /><span className="lbl">AI Copilot</span></a>
            )}
            </div></>); })()}
          </div>
        );
      })}
      <div className="side-foot">
        <a href="#demo-settings" className="nav-item" aria-current={sub === 'demo-settings' ? 'page' : undefined} onClick={() => setMobileNav(false)}><FlaskConical size={17} strokeWidth={1.5} /><span className="lbl">Demo settings</span></a>
        <button className="nav-item" onClick={() => set({ collapsed: !collapsed })} aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}>
          {collapsed ? <PanelLeftOpen size={17} strokeWidth={1.5} /> : <PanelLeftClose size={17} strokeWidth={1.5} />}<span className="lbl">{ar ? 'طي القائمة' : 'Keep sidebar open'}</span>
        </button>
        <div className="side-foot-text faint" style={{ fontSize: 11, padding: '0 8px', lineHeight: '15px' }}>Signed in as {user.name} · {ROLES[user.role].label}<br />Demo access, not authentication</div>
      </div>
    </nav>
  );
}

function useOutside(ref: React.RefObject<HTMLElement | null>, close: () => void) {
  useEffect(() => {
    const f = (e: MouseEvent) => { if (ref.current && !ref.current.contains(e.target as Node)) close(); };
    document.addEventListener('mousedown', f);
    return () => document.removeEventListener('mousedown', f);
  }, [close]);
}

export function Topbar({ current }: { current: ModuleDef }) {
  useTick(20_000);
  const db = useDb();
  const app = useApp();
  const { user, openDrawer, setSearchOpen, set, palette, lang, setMobileNav, mobileNav } = app;
  const [menu, setMenu] = useState<'' | 'role' | 'notes' | 'demo'>('');
  const ref = useRef<HTMLDivElement>(null);
  useOutside(ref, () => setMenu(''));
  const sites = siteScope(user, db);
  const notes = db.notifications.filter((n) => n.toRole === user.role && (!n.toSiteId || sites.includes(n.toSiteId))).sort((a, b) => b.at.localeCompare(a.at));
  const unread = notes.filter((n) => !n.read).length;
  const now = nowISO();

  const replay = (kind: 'new' | 'unmapped') => {
    const ev = demoFleetEvents(store.get());
    try {
      const r = ingestFleetEvent(user, kind === 'unmapped' ? ev.unmapped : ev.newAlert);
      if (r.outcome === 'recorded') app.toast('warn', `Fleet alert recorded (${r.telemetryId}): ${r.assetId} set to Breakdown, incident ${r.faultId} opened, supervisor notified.`);
      else if (r.outcome === 'duplicate') app.toast('info', `Duplicate event ignored (already ${r.existingId}). No new incident, job or notification.`);
      else app.toast('err', `Event rejected: ${r.reason}`);
    } catch (e) { app.toast('err', e instanceof ActionError ? e.message : (e as Error).message); }
    setMenu('');
  };

  return (
    <>
      <div className="demo-strip" role="note">
        <FlaskConical size={13} /><b>Demo data</b>
        <span>Fictional names and simulated integrations · not an approved TCT system</span>
      </div>
      <header className="topbar" ref={ref}>
        <button className="btn icon ghost only-mobile" aria-label="Open navigation" onClick={() => setMobileNav(!mobileNav)}><Menu size={18} /></button>
        <div className="crumbs"><span>TCT</span><span>/</span><span>{current.group}</span><span>/</span><b>{lang === 'ar' ? current.navAr : current.nav}</b><span className="faint mono" style={{ fontSize: 11 }}>{current.id}</span></div>
        <button className="searchbtn" onClick={() => setSearchOpen(true)} aria-label="Search records"><Search size={15} /><span className="s-txt">Search assets, jobs, technicians</span><span className="kbd">⌘K</span></button>
        <span className="live" title="Fleet events in this demo come from a simulated gateway"><i />Simulated feed</span>
        <div className="clock" title="Fixed demo clock, Asia/Riyadh. Advances only through scenario events.">{fmtTime(now)} AST<small>{fmtDateTime(now).split(",")[0]} 2026 · demo clock</small></div>
        {can(user.role, 'fleet.replay') && (
          <div className="rel">
            <button className="btn sm locked" onClick={() => setMenu(menu === 'demo' ? '' : 'demo')} aria-expanded={menu === 'demo'}><FlaskConical size={14} />Demo controls<ChevronDown size={13} /></button>
            {menu === 'demo' && (
              <div className="menu" role="menu">
                <div className="m-h">Simulated fleet gateway</div>
                <button className="mi" onClick={() => replay('new')}>Send new alert: BTT-107 DRV-310<small>Unique, mapped event at Demo Site A. Opens an incident, sets Breakdown, notifies the supervisor.</small></button>
                <button className="mi" onClick={() => replay('new')}>Replay the same event<small>De-duplicated: no second incident, job or notification.</small></button>
                <button className="mi" onClick={() => replay('unmapped')}>Send an unmapped event<small>Rejected with a visible failed run.</small></button>
                <div className="m-h">More</div>
                <a className="mi" href="#demo-settings" onClick={() => setMenu('')}>All demo controls and reset<small>Gateway outage, failure injection, clock, role, reset with confirmation.</small></a>
              </div>
            )}
          </div>
        )}
        <div className="rel">
          <button className="btn icon ghost" aria-label={`Notifications, ${unread} unread`} onClick={() => setMenu(menu === 'notes' ? '' : 'notes')}>
            <Bell size={17} />{unread > 0 && <span className="mono" style={{ position: 'absolute', top: 2, insetInlineEnd: 2, background: 'var(--critical)', color: '#fff', borderRadius: 999, fontSize: 9, lineHeight: '14px', minWidth: 14, padding: '0 3px' }}>{unread}</span>}
          </button>
          {menu === 'notes' && (
            <div className="menu" style={{ width: 360 }}>
              <div className="card-h" style={{ padding: '4px 8px' }}><b style={{ fontSize: 13 }}>Notifications</b><span className="sp">{unread > 0 && <button className="btn ghost sm" onClick={() => markNotificationsRead(user, notes.map((n) => n.id))}>Mark all read</button>}</span></div>
              {notes.length === 0 && <div className="empty">No notifications for {ROLES[user.role].label}.</div>}
              {notes.slice(0, 8).map((n) => (
                <button key={n.id} className="mi" onClick={() => { markNotificationsRead(user, [n.id]); setMenu(''); if (n.link) openDrawer({ type: 'record', ref: n.link }); }}>
                  <span style={{ fontWeight: n.read ? 400 : 600 }}><span style={{ color: n.severity === 'critical' ? 'var(--critical)' : n.severity === 'warning' ? 'var(--warning)' : 'var(--info)' }}>●</span> {n.title}</span>
                  <small>{n.body} · {fmtDateTime(n.at)}{n.ruleId ? ` · rule ${n.ruleId}` : ''}</small>
                </button>
              ))}
              <div className="faint" style={{ fontSize: 11, padding: '4px 10px' }}>In-app only. Email and SMS gateways are not connected.</div>
            </div>
          )}
        </div>
        <button className="btn sm" onClick={() => openDrawer({ type: 'copilot' }, true)} disabled={user.role === 'customer'}><Sparkles size={14} />Copilot</button>
        <button className="btn icon ghost" aria-label="Toggle light or dark palette" onClick={() => set({ palette: palette === 'obsidian' ? 'ivory' : 'obsidian' })} title={palette === 'obsidian' ? 'Ivory & Champagne (light)' : 'Obsidian & Champagne (dark)'}>{palette === 'obsidian' ? <Sun size={16} /> : <Moon size={16} />}</button>
        <button className="btn icon ghost" aria-label="Toggle Arabic preview" onClick={() => set({ lang: lang === 'en' ? 'ar' : 'en' })} title={lang === 'en' ? 'العربية: partial preview (navigation only, right-to-left)' : 'English'}><Languages size={16} /></button>
        <div className="rel">
          <button className="btn sm" onClick={() => setMenu(menu === 'role' ? '' : 'role')} aria-expanded={menu === 'role'}>
            <span style={{ width: 22, height: 22, borderRadius: 999, background: 'var(--accent-soft)', display: 'grid', placeItems: 'center', fontSize: 10, fontWeight: 700 }}>{user.name.split(' ').map((x) => x[0]).slice(0, 2).join('')}</span>
            <span style={{ display: 'grid', textAlign: 'start', lineHeight: '14px' }}><span>{user.name}</span><span className="faint role-sub" style={{ fontSize: 11 }}>{ROLES[user.role].label}</span></span><ChevronDown size={13} />
          </button>
          {menu === 'role' && (
            <div className="menu" style={{ maxHeight: '70vh', overflowY: 'auto' }}>
              <div className="m-h">Demo role switcher · not real authentication</div>
              {db.users.map((u) => (
                <button key={u.id} className="mi" onClick={() => { set({ userId: u.id }); app.closeDrawer(); setMenu(''); app.toast('info', `Now viewing as ${u.name} (${ROLES[u.role].label}).`); }} style={u.id === user.id ? { background: 'var(--accent-soft)' } : undefined}>
                  {u.name}<small>{u.title} · {u.siteScope === 'all' ? 'All sites' : u.siteScope.join(', ')}</small>
                </button>
              ))}
            </div>
          )}
        </div>
      </header>
    </>
  );
}

export function FilterBar() {
  const db = useDb();
  const { user, site, customer, typeId, period, customFrom, customTo, set, clearFilters, refresh, refreshedAt } = useApp();
  const sites = siteScope(user, db);
  const fleet = db.integrations.find((i) => i.id === 'INT-FLEET')!;
  return (
    <div className="filterbar" role="group" aria-label="Filters">
      <label className="fl"><span>Site</span><select className="select" value={site} onChange={(e) => set({ site: e.target.value })}>
        {sites.length > 1 && <option value="all">All permitted sites ({sites.length})</option>}
        {sites.map((s) => <option key={s} value={s}>{db.sites.find((x) => x.id === s)?.name}</option>)}
      </select></label>
      <label className="fl"><span>Customer</span><select className="select" value={customer} onChange={(e) => set({ customer: e.target.value })} disabled={!!user.customerScope}>
        <option value="all">All customers</option>
        {db.customers.filter((c) => c.siteIds.some((s) => sites.includes(s))).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
      </select></label>
      <label className="fl"><span>Equipment</span><select className="select" value={typeId} onChange={(e) => set({ typeId: e.target.value as typeof typeId })}>
        <option value="all">All categories</option>
        {db.equipmentTypes.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
      </select></label>
      <div className="fl"><span>Date range (period metrics)</span><div className="seg" role="group" aria-label="Date range">
        {PERIODS.map((p) => <button key={p.id} aria-pressed={period === p.id} onClick={() => set({ period: p.id })}>{p.label}</button>)}
      </div></div>
      {period === 'custom' && <div className="fl"><span>From / to</span><div style={{ display: 'flex', gap: 4 }}>
        <input type="date" className="input" value={customFrom} max={customTo} onChange={(e) => set({ customFrom: e.target.value })} aria-label="From date" />
        <input type="date" className="input" value={customTo} min={customFrom} max="2026-12-16" onChange={(e) => set({ customTo: e.target.value })} aria-label="To date" />
      </div></div>}
      <div className="fl asof"><span>As of (snapshot)</span><b className="mono">{fmtDateTime(nowISO())} AST</b></div>
      <div className="fl-actions">
        <button className="btn sm" onClick={refresh} title="Recompute every view from the shared store"><RotateCcw size={13} />Refresh</button>
        <button className="btn sm ghost" onClick={clearFilters}>Clear filters</button>
        <span className="faint" style={{ fontSize: 11 }}>Updated {new Date(refreshedAt).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', second: '2-digit' })} (your time) · fleet data {fleet.health === 'Down' ? <b className="err-t">gateway down</b> : `synced ${fmtTime(fleet.lastSyncAt)}`}</span>
      </div>
    </div>
  );
}

export function SearchPalette() {
  const db = useDb();
  const { searchOpen, setSearchOpen, openDrawer, user } = useApp();
  const [q, setQ] = useState('');
  const [sel, setSel] = useState(0);
  useEffect(() => {
    const f = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); setSearchOpen(true); }
      if (e.key === 'Escape') setSearchOpen(false);
    };
    window.addEventListener('keydown', f);
    return () => window.removeEventListener('keydown', f);
  }, []);
  const sites = siteScope(user, db);
  const results = useMemo(() => {
    const t = q.trim().toLowerCase();
    if (!t) return [];
    const out: { kind: any; id: string; label: string; sub: string }[] = [];
    const isCust = user.role === 'customer';
    for (const a of db.assets) if (assetVisible(db, user, a) && `${a.id} ${a.model} ${a.serial}`.toLowerCase().includes(t)) out.push({ kind: 'asset', id: a.id, label: a.id, sub: `${a.model} · ${a.availability}` });
    for (const w of db.workOrders) if (sites.includes(w.siteId) && (!isCust || w.customerId === user.customerScope) && (user.role !== 'technician' || w.assignedTechnicianId === user.technicianId) && `${w.id} ${w.title} ${w.assetId}`.toLowerCase().includes(t)) out.push({ kind: 'workOrder', id: w.id, label: w.id, sub: `${w.title} · ${w.status}` });
    for (const x of db.technicians) if (!isCust && sites.includes(x.siteId) && x.name.toLowerCase().includes(t)) out.push({ kind: 'technician', id: x.id, label: x.name, sub: `${x.grade} · ${x.shift}` });
    for (const c of db.customers) if ((!isCust || c.id === user.customerScope) && c.name.toLowerCase().includes(t)) out.push({ kind: 'customer', id: c.id, label: c.name, sub: c.type });
    for (const d of db.knowledge) if (d.audience.includes(user.role) && `${d.id} ${d.title}`.toLowerCase().includes(t)) out.push({ kind: 'knowledge', id: d.chunks[0].id, label: `${d.id} rev ${d.revision}`, sub: `${d.title} · ${d.status}` });
    return out.slice(0, 30);
  }, [q, db, user.id]);
  if (!searchOpen) return null;
  const go = (i: number) => { const r = results[i]; if (!r) return; setSearchOpen(false); setQ(''); openDrawer({ type: 'record', ref: { kind: r.kind, id: r.id } }, true); };
  return (
    <>
      <div className="scrim" onClick={() => setSearchOpen(false)} />
      <div className="palette" role="dialog" aria-label="Search">
        <input autoFocus value={q} placeholder="Search assets, work orders, technicians, customers, knowledge…" onChange={(e) => { setQ(e.target.value); setSel(0); }}
          onKeyDown={(e) => { if (e.key === 'ArrowDown') setSel((s) => Math.min(s + 1, results.length - 1)); if (e.key === 'ArrowUp') setSel((s) => Math.max(0, s - 1)); if (e.key === 'Enter') go(sel); }} />
        <div className="res">
          {!q && <div className="empty">Try GPU-024, WO-1208, Hassan or KB-OPS. Results respect your role and site scope.</div>}
          {q && !results.length && <div className="empty">No matching records in your scope.</div>}
          {results.map((r, i) => (
            <div key={r.kind + r.id} className="r" aria-selected={i === sel} onMouseEnter={() => setSel(i)} onClick={() => go(i)}>
              <span className="faint" style={{ fontSize: 11 }}>{r.kind === 'workOrder' ? 'Work order' : r.kind[0].toUpperCase() + r.kind.slice(1)}</span>
              <span><b className="mono">{r.label}</b> <span className="muted">{r.sub}</span></span><span className="kbd">↵</span>
            </div>
          ))}
        </div>
      </div>
    </>
  );
}
