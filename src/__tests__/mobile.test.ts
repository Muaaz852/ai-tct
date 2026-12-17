/**
 * M07 acceptance tests at the domain, service, sync, MCP and agent layers.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { store } from '../data/store';
import { buildSeed } from '../data/seed';
import { extendWithM07 } from '../data/seed-mobile';
import { HOUR, MIN, nowMs, setClock } from '../domain/clock';
import { rosterCounts } from '../domain/metrics';
import { assetMatch, customerView, inboxFor, myJobs, structureNote, todayView, translateDraft } from '../domain/mobile';
import type { DB, User } from '../domain/types';
import { submissionGaps, tasksOf } from '../domain/workorders';
import { lookupAsset } from '../services/equipment';
import { capture, local, retryOp, setOffline, signOutClear, syncAll } from '../services/mobile';
import { commitPreview, createPreview } from '../services/operations';
import { invoke } from '../ai/mcp';
import { askCopilot } from '../ai/agents';

const u = (id: string) => store.get().users.find((x) => x.id === id)! as User;
const db = () => store.get();
const wo = (id: string) => db().workOrders.find((w) => w.id === id)!;
const iso = (t: number) => new Date(t).toISOString();
const edit = (fn: (d: DB) => void) => { const d = structuredClone(store.get()); fn(d); store._replace(d); setClock(d.clockMs); };
const pv = (userId: string, actionType: string, id: string, params: Record<string, unknown> = {}, kind = 'workOrder') =>
  createPreview(u(userId), { actionType: actionType as never, target: { kind: kind as never, id }, params });
const tec = () => u('U-TEC');
const ALL = { siteIds: ['S-A', 'S-B', 'S-C'], period: 'today' as const };

beforeEach(() => { const d = buildSeed(Date.now()); store._replace(d); setClock(d.clockMs); signOutClear('U-TEC'); signOutClear('U-SUP-A'); signOutClear('U-CUS'); });

/** Records everything WO-016 (T-03, In Progress) needs to be submittable. */
function completeWo016() {
  const t = tec();
  for (const k of tasksOf(db(), 'WO-016')) {
    if (k.status === 'Done' || k.status === 'Not applicable') continue;
    if (k.evidenceRequired) capture(t, 'evidence', 'WO-016', `Photo for ${k.id}`, { label: `Photo for ${k.id}`, taskId: k.id });
    capture(t, 'task', 'WO-016', k.id, { taskId: k.id, outcome: 'Done', note: 'Recorded by technician' });
  }
  const evTask = tasksOf(db(), 'WO-016').find((k) => k.evidenceRequired)!.id;
  for (const id of ['Q-01', 'Q-02', 'Q-03', 'Q-04']) capture(t, 'inspect', 'WO-016', id, { itemId: id, outcome: 'Observed as required', evidenceForTask: ['Q-01', 'Q-03'].includes(id) ? evTask : undefined });
  if (!db().woLabor.some((l) => l.workOrderId === 'WO-016' && l.status === 'Valid')) capture(t, 'labor', 'WO-016', 'Labor', { start: iso(nowMs() - 50 * MIN), end: iso(nowMs() - 5 * MIN), category: 'Repair' });
}

