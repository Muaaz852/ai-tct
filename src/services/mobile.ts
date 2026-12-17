/**
 * M07 offline draft queue and sync (prototype simulation, labeled in the UI).
 * The queue is local to one demo user: it is never read by another role and is
 * cleared on sign-out. Each operation carries an operation ID (idempotency key),
 * the observed time, and the job state it was captured against. On sync every
 * operation is revalidated against the current shared record and applied once
 * through the same M02/M05/M06 services the desktop uses. No last-writer-wins.
 */
import { nowISO } from '../domain/clock';
import type { ID, InspectionResult, User, WOEvidence } from '../domain/types';
import { store } from '../data/store';
import { submitMeterObservation, type MeterInput } from './equipment';
import { ActionError } from './errors';
import { recordInspectionResult } from './quality';
import { commitPreview, createPreview } from './operations';
import { completeTask, logLabor, recordEvidence, type WOLaborCategory } from './workorders';

export type OpKind = 'note' | 'evidence' | 'task' | 'inspect' | 'labor' | 'meter' | 'ack' | 'submit';
export type OpStatus = 'Queued' | 'Syncing' | 'Confirmed' | 'Conflict' | 'Rejected' | 'Upload failed' | 'Discarded';
export interface PendingOp {
  opId: string; userId: ID; kind: OpKind; jobId?: ID; label: string; payload: Record<string, unknown>;
  observedAt: string; queuedAtReal: number;
  expected?: { assignee?: ID; status: string; templateId?: ID; version: number };
  status: OpStatus; attempts: number; receipt?: string; reason?: string; syncedAt?: string;
}
interface Local { offline: boolean; ops: PendingOp[]; lastSync?: string }

const KEY = (userId: ID) => `tct-gse-demo:mobile:v1:${userId}`;
const mem = new Map<string, string>();
const ls = {
  get: (k: string) => { try { return typeof localStorage !== 'undefined' ? localStorage.getItem(k) : mem.get(k) ?? null; } catch { return mem.get(k) ?? null; } },
  set: (k: string, v: string) => { try { if (typeof localStorage !== 'undefined') localStorage.setItem(k, v); else mem.set(k, v); } catch { mem.set(k, v); } },
  del: (k: string) => { try { if (typeof localStorage !== 'undefined') localStorage.removeItem(k); } catch { /* ignore */ } mem.delete(k); },
};
const listeners = new Set<() => void>();
export const onLocalChange = (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; };
export function local(userId: ID): Local { try { return { offline: false, ops: [], ...JSON.parse(ls.get(KEY(userId)) ?? '{}') }; } catch { return { offline: false, ops: [] }; } }
function save(userId: ID, l: Local) { ls.set(KEY(userId), JSON.stringify(l)); listeners.forEach((f) => f()); }

export const setOffline = (user: User, offline: boolean) => save(user.id, { ...local(user.id), offline });
/** Sign-out / role switch: this user's drafts and cached state are removed from the device. */
export const signOutClear = (userId: ID) => { ls.del(KEY(userId)); listeners.forEach((f) => f()); };
let seq = 0;
const newOpId = (user: User) => `OP-${user.id}-${Date.now().toString(36)}-${(++seq).toString(36)}`;

function expectedFor(jobId?: ID) {
  const w = jobId ? store.get().workOrders.find((x) => x.id === jobId) : undefined;
  return w ? { assignee: w.assignedTechnicianId, status: w.status, templateId: w.templateId, version: w.version } : undefined;
}

/** Capture an operation. Online: applied now and confirmed. Offline: kept as a local queued draft (not an official record). */
export function capture(user: User, kind: OpKind, jobId: ID | undefined, label: string, payload: Record<string, unknown>): PendingOp {
  const l = local(user.id);
  const op: PendingOp = { opId: newOpId(user), userId: user.id, kind, jobId, label, payload, observedAt: String(payload.observedAt ?? nowISO()), queuedAtReal: Date.now(), expected: expectedFor(jobId), status: 'Queued', attempts: 0 };
  if (l.offline) { save(user.id, { ...l, ops: [...l.ops, op] }); return op; }
  const done = apply(user, op);
  save(user.id, { ...local(user.id), ops: [...local(user.id).ops, done], lastSync: nowISO() });
  if (done.status !== 'Confirmed' && done.status !== 'Upload failed') throw new ActionError(done.status === 'Conflict' ? 'conflict' : 'validation', done.reason ?? 'Rejected');
  return done;
}

