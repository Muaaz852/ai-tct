import { useApp } from '../../app-state';
import { MobApprovals, MobAssistant, MobCustomer, MobMore, MobOps } from './Other';
import { AssetCard, MobJob, MobJobs, MobScan, MobToday } from './Tech';
import { MobileFrame } from './common';

/** #technicians[/section[/id[/sub]]][?job=WO-x]: one role-aware mobile app over the shared records. */
export function MobilePage({ sub }: { sub: string }) {
  const { user } = useApp();
  const [path, query = ''] = sub.split('?');
  const [, a = '', b, c] = path.split('/').map(decodeURIComponent);
  if (user.role === 'customer') {
    if (a === 'help') return <MobAssistant />;
    return <MobCustomer view={(['equipment', 'updates', 'new'].includes(a) ? a : '') as '' | 'equipment' | 'updates' | 'new'} />;
  }
  if (a === 'jobs' && b) return <MobJob id={b.toUpperCase()} section={c ?? ''} />;
  if (a === 'jobs') return <MobJobs />;
  if (a === 'scan') return <MobScan jobId={new URLSearchParams(query).get('job') ?? undefined} />;
  if (a === 'assets' && b) return <MobileFrame title={b} section="scan"><AssetCard id={b.toUpperCase()} /></MobileFrame>;
  if (a === 'assistant') return <MobAssistant />;
  if (a === 'more') return <MobMore />;
  if (a === 'approvals') return <MobApprovals />;
  return user.role === 'technician' ? <MobToday /> : <MobOps />;
}
