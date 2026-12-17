/**
 * M07 mobile read models (pure). Everything is derived from the shared M02–M06
 * records: no mobile copy of jobs, tasks or schedules exists. Technicians see only
 * their own work; customers only their own equipment and redacted request status.
 */
import { DAY, ms, nowMs, riyadhDayStart } from './clock';
import { incidentState } from './incidents';
import { liveSlots } from './planning';
import { siteScope } from './rbac';
import type { Asset, DB, ID, Notification, User, WorkOrder } from './types';
import { submissionGaps } from './workorders';

const OPEN: WorkOrder['status'][] = ['Assigned', 'In Progress', 'On Hold', 'Correction Required', 'Awaiting Review'];

export type JobFilter = 'today' | 'upcoming' | 'active' | 'on_hold' | 'review' | 'closed' | 'all';
/** Technician's own jobs (or a supervisor's site jobs) with their published slot. */
export function myJobs(db: DB, user: User, f: JobFilter = 'all', q = '') {
  const sites = siteScope(user, db);
  const slots = liveSlots(db);
  const d0 = riyadhDayStart(nowMs()), d1 = d0 + DAY;
  return db.workOrders
    .filter((w) => user.role !== 'customer' && (user.role === 'technician' ? w.assignedTechnicianId === user.technicianId : sites.includes(w.siteId)))
    .map((w) => ({ w, slot: slots.find((s) => s.workOrderId === w.id) }))
    .filter(({ w, slot }) => {
      if (q && !`${w.id} ${w.assetId} ${w.title}`.toLowerCase().includes(q.toLowerCase())) return false;
      switch (f) {
        case 'today': return OPEN.includes(w.status) && (!slot || ms(slot.start) < d1);
        case 'upcoming': return !!slot && ms(slot.start) >= d1;
        case 'active': return w.status === 'In Progress' || w.status === 'Correction Required';
        case 'on_hold': return w.status === 'On Hold';
        case 'review': return w.status === 'Awaiting Review';
        case 'closed': return w.status === 'Closed' || w.status === 'Cancelled';
        default: return user.role === 'technician' || OPEN.includes(w.status) || w.status === 'Triaged';
      }
    })
    .sort((a, b) => (a.slot ? ms(a.slot.start) : Infinity) - (b.slot ? ms(b.slot.start) : Infinity) || a.w.priority.localeCompare(b.w.priority) || a.w.id.localeCompare(b.w.id));
}

/** Notifications for this user. Technicians get only those linked to their own jobs or slots (role broadcasts are not private enough). */
export function inboxFor(db: DB, user: User): Notification[] {
  const sites = siteScope(user, db);
  return db.notifications.filter((n) => {
    if (n.toRole !== user.role) return false;
    if (n.toSiteId && !sites.includes(n.toSiteId)) return false;
    if (user.role === 'technician') {
      const woId = n.link?.kind === 'workOrder' ? n.link.id : n.link?.kind === 'planSlot' ? db.planSlots.find((s) => s.id === n.link!.id)?.workOrderId : undefined;
      return n.dedupeKey.endsWith(`:${user.technicianId}`) || (!!woId && db.workOrders.find((w) => w.id === woId)?.assignedTechnicianId === user.technicianId);
    }
    return true;
  }).sort((a, b) => b.at.localeCompare(a.at));
}

/** S01 Today: own shift, next slot and action cards. Planned time stays separate from actual labor. */
export function todayView(db: DB, user: User) {
  const t = db.technicians.find((x) => x.id === user.technicianId);
  const now = nowMs();
  const shifts = t ? db.rosters.filter((r) => r.technicianId === t.id && ms(r.end) > now - 12 * 3600_000).slice(0, 2) : [];
  const jobs = myJobs(db, user, 'all').filter(({ w }) => OPEN.includes(w.status));
  const next = jobs.filter(({ slot, w }) => slot && ms(slot.end) > now && w.status === 'Assigned').sort((a, b) => ms(a.slot!.start) - ms(b.slot!.start))[0];
  const acked = (slotId: string) => db.scheduleAcks.some((a) => a.slotId === slotId && a.technicianId === user.technicianId && a.kind === 'Acknowledged');
  return {
    tech: t, shifts, jobs, next,
    corrections: jobs.filter(({ w }) => w.status === 'Correction Required'),
    blocked: jobs.filter(({ w }) => w.status === 'On Hold'),
    readyToSubmit: jobs.filter(({ w }) => w.status === 'In Progress' && submissionGaps(db, w).length === 0),
    inProgress: jobs.filter(({ w }) => w.status === 'In Progress'),
    unacked: jobs.filter(({ slot }) => slot && !acked(slot.id)),
    unread: inboxFor(db, user).filter((n) => !n.read).length,
  };
}

/** S03: does a scanned asset match the job being worked on? Never remap silently. */
export function assetMatch(w: WorkOrder | undefined, a: Asset | undefined): { ok: boolean; reason?: string } {
  if (!w || !a) return { ok: true };
  return a.id === w.assetId ? { ok: true } : { ok: false, reason: `Scanned ${a.id}, but ${w.id} is for ${w.assetId}. Nothing will be recorded against ${a.id} from this job.` };
}