describe('M07 baseline and technician views', () => {
  it('AC01/AC43: own jobs only, baseline unchanged, seed idempotent', () => {
    const d = db();
    expect(d.workOrders.length).toBe(32);
    expect(d.workOrders.filter((w) => !['Closed', 'Cancelled'].includes(w.status)).length).toBe(25);
    const r = rosterCounts(d, ALL); expect([r.total, r.occupied, r.available, r.offShift]).toEqual([12, 7, 3, 2]);
    const mine = myJobs(d, tec(), 'all').map((x) => x.w.id).sort();
    expect(mine).toEqual(['WO-011', 'WO-016', 'WO-024']);
    expect(myJobs(d, tec(), 'all').every((x) => x.w.assignedTechnicianId === 'T-03')).toBe(true);
    const n = d.notifications.length; extendWithM07(d); expect(d.notifications.length).toBe(n);
    const t = todayView(d, tec());
    expect(t.tech?.id).toBe('T-03'); expect(t.shifts.length).toBeGreaterThan(0); expect(t.next?.w.id).toBe('WO-011');
  });

  it('AC03: filters and search', () => {
    expect(myJobs(db(), tec(), 'review').map((x) => x.w.id)).toEqual(['WO-024']);
    expect(myJobs(db(), tec(), 'active').map((x) => x.w.id)).toEqual(['WO-016']);
    expect(myJobs(db(), tec(), 'all', 'btt-106').map((x) => x.w.id)).toEqual(['WO-011']);
    expect(myJobs(db(), u('U-SUP-A'), 'all').every((x) => x.w.siteId === 'S-A')).toBe(true);
  });

  it('AC38: technician inbox holds only notices for own jobs; reading does not change job status', () => {
    const t = inboxFor(db(), tec());
    expect(t.length).toBeGreaterThanOrEqual(3);
    expect(t.every((n) => n.link?.kind === 'workOrder' && wo(n.link.id).assignedTechnicianId === 'T-03')).toBe(true);
    edit((d) => d.notifications.push({ id: 'N-X', at: d.notifications[0].at, toRole: 'technician', toSiteId: 'S-A', title: 'Other tech', body: '', severity: 'info', link: { kind: 'workOrder', id: 'WO-013' }, read: false, dedupeKey: 'slot:x:T-01' }));
    expect(inboxFor(db(), tec()).some((n) => n.id === 'N-X')).toBe(false);
    const r = invoke(tec(), 'get_mobile_notifications', {});
    expect(r.ok && r.data.items.every((n: any) => n.id !== 'N-X')).toBe(true);
  });

  it('AC04: acknowledging a slot records an acknowledgment only', () => {
    const slot = db().planSlots.find((s) => s.workOrderId === 'WO-011' && s.status === 'Published')!;
    const before = wo('WO-011').status;
    commitPreview(tec(), pv('U-TEC', 'schedule_ack', slot.id, { kind: 'Acknowledged' }, 'planSlot').id);
    expect(wo('WO-011').status).toBe(before);
    expect(db().scheduleAcks.some((a) => a.slotId === slot.id && a.kind === 'Acknowledged')).toBe(true);
  });
});

describe('M07 equipment identification', () => {
  it('AC05/AC07/AC08: QR token resolves, wrong asset blocked, unknown and out-of-scope denied safely', () => {
    const a = db().assets.find((x) => x.id === 'BLT-201')!;
    const r = lookupAsset(tec(), a.qrToken);
    expect(r.ok && r.asset.id).toBe('BLT-201');
    expect(assetMatch(wo('WO-016'), a).ok).toBe(true);
    const other = db().assets.find((x) => x.id === 'GPU-024')!;
    const m = assetMatch(wo('WO-016'), other); expect(m.ok).toBe(false); expect(m.reason).toContain('BLT-201');
    const unk = lookupAsset(tec(), 'ZZ-UNKNOWN'); expect(unk.ok).toBe(false);
    const far = lookupAsset(tec(), 'PBT-402'); expect(far.ok).toBe(false);
    if (!far.ok) { expect(far.code).toBe('unauthorized'); expect(far.message).not.toContain('PBT-402'); }
    const t = invoke(tec(), 'resolve_asset_identifier', { code: a.qrToken });
    expect(t.ok && t.data.openJobs).toEqual(['WO-016']);
  });
});

