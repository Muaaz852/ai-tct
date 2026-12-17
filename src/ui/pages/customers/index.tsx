import { CmCustomer, CmCustomers, CmOverview, CmSites } from './Accounts';
import { CmAgreements, CmCommitment, CmCommitments, CmReports, CmUpdates } from './Commitments';

/** M10 router: customers/<section>/<id>?f=&c= (also accepts ?id= links from record drawers). */
export function CustomersPage({ sub }: { sub: string }) {
  const [path, query] = sub.split('?');
  const [, a = '', b = ''] = path.split('/');
  const qs = new URLSearchParams(query ?? '');
  const id = (b || qs.get('id') || '').toUpperCase();
  if (a === 'accounts') return <CmCustomers />;
  if (a === 'customer' && id) return <CmCustomer id={id} />;
  if (a === 'sites') return <CmSites />;
  if (a === 'agreements') return <CmAgreements />;
  if (a === 'commitments') return <CmCommitments filter={qs.get('f') ?? undefined} customer={qs.get('c')?.toUpperCase() || undefined} />;
  if (a === 'commitment' && id) return <CmCommitment id={id} />;
  if (a === 'updates') return <CmUpdates />;
  if (a === 'reports') return <CmReports />;
  return <CmOverview />;
}
