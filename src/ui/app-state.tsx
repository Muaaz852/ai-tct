import { createContext, useCallback, useContext, useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from 'react';
import { store } from '../data/store';
import { siteScope } from '../domain/rbac';
import type { PeriodId, Scope } from '../domain/metrics';
import type { DB, EquipmentTypeId, ID, RecordRef, User } from '../domain/types';
import type { PreviewInput } from '../services/operations';

export function useDb(): DB {
  useSyncExternalStore(store.subscribe, store.version, store.version);
  return store.get();
}

/** Re-render periodically (preview expiry countdowns). The demo clock itself is fixed. */
export function useTick(ms = 30_000) {
  const [, set] = useState(0);
  useEffect(() => {
    const t = setInterval(() => set((n) => n + 1), ms);
    return () => clearInterval(t);
  }, [ms]);
}

export type DrawerView =
  | { type: 'record'; ref: RecordRef }
  | { type: 'list'; title: string; subtitle?: string; kpi: string }
  | { type: 'exception'; key: string }
  | { type: 'briefing'; id: ID }
  | { type: 'copilot'; question?: string; exceptionKey?: string };

export interface ActionRequest {
  input: PreviewInput;
  title: string;
  context?: string;
}
export interface Toast {
  id: number;
  kind: 'ok' | 'err' | 'warn' | 'info';
  text: string;
}

interface UIPrefs {
  userId: ID;
  site: 'all' | ID;
  customer: 'all' | ID;
  typeId: 'all' | EquipmentTypeId;
  period: PeriodId;
  customFrom: string;
  customTo: string;
  palette: 'obsidian' | 'ivory';
  lang: 'en' | 'ar';
  collapsed: boolean;
}
const PREFS_KEY = 'tct-gse-demo:ui:v4';
const FILTER_DEFAULTS = { site: 'all', customer: 'all', typeId: 'all', period: 'today', customFrom: '2026-12-10', customTo: '2026-12-16' } as const;
const DEFAULT_PREFS: UIPrefs = { userId: 'U-MM', ...FILTER_DEFAULTS, palette: 'ivory', lang: 'en', collapsed: false };

function loadPrefs(): UIPrefs {
  try {
    return { ...DEFAULT_PREFS, ...JSON.parse(localStorage.getItem(PREFS_KEY) ?? '{}') };
  } catch {
    return DEFAULT_PREFS;
  }
}

interface Ctx extends UIPrefs {
  user: User;
  scope: Scope;
  scopeLabel: string;
  set: (p: Partial<UIPrefs>) => void;
  clearFilters: () => void;
  refreshedAt: number;
  refresh: () => void;
  drawer: DrawerView[];
  openDrawer: (v: DrawerView, replace?: boolean) => void;
  backDrawer: () => void;
  closeDrawer: () => void;
  action: ActionRequest | null;
  requestAction: (a: ActionRequest | null) => void;
  toasts: Toast[];
  toast: (kind: Toast['kind'], text: string) => void;
  searchOpen: boolean;
  setSearchOpen: (b: boolean) => void;
  mobileNav: boolean;
  setMobileNav: (b: boolean) => void;
}

const AppCtx = createContext<Ctx | null>(null);

export function AppProvider({ children }: { children: ReactNode }) {
  const db = useDb();
  const [prefs, setPrefs] = useState<UIPrefs>(loadPrefs);
  const [drawer, setDrawer] = useState<DrawerView[]>([]);
  const [action, requestAction] = useState<ActionRequest | null>(null);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [searchOpen, setSearchOpen] = useState(false);
  const [mobileNav, setMobileNav] = useState(false);
  const [refreshedAt, setRefreshedAt] = useState(() => Date.now());

  const user = db.users.find((u) => u.id === prefs.userId) ?? db.users[0];
  const allowedSites = siteScope(user, db);
  const site = prefs.site !== 'all' && !allowedSites.includes(prefs.site) ? 'all' : prefs.site;
  const customer = user.customerScope ?? prefs.customer;
  const scope: Scope = useMemo(
    () => ({
      siteIds: site === 'all' ? allowedSites : [site], customerId: customer === 'all' ? undefined : customer, typeId: prefs.typeId === 'all' ? undefined : prefs.typeId,
      period: prefs.period, customFrom: prefs.customFrom, customTo: prefs.customTo,
    }),
    [site, customer, prefs.typeId, prefs.period, prefs.customFrom, prefs.customTo, allowedSites.join(',')],
  );
  const scopeLabel = [
    site === 'all' ? (allowedSites.length === db.sites.length ? 'All sites' : allowedSites.map((s) => db.sites.find((x) => x.id === s)?.name).join(', ')) : db.sites.find((s) => s.id === site)?.name,
    customer === 'all' ? 'all customers' : db.customers.find((c) => c.id === customer)?.name,
    prefs.typeId === 'all' ? 'all equipment' : db.equipmentTypes.find((t) => t.id === prefs.typeId)?.name,
  ].filter(Boolean).join(' · ');

  const set = useCallback((p: Partial<UIPrefs>) => {
    setPrefs((cur) => {
      const next = { ...cur, ...p };
      try { localStorage.setItem(PREFS_KEY, JSON.stringify(next)); } catch { /* ignore */ }
      return next;
    });
  }, []);

  useEffect(() => {
    document.documentElement.dataset.palette = prefs.palette;
    document.documentElement.lang = prefs.lang;
    document.documentElement.dir = prefs.lang === 'ar' ? 'rtl' : 'ltr';
  }, [prefs.palette, prefs.lang]);

  const toast = useCallback((kind: Toast['kind'], text: string) => {
    const id = Date.now() + Math.random();
    setToasts((t) => [...t.slice(-3), { id, kind, text }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), kind === 'err' ? 10000 : 6500);
  }, []);

  const value: Ctx = {
    ...prefs, site, customer, user, scope, scopeLabel, set,
    clearFilters: () => set({ ...FILTER_DEFAULTS }),
    refreshedAt,
    refresh: () => { store.touch(); setRefreshedAt(Date.now()); },
    drawer,
    openDrawer: (v, replace) => setDrawer((d) => (replace ? [v] : [...d, v])),
    backDrawer: () => setDrawer((d) => d.slice(0, -1)),
    closeDrawer: () => setDrawer([]),
    action, requestAction, toasts, toast, searchOpen, setSearchOpen, mobileNav, setMobileNav,
  };
  return <AppCtx.Provider value={value}>{children}</AppCtx.Provider>;
}

export function useApp() {
  const c = useContext(AppCtx);
  if (!c) throw new Error('AppProvider missing');
  return c;
}