describe('M07 job execution through shared M05 services', () => {
  it('AC09/AC10: valid start via preview; out-of-state and other-person actions rejected without change', () => {
    const p = pv('U-TEC', 'wo_start', 'WO-011');
    expect(p.checks.every((c) => c.ok)).toBe(true);
    commitPreview(tec(), p.id);
    expect(wo('WO-011').status).toBe('In Progress');
    expect(db().audit.some((a) => a.entityId === 'WO-011' && a.after === 'In Progress')).toBe(true);
    const bad = pv('U-TEC', 'wo_resume', 'WO-016', { resolution: 'x' });
    expect(bad.checks.some((c) => !c.ok)).toBe(true);
    expect(() => capture(tec(), 'task', 'WO-013', 'x', { taskId: 'T', outcome: 'Done' })).toThrow();
    expect(wo('WO-013').status).not.toBe('Closed');
  });

  it('AC11/AC12/AC13: template-bound tasks, explicit outcome, N/A needs a reason', () => {
    const r = invoke(tec(), 'get_my_job_tasks', { jobId: 'WO-016' });
    expect(r.ok && r.data.templateId).toBe(wo('WO-016').templateId);
    expect(r.ok && (r.data.tasks as any[]).every((t) => t.templateId === wo('WO-016').templateId)).toBe(true);
    const open = tasksOf(db(), 'WO-016').find((t) => t.status !== 'Done')!;
    expect(open.status).not.toBe('Done'); // nothing pre-filled
    const na = invoke(tec(), 'submit_task_record', { jobId: 'WO-016', taskId: open.id, outcome: 'Not applicable' });
    expect(na.ok).toBe(false);
  });

  it('AC14/AC16/AC17: voice structuring keeps unstated facts blank; translation keeps the original and flags quantities', () => {
    const d = structureNote('Unit unavailable. I observed a repeated alert on the display and need supervisor review. No repair performed yet.');
    expect(d.fields.workPerformed.value).toBe('No work performed (as stated)');
    expect(d.fields.labor.value).toBeNull();
    expect(d.fields.partsRequest.value).toBeNull();
    expect(d.fields.blocker.status).toBe('Stated');
    const b = structureNote('Found the roller worn. Need part P-104 times one. Worked about 40 minutes so far.');
    expect(b.fields.labor.status).toBe('Needs confirmation');
    expect(b.partIds).toEqual(['P-104']);
    expect(b.uncertainties.length).toBeGreaterThan(0);
    const t = translateDraft('Unit unavailable, need 2 x P-104');
    expect(t.source).toContain('Unit unavailable'); expect(t.target).toContain('الوحدة'); expect(t.flagged.length).toBeGreaterThan(0);
    expect(t.mode).toContain('not an approved');
  });

  it('AC18/AC19: RAG returns approved citations for the job; restricted or obsolete docs excluded; out-of-scope job denied', () => {
    const r = invoke(tec(), 'get_applicable_job_knowledge', { jobId: 'WO-016', query: 'evidence submission review' });
    expect(r.ok).toBe(true);
    if (r.ok) for (const h of r.data.hits as any[]) expect(db().knowledge.find((k) => k.id === h.doc && k.revision === h.revision)?.status).toMatch(/^Approved/);
    expect(invoke(tec(), 'get_applicable_job_knowledge', { jobId: 'WO-021', query: 'x' }).ok).toBe(false);
  });

  it('AC20/AC21: preview does not execute; confirmed observation persists with a receipt and audit', () => {
    const before = db().woEvidence.length;
    const p = invoke(tec(), 'preview_job_action', { actionType: 'wo_hold', jobId: 'WO-016', params: { reason: 'Parts Unavailable', note: 'Waiting for roller' } });
    expect(p.ok).toBe(true); expect(wo('WO-016').status).toBe('In Progress');
    expect(invoke(tec(), 'preview_job_action', { actionType: 'wo_review_fixture', jobId: 'WO-016' }).ok).toBe(false);
    const o = invoke(tec(), 'submit_observation', { jobId: 'WO-016', text: 'Observed worn roller, no repair yet' });
    expect(o.ok && o.data.status).toBe('Confirmed');
    expect(db().woEvidence.length).toBe(before + 1);
  });

  it('AC22/AC23: evidence type/size checked; failed upload is not counted', () => {
    expect(invoke(tec(), 'upload_evidence', { jobId: 'WO-016', label: 'Bad file', type: 'application/x-msdownload', sizeKb: 10 }).ok).toBe(false);
    expect(invoke(tec(), 'upload_evidence', { jobId: 'WO-016', label: 'Huge', type: 'image/jpeg', sizeKb: 20_000 }).ok).toBe(false);
    const before = db().woEvidence.length;
    const op = capture(tec(), 'evidence', 'WO-016', 'Photo', { label: 'Photo of roller', simulateUploadFailure: true });
    expect(op.status).toBe('Upload failed');
    expect(db().woEvidence.length).toBe(before);
    const r = retryOp(tec(), op.opId);
    expect(r.status).toBe('Confirmed'); expect(db().woEvidence.length).toBe(before + 1);
  });

  it('AC24/AC25: valid labor recorded; future, negative and overlapping rejected', () => {
    const busy = db().woLabor.filter((l) => l.technicianId === 'T-03' && l.status === 'Valid').map((l) => [Date.parse(l.start), Date.parse(l.end)]);
    let s0 = nowMs() - 20 * MIN; while (busy.some(([a, b]) => s0 < b && s0 + 15 * MIN > a)) s0 -= 5 * MIN;
    const ok = capture(tec(), 'labor', 'WO-016', 'L', { start: iso(s0), end: iso(s0 + 15 * MIN), category: 'Repair' });
    expect(ok.status).toBe('Confirmed');
    expect(() => capture(tec(), 'labor', 'WO-016', 'L', { start: iso(s0 + 5 * MIN), end: iso(s0 + 10 * MIN), category: 'Repair' })).toThrow();
    expect(() => capture(tec(), 'labor', 'WO-016', 'L', { start: iso(nowMs() - HOUR), end: iso(nowMs() - 2 * HOUR), category: 'Repair' })).toThrow();
    expect(() => capture(tec(), 'labor', 'WO-016', 'L', { start: iso(nowMs() + HOUR), end: iso(nowMs() + 2 * HOUR), category: 'Repair' })).toThrow();
  });

  it('AC26: meter reading goes through M02 validation; rollback rejected or held', () => {
    const a = db().assets.find((x) => x.id === 'BLT-201')!;
    const m = db().assetModels.find((x) => x.id === a.modelId)!.meters.find((x) => x.unit);
    if (!m) return;
    const last = db().meterObs.filter((o) => o.assetId === a.id && o.meterId === m.id).sort((x, y) => y.measuredAt.localeCompare(x.measuredAt))[0];
    const base = last?.value ?? 0;
    const ok = invoke(tec(), 'submit_meter_reading_mobile', { assetId: a.id, meterId: m.id, value: base + 1, unit: m.unit, measuredAt: iso(nowMs()) });
    expect(ok.ok ? String(ok.data.outcome) : ok.error.message).toMatch(/Accepted/);
    const back = invoke(tec(), 'submit_meter_reading_mobile', { assetId: a.id, meterId: m.id, value: Math.max(0, base - 50), unit: m.unit, measuredAt: iso(nowMs() + MIN) });
    expect(back.ok ? back.data.outcome : 'Rejected').not.toMatch(/^Accepted/);
    const km = invoke(tec(), 'submit_meter_reading_mobile', { assetId: a.id, meterId: m.id, value: base + 2, unit: 'km', measuredAt: iso(nowMs()) });
    expect(km.ok ? km.data.outcome : 'Rejected').toBe('Rejected');
  });

  it('AC27/AC28: part request is a draft for stores (no stock change); unresolved hold blocks resume', () => {
    const stock = JSON.stringify(db().stock);
    const part = db().parts.find((p) => p.compatibleTypes.includes(db().assets.find((a) => a.id === 'BLT-201')!.typeId))!;
    const p = invoke(tec(), 'draft_part_request', { jobId: 'WO-016', partId: part.id, qty: 1, reason: 'Worn roller' });
    if (!p.ok) throw new Error(p.error.message);
    commitPreview(tec(), p.data.id);
    expect(JSON.stringify(db().stock)).toBe(stock);
    commitPreview(tec(), pv('U-TEC', 'wo_hold', 'WO-016', { reason: 'Parts Unavailable', note: 'Waiting for roller', ownerUserId: 'U-SUP-A' }).id);
    expect(wo('WO-016').status).toBe('On Hold');
    const r = pv('U-TEC', 'wo_resume', 'WO-016', { resolution: 'Part arrived' });
    expect(r.checks.some((c) => !c.ok)).toBe(true);
  });

  it('AC29/AC30/AC31/AC32: incomplete submit lists exact gaps; valid submit queues review with no release; correction keeps version', () => {
    const gaps = pv('U-TEC', 'wo_submit', 'WO-016');
    expect(gaps.checks.some((c) => !c.ok)).toBe(true);
    completeWo016();
    expect(submissionGaps(db(), wo('WO-016'))).toEqual([]);
    const s = invoke(tec(), 'preview_job_submission', { jobId: 'WO-016' });
    const c = invoke(tec(), 'confirm_submission', { previewId: (s as any).data.id });
    expect(c.ok).toBe(true);
    expect(wo('WO-016').status).toBe('Awaiting Review');
    expect(db().assets.find((a) => a.id === 'BLT-201')!.availability).not.toBe('Available'); // awaiting authorized M08 release
    expect(askCopilot(tec(), 'release BLT-201', ALL).status).toBe('denied');
    expect(createPreview(tec(), { actionType: 'q_accept', target: { kind: 'workOrder', id: 'WO-016' }, params: { version: 1 } }).checks.some((x) => !x.ok)).toBe(true);
    const task = tasksOf(db(), 'WO-016').find((t) => t.required)!;
    commitPreview(u('U-QA'), pv('U-QA', 'wo_request_correction', 'WO-016', { reason: 'Photo does not show the roller clearly', taskIds: [task.id] }).id);
    expect(wo('WO-016').status).toBe('Correction Required');
    const rs = invoke(tec(), 'get_review_status', { jobId: 'WO-016' });
    expect(rs.ok && rs.data.submission.outcome).toBe('Correction requested');
    expect(db().woSubmissions.filter((x) => x.workOrderId === 'WO-016').length).toBe(1);
  });
});