/** Revalidate and apply one operation exactly once. `trusted` is the job version after this user's own earlier ops in the same sync. */
export function apply(user: User, op: PendingOp, trusted?: number): PendingOp {
  const db = store.get();
  const key = `op:${op.opId}`;
  const prior = db.idempotency[key];
  if (prior) return { ...op, status: 'Confirmed', receipt: prior.resultRef, reason: 'Already applied; no duplicate created.', syncedAt: nowISO() };
  const w = op.jobId ? db.workOrders.find((x) => x.id === op.jobId) : undefined;
  const x = { ...op, attempts: op.attempts + 1, syncedAt: nowISO() };
  if (op.jobId) {
    if (!w) return { ...x, status: 'Rejected', reason: `${op.jobId} no longer exists.` };
    if (user.role === 'technician' && w.assignedTechnicianId !== user.technicianId) return { ...x, status: 'Conflict', reason: `${w.id} was reassigned while you were offline. Your draft is kept; ask your supervisor before continuing.` };
    if (op.expected?.templateId && w.templateId !== op.expected.templateId) return { ...x, status: 'Conflict', reason: `The job template changed (${op.expected.templateId} → ${w.templateId}). Review the new requirements before re-entering.` };
    if (op.expected && w.version !== (trusted ?? op.expected.version)) return { ...x, status: 'Conflict', reason: `${w.id} changed on the server (version ${trusted ?? op.expected.version} → ${w.version}, now ${w.status}). Nothing was overwritten; review and re-apply or discard.` };
  }
  if (op.kind === 'evidence' && op.payload.simulateUploadFailure) return { ...x, status: 'Upload failed', reason: 'Attachment upload failed (demo control). It is not uploaded and does not satisfy required evidence. Retry when ready.' };
  try {
    const p = op.payload;
    let ref = '';
    switch (op.kind) {
      case 'note': ref = recordEvidence(user, op.jobId!, { kind: p.voice ? 'Voice note (manual transcript)' : 'Note', label: String(p.label ?? 'Field note'), text: String(p.text ?? ''), taskId: p.taskId as ID | undefined }); break;
      case 'evidence': ref = recordEvidence(user, op.jobId!, { kind: (p.kind as WOEvidence['kind']) ?? 'Photo (synthetic demo)', label: String(p.label ?? ''), text: p.text as string | undefined, taskId: p.taskId as ID | undefined }); break;
      case 'task': ref = completeTask(user, op.jobId!, String(p.taskId), p.outcome as 'Done' | 'Not applicable', p.note as string | undefined); break;
      case 'inspect': { // evidenceForTask lets an offline inspection link evidence captured (and synced) earlier in the same queue
        const evId = p.evidenceId ? String(p.evidenceId) : p.evidenceForTask ? [...store.get().woEvidence].reverse().find((e) => e.workOrderId === op.jobId && e.taskId === p.evidenceForTask)?.id : undefined; recordInspectionResult(user, op.jobId!, String(p.itemId), p.outcome as InspectionResult['outcome'], String(p.note ?? ''), evId); ref = `${p.itemId} recorded`; break; }
      case 'labor': ref = logLabor(user, op.jobId!, { start: String(p.start), end: String(p.end), category: p.category as WOLaborCategory, note: p.note as string | undefined }); break;
      case 'meter': { const r = submitMeterObservation(user, p as unknown as MeterInput); if (r.outcome === 'Rejected') return { ...x, status: 'Rejected', reason: r.reasons.join(' ') }; ref = `${r.id} (${r.outcome})`; break; }
      case 'ack': case 'submit': {
        const pv = op.kind === 'ack'
          ? createPreview(user, { actionType: 'schedule_ack', target: { kind: 'planSlot', id: String(p.slotId) }, params: { kind: p.kind ?? 'Acknowledged', note: p.note } })
          : createPreview(user, { actionType: 'wo_submit', target: { kind: 'workOrder', id: op.jobId! }, params: {} });
        ref = commitPreview(user, pv.id).resultRef; break;
      }
    }
    store.meta(user, 'UI', (d) => { d.idempotency[key] = { at: nowISO(), resultRef: ref }; });
    return { ...x, status: 'Confirmed', receipt: ref, reason: undefined };
  } catch (e) {
    const err = e as ActionError;
    return { ...x, status: err.code === 'stale_snapshot' || err.code === 'conflict' ? 'Conflict' : 'Rejected', reason: err.message };
  }
}

/** Reconnect: apply queued operations in capture order. A failed op blocks later dependent ops on the same job (e.g. submit). */
export function syncAll(user: User) {
  const l = local(user.id);
  if (l.offline) throw new ActionError('connector_unavailable', 'You are offline (simulation). Go online to sync.');
  const trusted = new Map<ID, number>();
  const blocked = new Set<ID>();
  const ops = l.ops.map((op) => {
    if (op.status !== 'Queued') return op;
    if (op.jobId && blocked.has(op.jobId)) return { ...op, status: 'Rejected' as const, reason: 'Not sent: an earlier queued change for this job did not sync. Resolve it first.' };
    const r = apply(user, op, op.jobId ? trusted.get(op.jobId) : undefined);
    const w = op.jobId ? store.get().workOrders.find((x) => x.id === op.jobId) : undefined;
    if (r.status === 'Confirmed' && w) trusted.set(w.id, w.version);
    else if (op.jobId) blocked.add(op.jobId);
    return r;
  });
  save(user.id, { ...l, ops, lastSync: nowISO() });
  return ops;
}

/** Retry one failed operation against the current version (after the user reviewed the conflict). */
export function retryOp(user: User, opId: string) {
  const l = local(user.id);
  const op = l.ops.find((o) => o.opId === opId);
  if (!op) throw new ActionError('not_found', 'Operation not found.');
  const fresh = { ...op, status: 'Queued' as const, expected: expectedFor(op.jobId), payload: { ...op.payload, simulateUploadFailure: false } };
  const r = l.offline ? fresh : apply(user, fresh);
  save(user.id, { ...l, ops: l.ops.map((o) => (o.opId === opId ? r : o)) });
  return r;
}
export function discardOp(user: User, opId: string, reason: string) {
  if (reason.trim().length < 3) throw new ActionError('validation', 'Give a reason for discarding (3+ characters).');
  const l = local(user.id);
  save(user.id, { ...l, ops: l.ops.map((o) => (o.opId === opId ? { ...o, status: 'Discarded' as const, reason: `Discarded: ${reason}` } : o)) });
}
export const markRead = (user: User, ids: ID[]) => store.meta(user, 'UI', (d) => { for (const n of d.notifications) if (ids.includes(n.id)) n.read = true; });
