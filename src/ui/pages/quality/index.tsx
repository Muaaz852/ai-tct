import { QAdmin, QHistory, QReleaseGate, QReleaseList } from './Release';
import { QReview } from './Review';
import { QInspections, QQueue, QWorkspace } from './Workspace';

/** M08 router: quality/<section>/<id>?v=<version> */
export function QualityPage({ sub }: { sub: string }) {
  const [path, query] = sub.split('?');
  const [, a = '', b = ''] = path.split('/');
  const v = Number(new URLSearchParams(query ?? '').get('v')) || undefined;
  if (a === 'queue') return <QQueue />;
  if (a === 'inspections') return <QInspections />;
  if (a === 'review' && b) return <QReview woId={b.toUpperCase()} version={v} />;
  if (a === 'release' && b) return <QReleaseGate assetId={b.toUpperCase()} />;
  if (a === 'release') return <QReleaseList />;
  if (a === 'history') return <QHistory />;
  if (a === 'admin') return <QAdmin />;
  return <QWorkspace />;
}