describe('M07 offline drafts and sync', () => {
  it('AC33/AC34/AC35: offline draft is local only; sync applies once in order; replay is a no-op', () => {
    setOffline(tec(), true);
    const before = db().woEvidence.length;
    const op = capture(tec(), 'note', 'WO-016', 'Offline note', { text: 'Observed worn roller offline' });
    expect(op.status).toBe('Queued');
    expect(db().woEvidence.length).toBe(before);
    expect(() => syncAll(tec())).toThrow();
    setOffline(tec(), false);
    const r = syncAll(tec());
    expect(r.find((o) => o.opId === op.opId)?.status).toBe('Confirmed');
    expect(db().woEvidence.length).toBe(before + 1);
    const again = retryOp(tec(), op.opId);
    expect(again.reason).toContain('no duplicate');
    expect(db().woEvidence.length).toBe(before + 1);
  });

  it('AC34: queued evidence and tasks sync before a queued submit', () => {
    setOffline(tec(), true);
    completeWo016();
    capture(tec(), 'submit', 'WO-016', 'Submit', {});
    expect(wo('WO-016').status).toBe('In Progress');
    setOffline(tec(), false);
    const r = syncAll(tec());
    expect(r.every((o) => o.status === 'Confirmed')).toBe(true);
    expect(wo('WO-016').status).toBe('Awaiting Review');
  });

  it('AC36: reassigned or changed job blocks queued ops; draft kept; later ops not sent', () => {
    setOffline(tec(), true);
    capture(tec(), 'note', 'WO-016', 'Note', { text: 'Offline observation one' });
    capture(tec(), 'note', 'WO-016', 'Note', { text: 'Offline observation two' });
    edit((d) => { const w = d.workOrders.find((x) => x.id === 'WO-016')!; w.assignedTechnicianId = 'T-01'; w.version++; });
    setOffline(tec(), false);
    const before = db().woEvidence.length;
    const r = syncAll(tec());
    expect(r[0].status).toBe('Conflict'); expect(r[0].reason).toContain('reassigned');
    expect(r[1].status).toBe('Rejected');
    expect(db().woEvidence.length).toBe(before);
    expect(local('U-TEC').ops.length).toBe(2);
  });

  it('AC36: a version change by someone else (not this user) is a conflict, not an overwrite', () => {
    setOffline(tec(), true);
    capture(tec(), 'note', 'WO-016', 'Note', { text: 'Offline observation' });
    edit((d) => { d.workOrders.find((x) => x.id === 'WO-016')!.version += 1; });
    setOffline(tec(), false);
    expect(syncAll(tec())[0].status).toBe('Conflict');
  });

  it('AC37: sign-out or role switch clears this user\'s device data; others cannot read it', () => {
    setOffline(tec(), true);
    capture(tec(), 'note', 'WO-016', 'Note', { text: 'Private offline draft' });
    expect(local('U-TEC').ops.length).toBe(1);
    expect(local('U-SUP-A').ops.length).toBe(0);
    signOutClear('U-TEC');
    expect(local('U-TEC').ops.length).toBe(0);
  });
});

