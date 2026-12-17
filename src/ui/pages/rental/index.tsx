import { useApp } from '../../app-state';
import { RnDemand, RnDemands, RnNewDemand } from './Demand';
import { RnAvailability, RnOverview } from './Fleet';
import { RnAnalytics, RnAssistant } from './Insight';
import { RnRental, RnRentals } from './Rentals';
import { NoAccess } from './common';

/** M12 router. Customers never reach the fleet screens; they see their rentals in the portal. */
export function RentalPage({ sub }: { sub: string }) {
  const { user } = useApp();
  const [path, query] = sub.split('?');
  const [, a = '', b = ''] = path.split('/');
  const f = new URLSearchParams(query ?? '').get('f') ?? undefined;
  const id = decodeURIComponent(b).toUpperCase();
  if (user.role === 'customer') return <NoAccess />;
  if (a === 'availability') return <RnAvailability />;
  if (a === 'demand' && b === 'new') return <RnNewDemand />;
  if (a === 'demand' && id) return <RnDemand id={id} />;
  if (a === 'demand') return <RnDemands filter={f} />;
  if (a === 'rental' && id) return <RnRental id={id} />;
  if (a === 'rentals') return <RnRentals filter={f} />;
  if (a === 'analytics') return <RnAnalytics />;
  if (a === 'assistant') return <RnAssistant />;
  return <RnOverview />;
}
