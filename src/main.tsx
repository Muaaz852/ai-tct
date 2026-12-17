import { StrictMode, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { canAccessModule, ROLES } from './domain/rbac';
import { MODULES, moduleById, moduleByRoute } from './modules/registry';
import { AppProvider, useApp } from './ui/app-state';
import { ActionPreview } from './ui/components/ActionPreview';
import { DrawerHost, Toasts } from './ui/components/Overlays';
import { GuidedDemoHost } from './ui/components/GuidedDemo';
import CommandCenter from './ui/pages/CommandCenter';
import { ActivityPage, BriefingPage, DemoSettings, QueuePage, TechnicianHome } from './ui/pages/OpsPages';
import PendingModule from './ui/pages/PendingModule';
import AssetProfile from './ui/pages/equipment/AssetProfile';
import { DataExceptionsPage, ImportPage, LookupPage } from './ui/pages/equipment/DataPages';
import { DocumentsPage, ModelsPage } from './ui/pages/equipment/Library';
import Register from './ui/pages/equipment/Register';
import Registry from './ui/pages/equipment/Registry';
import BdOverview from './ui/pages/breakdowns/Overview';
import BdReport from './ui/pages/breakdowns/ReportPage';
import BdEvents from './ui/pages/breakdowns/EventsPage';
import BdWorkspace from './ui/pages/breakdowns/Workspace';
import { IncidentActivityPage, RecoveryPage, RepeatFaultsPage, TriagePage } from './ui/pages/breakdowns/Boards';
import { isReporterOnly } from './ui/pages/breakdowns/common';
import { PmAutomation, PmCalendar, PmDueBoard, PmEnrollments, PmExceptions, PmHistory, PmOccurrence, PmOverview, PmPolicies } from './ui/pages/preventive';
import { MobilePage } from './ui/pages/mobile';
import { QualityPage } from './ui/pages/quality';
import { InventoryPage } from './ui/pages/inventory';
import { PortalPage } from './ui/pages/portal';
import { RentalPage } from './ui/pages/rental';
import { ReportsPage } from './ui/pages/reports';
import { CopilotHome } from './ui/pages/copilot';
import { IntelligencePage } from './ui/pages/intelligence';
import { AutomationPage } from './ui/pages/automation';
import { IntegrationsPage } from './ui/pages/integrations';
import { AdministrationPage } from './ui/pages/administration';
import { installAutomation } from './services/automation';
import { CustomersPage } from './ui/pages/customers';
import { PlanAssistant, PlanCalendar, PlanConflicts, PlanDispatch, PlanHistory, PlanMyShift, PlanOverview, PlanResources, PlanRoster } from './ui/pages/planning';
import { WoAssigned, WoBlockers, WoBoard, WoHistory, WoList, WoNewJob, WoOverview, WoReviews, WoTemplates, WoWorkspace } from './ui/pages/workorders';
import { FilterBar, SearchPalette, Sidebar, Topbar } from './ui/shell/Shell';
import { LoginPage } from './ui/pages/login';
import { readSession } from './ui/session';
import './ui/styles.css';

/** Plain hash routes (artifact-safe). M01 sub-routes map to the M01 module. */
const M01_SUBROUTES = ['operations-queue', 'operations-briefing', 'operations-activity', 'ai-copilot', 'demo-settings'];

function useHash() {
  const [h, set] = useState(() => location.hash.replace(/^#/, ''));
  useEffect(() => {
    const f = () => { set(location.hash.replace(/^#/, '')); window.scrollTo({ top: 0 }); };
    window.addEventListener('hashchange', f);
    return () => window.removeEventListener('hashchange', f);
  }, []);
  return h;
}

const EQ_SIMPLE = ['', 'new', 'models', 'documents', 'import', 'exceptions', 'lookup'];
function equipmentPage(sub: string, technician: boolean) {
  const parts = sub.split('/').slice(1).map(decodeURIComponent);
  const [a = '', b] = parts;
  if (a === 'q') return <LookupPage key={b} token={b} />;
  if (technician && EQ_SIMPLE.includes(a)) return <LookupPage />;
  if (a === '') return <Registry />;
  if (a === 'new') return <Register />;
  if (a === 'models') return <ModelsPage />;
  if (a === 'documents') return <DocumentsPage />;
  if (a === 'import') return <ImportPage />;
  if (a === 'exceptions') return <DataExceptionsPage />;
  if (a === 'lookup') return <LookupPage />;
  return <AssetProfile key={a} id={a.toUpperCase()} tab={b} />;
}

function breakdownsPage(sub: string, role: string) {
  const [a = '', b] = sub.split('/').slice(1).map(decodeURIComponent);
  const reporter = isReporterOnly(role);
  if (a === 'new') return <BdReport />;
  if (a === '' || (reporter && ['events', 'triage', 'recovery', 'repeat-faults', 'activity'].includes(a))) return <BdOverview />;
  if (a === 'events') return <BdEvents />;
  if (a === 'triage') return <TriagePage />;
  if (a === 'recovery') return <RecoveryPage />;
  if (a === 'repeat-faults') return <RepeatFaultsPage />;
  if (a === 'activity') return <IncidentActivityPage />;
  return <BdWorkspace key={a} id={a.toUpperCase()} tab={b} />;
}

function preventivePage(sub: string) {
  const [a = '', b] = sub.split('/').slice(1).map(decodeURIComponent);
  if (a === 'policies') return <PmPolicies id={b} />;
  if (a === 'enrollments') return <PmEnrollments asset={b} />;
  if (a === 'due') return <PmDueBoard key={b} initial={b} />;
  if (a === 'calendar') return <PmCalendar />;
  if (a === 'occurrences') return <PmOccurrence key={b} id={b} />;
  if (a === 'history') return <PmHistory />;
  if (a === 'exceptions') return <PmExceptions />;
  if (a === 'automation') return <PmAutomation />;
  return <PmOverview />;
}

function workOrdersPage(sub: string, role: string) {
  const [a0 = '', b] = sub.split('?')[0].split('/').slice(1).map(decodeURIComponent);
  const a = a0 === '' && role === 'technician' ? 'assigned' : a0;
  if (a === '') return <WoOverview />;
  if (a === 'list') return <WoList />;
  if (a === 'board') return <WoBoard />;
  if (a === 'new') return <WoNewJob key={sub} />;
  if (a === 'assigned') return <WoAssigned />;
  if (a === 'blockers') return <WoBlockers />;
  if (a === 'reviews') return <WoReviews />;
  if (a === 'history') return <WoHistory />;
  if (a === 'templates') return <WoTemplates />;
  return <WoWorkspace key={a} id={a.toUpperCase()} tab={b} />;
}

function planningPage(sub: string, role: string) {
  const a0 = sub.split('?')[0].split('/')[1] ?? '';
  const a = a0 === '' && role === 'technician' ? 'my-shift' : a0;
  if (a === 'dispatch') return <PlanDispatch />;
  if (a === 'calendar') return <PlanCalendar />;
  if (a === 'roster') return <PlanRoster />;
  if (a === 'resources') return <PlanResources />;
  if (a === 'assistant') return <PlanAssistant />;
  if (a === 'conflicts') return <PlanConflicts />;
  if (a === 'my-shift') return <PlanMyShift />;
  if (a === 'history') return <PlanHistory />;
  return <PlanOverview />;
}

function App() {
  const { user, collapsed, mobileNav, setMobileNav, closeDrawer, requestAction } = useApp();
  const hash = useHash() || 'operations';
  useEffect(() => { closeDrawer(); requestAction(null); }, [hash]); // eslint-disable-line react-hooks/exhaustive-deps
  const firstAllowed = user.role === 'customer' ? moduleById('M11') : MODULES.find((m) => canAccessModule(user.role, m.id))!;
  const [head] = hash.split('/');
  const requested = M01_SUBROUTES.includes(hash) ? moduleById('M01') : moduleByRoute(head) ?? firstAllowed;
  const allowed = canAccessModule(user.role, requested.id) || hash === 'demo-settings';
  const current = allowed ? requested : firstAllowed;
  const sub = allowed ? hash : current.route;
  useEffect(() => { document.title = `${current.nav} · TCT Operations demo`; }, [current.id]);
  const technician = user.role === 'technician';
  const page = () => {
    if (sub === 'demo-settings') return <DemoSettings />;
    if ((user.status ?? 'Active') !== 'Active') return <div className="page"><div className="callout warn">This demo account is {user.status?.toLowerCase()}. It has no access; open Demo controls to switch to another account.</div></div>;
    if (current.id === 'M02') return equipmentPage(sub, user.role === 'technician');
    if (current.id === 'M03') return breakdownsPage(sub, user.role);
    if (current.id === 'M04') return preventivePage(sub);
    if (current.id === 'M05') return workOrdersPage(sub, user.role);
    if (current.id === 'M06') return planningPage(sub, user.role);
    if (current.id === 'M07') return <MobilePage sub={sub} />;
    if (current.id === 'M08') return <QualityPage sub={sub} />;
    if (current.id === 'M09') return <InventoryPage sub={sub} />;
    if (current.id === 'M10') return <CustomersPage sub={sub} />;
    if (current.id === 'M11') return <PortalPage sub={sub} />;
    if (current.id === 'M12') return <RentalPage sub={sub} />;
    if (current.id === 'M13') return <ReportsPage sub={sub} />;
    if (current.id === 'M14') return <CopilotHome sub={sub} />;
    if (current.id === 'M15') return <IntelligencePage sub={sub} />;
    if (current.id === 'M16') return <AutomationPage sub={sub} />;
    if (current.id === 'M17') return <IntegrationsPage sub={sub} />;
    if (current.id === 'M18') return <AdministrationPage sub={sub} />;
    if (current.id !== 'M01') return <PendingModule m={current} />;
    if (technician) return <TechnicianHome />;
    if (sub === 'operations-queue') return <QueuePage />;
    if (sub === 'operations-briefing') return <BriefingPage />;
    if (sub === 'operations-activity') return <ActivityPage />;
    if (sub === 'ai-copilot') return <CopilotHome sub="copilot" />;
    return <CommandCenter />;
  };
  return (
    <div className={`app ${collapsed ? 'collapsed' : ''} ${mobileNav ? 'mobile-open' : ''}`}>
      <a className="skip" href="#main-content" onClick={(e) => { e.preventDefault(); document.getElementById('main-content')?.focus(); }}>Skip to content</a>
      <Sidebar current={current} sub={sub} />
      {mobileNav && <div className="scrim only-mobile" style={{ zIndex: 45 }} onClick={() => setMobileNav(false)} />}
      <main className="main">
        <Topbar current={current} />
        {!allowed && (
          <div className="callout err" style={{ margin: '12px 20px 0' }} role="alert">
            {user.role === 'customer' ? 'Customers do not see the internal Command Center. ' : ''}{ROLES[user.role].label} cannot open {requested.id} {requested.title}. Showing {current.title} instead.
          </div>
        )}
        {current.id === 'M01' && !technician && sub !== 'demo-settings' && sub !== 'operations-activity' && <FilterBar />}
        <div id="main-content" tabIndex={-1}>{page()}</div>
      </main>
      <DrawerHost />
      <ActionPreview />
      <SearchPalette />
      <Toasts />
      <GuidedDemoHost />
    </div>
  );
}

/** Demo sign-in gate: no valid session (none, or expired after 8 h) shows the sign-in screen. */
function Root() {
  const [s, setS] = useState(readSession);
  useEffect(() => {
    const f = () => setS(readSession());
    window.addEventListener('tct-session', f); window.addEventListener('storage', f);
    const t = setInterval(f, 60_000);
    return () => { window.removeEventListener('tct-session', f); window.removeEventListener('storage', f); clearInterval(t); };
  }, []);
  return s.state === 'valid' ? <App /> : <LoginPage expired={s.state === 'expired'} />;
}

installAutomation(); // M16: the automation engine drains its event queue after each commit

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <AppProvider>
      <Root />
    </AppProvider>
  </StrictMode>,
);
