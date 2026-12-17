import { can } from '../../../domain/rbac';
import { useApp } from '../../app-state';
import { PtAsset, PtAssistant, PtEquipment, PtHome, PtNew, PtReports, PtRequest, PtRequests, PtUpdates } from './Customer';
import { PtCases, PtPublications } from './Staff';

/** M11 router. Customers get the portal; internal roles get the coordinator view of the same records. */
export function PortalPage({ sub }: { sub: string }) {
  const { user } = useApp();
  const [path, query] = sub.split('?');
  const [, a = '', b = ''] = path.split('/');
  const qs = new URLSearchParams(query ?? '');
  const id = decodeURIComponent(b).toUpperCase();
  if (user.role !== 'customer') {
    // Roles without customer-view (e.g. quality) only get report publications, never the case list or threads.
    if (a === 'publications' || !can(user.role, 'cust.view')) return <PtPublications />;
    return <PtCases focus={a === 'case' ? id : undefined} />;
  }
  if (a === 'requests') return <PtRequests status={qs.get('s') ?? undefined} />;
  if (a === 'request' && id) return <PtRequest id={id} />;
  if (a === 'new') return <PtNew text={qs.get('text') ?? undefined} />;
  if (a === 'equipment' && id) return <PtAsset id={id} />;
  if (a === 'equipment') return <PtEquipment />;
  if (a === 'reports') return <PtReports />;
  if (a === 'updates') return <PtUpdates />;
  if (a === 'help') return <PtAssistant />;
  return <PtHome />;
}