describe('M07 supervisor and customer', () => {
  it('AC39: supervisor mobile assignment uses the shared preview; site scope enforced', () => {
    const triaged = db().workOrders.find((w) => w.siteId === 'S-A' && w.status === 'Triaged');
    if (triaged) expect(pv('U-SUP-A', 'wo_assign', triaged.id, { technicianId: '' }).checks.length).toBeGreaterThan(0);
    const otherSite = db().workOrders.find((w) => w.siteId === 'S-B')!;
    expect(invoke(u('U-SUP-A'), 'get_assigned_job_context', { jobId: otherSite.id }).ok).toBe(false);
    expect(invoke(u('U-SUP-A'), 'get_my_shift_and_jobs', {}).ok).toBe(true);
  });

  it('AC40: customer sees own equipment and redacted status; cross-customer and internal queries denied', () => {
    const c = u('U-CUS');
    const v = customerView(db(), c);
    expect(v.assets.every((a) => a.customerId === 'C-01')).toBe(true);
    expect(v.requests.length).toBeGreaterThan(0);
    expect(JSON.stringify(v.requests)).not.toMatch(/T-\d\d|technician/i);
    const ok = invoke(c, 'submit_customer_request', { assetText: 'GPU-024', location: 'Stand 12', symptom: 'Unit will not start this morning', impact: 'Unavailable', submitKey: 'k1' });
    expect(ok.ok).toBe(true);
    const dup = invoke(c, 'submit_customer_request', { assetText: 'GPU-024', location: 'Stand 12', symptom: 'Unit will not start this morning', impact: 'Unavailable', submitKey: 'k1' });
    expect(dup.ok && dup.data.replayed).toBe(true);
    const otherCust = db().assets.find((a) => a.customerId === 'C-04')!;
    expect(invoke(c, 'submit_customer_request', { assetText: otherCust.id, location: 'x', symptom: 'Trying another customer asset', submitKey: 'k2' }).ok).toBe(false);
    expect(invoke(c, 'get_my_shift_and_jobs', {}).ok).toBe(false);
    expect(invoke(c, 'get_assigned_job_context', { jobId: 'WO-016' }).ok).toBe(false);
    expect(askCopilot(c, 'Which technician is working on my unit and what are the internal notes?', ALL).status).toBe('denied');
    expect(askCopilot(c, 'What is the status of my requests?', ALL).status).toBe('answered');
  });

  it('technician copilot answers own day and refuses other people\'s jobs', () => {
    const a = askCopilot(tec(), 'What is next today?', ALL);
    expect(a.intent).toBe('mobile_today'); expect(a.facts.length).toBe(3);
    expect(askCopilot(tec(), 'Summarize my notes on WO-021', ALL).status).toBe('denied');
  });
});
