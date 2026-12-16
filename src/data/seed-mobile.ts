/**
 * M07 fixtures: only notifications for the demo technician (T-03, Site A) that point
 * at existing shared jobs. No new jobs, assets or tasks are created, so the M01–M06
 * baseline (25 open / 32 work orders, 12 technicians) is unchanged.
 */
import { MIN } from '../domain/clock';
import type { DB } from '../domain/types';

export function extendWithM07(db: DB) {
  if (db.notifications.some((n) => n.dedupeKey.startsWith('m07:'))) return;
  const at = (m: number) => new Date(db.clockMs - m * MIN).toISOString();
  const push = (key: string, minsAgo: number, title: string, body: string, woId: string, severity: 'info' | 'warning' = 'info') => {
    db.counters.N = (db.counters.N ?? 0) + 1; // not nextId: store.ts imports this module during init
    db.notifications.push({ id: `N-${String(db.counters.N).padStart(3, '0')}`, at: at(minsAgo), toRole: 'technician', toSiteId: 'S-A', title, body, severity, link: { kind: 'workOrder', id: woId }, read: false, dedupeKey: `m07:${key}:T-03` });
  };
  push('wo011-slot', 95, 'Schedule published: WO-011', 'Your PM job on BTT-106 has a confirmed slot today. Please acknowledge it in My shift.', 'WO-011');
  push('wo016-parts', 40, 'Parts note: WO-016', 'Stores has not confirmed the belt roller yet. Stock is unknown until M09 confirms it.', 'WO-016', 'warning');
  push('wo024-review', 20, 'Submitted: WO-024 awaiting review', 'Your submission is in the quality review queue. Inspection and release are done in M08, not here.', 'WO-024');
}
