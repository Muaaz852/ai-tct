import { useApp } from '../../app-state';
import { NoAccess } from './common';
import { RpAsk, RpHistory, RpLibrary, RpMetrics, RpOverview, RpSchedules } from './Pages';
import { RpRun } from './Run';

/** M13 router. Customers never reach internal reporting; approved reports appear in their portal. */
export function ReportsPage({ sub }: { sub: string }) {
  const { user } = useApp();
  const [, a = '', b = ''] = sub.split('?')[0].split('/');
  if (user.role === 'customer') return <NoAccess />;
  if (a === 'library') return <RpLibrary />;
  if (a === 'ask') return <RpAsk />;
  if (a === 'history') return <RpHistory />;
  if (a === 'schedules') return <RpSchedules />;
  if (a === 'metrics') return <RpMetrics />;
  if (a === 'run' && b) return <RpRun key={b} id={decodeURIComponent(b).toUpperCase()} />;
  return <RpOverview />;
}
