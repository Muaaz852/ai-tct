import { useApp } from '../../app-state';
import { CpActivity, CpHealth, CpLibrary, CpSource, CpUpload } from './Knowledge';
import { CpWorkspace } from './Workspace';

/** M14 router. Customers use the portal assistant (M11) instead. */
export function CopilotHome({ sub }: { sub: string }) {
  const { user } = useApp();
  const [path, qs = ''] = sub.split('?');
  const [, a = '', b = ''] = path.split('/');
  if (user.role === 'customer') return <div className="page eq bd"><div className="callout warn">The customer assistant is in the Customer Portal.</div></div>;
  if (a === 'library') return <CpLibrary />;
  if (a === 'upload') return <CpUpload />;
  if (a === 'activity') return <CpActivity />;
  if (a === 'health') return <CpHealth />;
  if (a === 'source' && b) { const key = decodeURIComponent(b); const q = new URLSearchParams(qs); return <CpSource key={key} k={key} chunk={q.get('c') ?? undefined} />; }
  return <CpWorkspace query={new URLSearchParams(qs)} />;
}