// ---------- S06 voice / text structuring (deterministic demo adapter) ----------
export interface DraftField { value: string | null; source?: string; status: 'Stated' | 'Needs confirmation' | 'Not stated' }
export interface VoiceDraft { mode: 'Deterministic demo structuring (no model)'; fields: Record<'symptom' | 'finding' | 'workPerformed' | 'partsRequest' | 'blocker' | 'labor' | 'followUp' | 'customerSummary', DraftField>; uncertainties: string[]; partIds: string[] }
export const SAMPLE_TRANSCRIPTS = [
  { id: 'TR-DEMO-1', label: 'Sample A: alert, no repair yet', language: 'en', text: 'Unit unavailable. I observed a repeated alert on the display and need supervisor review. No repair performed yet.' },
  { id: 'TR-DEMO-2', label: 'Sample B: parts needed', language: 'en', text: 'Checked the belt tracking. Found the roller worn on the left side. Need part P-104 times one before I can continue. Worked about 40 minutes so far.' },
];
const NONE: DraftField = { value: null, status: 'Not stated' };
export function structureNote(text: string): VoiceDraft {
  const sents = text.split(/(?<=[.!?])\s+/).map((s) => s.trim()).filter(Boolean);
  const pick = (re: RegExp, exclude?: RegExp) => sents.find((s) => re.test(s) && !(exclude && exclude.test(s)));
  const field = (s: string | undefined, status: DraftField['status'] = 'Stated'): DraftField => (s ? { value: s, source: s, status } : NONE);
  const negWork = pick(/\b(no (repair|work)|not (yet )?(repaired|fixed)|haven'?t|didn'?t)\b/i);
  const work = pick(/\b(replaced|adjusted|tightened|cleaned|repaired|fitted|refitted|reset)\b/i, /\b(no|not|need|will)\b/i);
  const parts = pick(/\b(need|require|order)\b.*\b(part|P-\d{3}|kit|pin|bearing|roller)\b|\bP-\d{3}\b/i);
  const labor = pick(/\b\d+(\.\d+)?\s*(min|mins|minutes|hours?|h)\b/i);
  const symptom = pick(/\b(alert|alarm|noise|leak|fault|warning|inoperative|not working|unavailable|stopped|overheat)/i);
  const finding = pick(/\b(observed|found|noticed|checked|measured)\b/i);
  const blocker = pick(/\b(supervisor review|waiting|on hold|no access|access|before I can|cannot continue)\b/i);
  const uncertainties: string[] = [];
  for (const m of text.matchAll(/\b(\d+(\.\d+)?)\s*(min|mins|minutes|hours?|h|times|x|pcs|units?)\b/gi)) uncertainties.push(`Quantity "${m[0]}" must be confirmed by the technician; it is not recorded automatically.`);
  if (work && negWork) uncertainties.push('The note both mentions work and says no repair was done. Confirm which is true.');
  return {
    mode: 'Deterministic demo structuring (no model)',
    fields: {
      symptom: field(symptom), finding: field(finding), workPerformed: negWork ? { value: 'No work performed (as stated)', source: negWork, status: 'Stated' } : field(work),
      partsRequest: field(parts, 'Needs confirmation'), blocker: field(blocker), labor: field(labor, 'Needs confirmation'), followUp: field(pick(/\b(follow.?up|recheck|monitor)\b/i)),
      customerSummary: symptom ? { value: `Technician reported: ${symptom.replace(/\bI\b/g, 'the technician')}${blocker ? ' Further review is pending.' : ''}`, status: 'Needs confirmation' } : NONE,
    },
    uncertainties, partIds: [...new Set(text.match(/\bP-\d{3}\b/g) ?? [])],
  };
}

// ---------- S14 customer shell ----------
const CUSTOMER_LABEL: Record<string, string> = {
  Reported: 'Received', 'Awaiting Information': 'More information needed', Triaged: 'Being assessed', 'Awaiting Job / Planning': 'Scheduled for maintenance',
  'Work In Progress': 'Maintenance in progress', Blocked: 'Waiting on parts or access', 'Awaiting Verification': 'Quality check pending', Resolved: 'Resolved', 'Cancelled / Duplicate': 'Closed (no action needed)',
};
/** Own equipment and redacted request status only: no technician names, labor, stock or internal notes. */
export function customerView(db: DB, user: User) {
  const cid = user.customerScope;
  const assets = db.assets.filter((a) => cid && a.customerId === cid && a.lifecycle !== 'Retired');
  const requests = db.faults.filter((f) => cid && f.customerId === cid).sort((a, b) => b.reportedAt.localeCompare(a.reportedAt))
    .map((f) => ({ id: f.id, assetId: f.assetId, reportedAt: f.reportedAt, summary: f.symptom, status: CUSTOMER_LABEL[incidentState(db, f)] ?? 'Received' }));
  return { assets, requests };
}
export const customerOwns = (db: DB, user: User, assetId: ID) => !!user.customerScope && db.assets.find((a) => a.id === assetId)?.customerId === user.customerScope;

// ---------- S06 translation draft (demo glossary, not an approved technical translation) ----------
const AR: [RegExp, string][] = [
  [/\bunit unavailable\b/gi, 'الوحدة غير متاحة'], [/\brepeated alert\b/gi, 'تنبيه متكرر'], [/\bsupervisor review\b/gi, 'مراجعة المشرف'], [/\bno repair performed yet\b/gi, 'لم يتم إجراء أي إصلاح بعد'],
  [/\bfurther review is pending\b/gi, 'المراجعة الإضافية قيد الانتظار'], [/\btechnician reported\b/gi, 'أفاد الفني'], [/\bpart\b/gi, 'قطعة'], [/\broller\b/gi, 'بكرة'], [/\bbelt\b/gi, 'حزام'],
];
export function translateDraft(text: string) {
  let target = text; let hits = 0;
  for (const [re, ar] of AR) target = target.replace(re, () => { hits++; return ar; });
  const flagged = [...text.matchAll(/\b\d+(\.\d+)?\s*[a-z%]*\b|\bP-\d{3}\b/gi)].map((m) => `"${m[0].trim()}" kept as written: confirm quantities, units and part numbers in both languages.`);
  return { source: text, target, mode: 'Demo glossary (not an approved technical translation)', coverage: hits ? 'Partial' : 'None', flagged };
}
