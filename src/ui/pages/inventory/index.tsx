import { InvCounts, InvTransfers } from './Flow';
import { InvRequests } from './Requests';
import { InvScan, InvShortages } from './Shortages';
import { InvCatalog, InvOverview, InvPart } from './Stock';

/** M09 router: inventory/<section>/<id>?job=&f= */
export function InventoryPage({ sub }: { sub: string }) {
  const [path, query] = sub.split('?');
  const [, a = '', b = ''] = path.split('/');
  const qs = new URLSearchParams(query ?? '');
  if (a === 'catalog') return <InvCatalog filter={qs.get('f') ?? undefined} />;
  if (a === 'part' && b) return <InvPart id={b.toUpperCase()} />;
  if (a === 'requests') return <InvRequests job={qs.get('job')?.toUpperCase() || undefined} />;
  if (a === 'shortages') return <InvShortages />;
  if (a === 'transfers') return <InvTransfers />;
  if (a === 'counts') return <InvCounts />;
  if (a === 'scan') return <InvScan />;
  return <InvOverview />;
}
