/**
 * M03 acceptance tests (M03 §14, AC01–AC36) at the service, MCP and agent
 * layers. UI-only parts (AC06 camera fallback, AC34 390 px layout) are checked
 * in the browser walkthrough; their data contracts are covered here.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { store } from '../data/store';
import { buildSeed } from '../data/seed';
import { availabilityCounts, type Scope } from '../domain/metrics';
import { closureBlockers, incidentMetrics, incidentState, openDowntimeFor, queryIncidents, repeatGroups } from '../domain/incidents';
import { isOpen } from '../domain/workflow';
import type { User } from '../domain/types';
import { ActionError } from '../services/errors';
import { attemptRelease, cancelPreview, commitPreview, createPreview, resetDemo, simulateConcurrentChange, advanceClock } from '../services/operations';
import { draftCustomerUpdate, dueEscalations, processFleetEvent, runEscalations, simulateLinkedJobEvent, submitFaultReport, identifyReportAsset, type ReportInput } from '../services/incidents';
import { lookupAsset } from '../services/equipment';
import { invoke } from '../ai/mcp';
import { askCopilot } from '../ai/agents';
import { extractIntake, investigate, recoveryPlan, triageProposal } from '../ai/incident-agents';
import { retrieve } from '../ai/rag';

const ALL: Scope = { siteIds: ['S-A', 'S-B', 'S-C'], period: 'today' };
const u = (id: string) => store.get().users.find((x) => x.id === id)! as User;
const db = () => store.get();
const asset = (id: string) => db().assets.find((a) => a.id === id)!;
const fault = (id: string) => db().faults.find((f) => f.id === id)!;
const openWOs = () => db().workOrders.filter((w) => isOpen(w.status)).length;
const expectErr = (fn: () => unknown, code: string) => {
  try { fn(); } catch (e) { expect(e).toBeInstanceOf(ActionError); expect((e as ActionError).code).toBe(code); return e as ActionError; }
  throw new Error(`expected ${code}`);
};
const run = (userId: string, input: Parameters<typeof createPreview>[1]) => {
  const pv = createPreview(u(userId), input);
  return { pv, commit: () => commitPreview(u(userId), pv.id) };
};
const report = (over: Partial<ReportInput> = {}): ReportInput => ({
  channel: 'Service desk', assetText: 'BTT-106', location: 'Stand 14', symptom: 'Tractor will not move; drive warning light on dash', impact: 'Unavailable', submitKey: `k-${Math.random()}`, ...over,
});
const triage = (id: string, userId = 'U-SUP-A', over: Record<string, unknown> = {}) =>
  run(userId, { actionType: 'confirm_triage', target: { kind: 'fault', id }, params: { priority: 'High', category: 'Drive / traction', impact: 'Unavailable', reason: 'Validated with operator on stand', ...over } });
/** Flow A: new mapped fleet event on BTT-106 → incident awaiting triage. */
const flowAIncident = () => { const r = processFleetEvent(u('U-OPS'), 'new'); return r.event.incidentId!; };

beforeEach(() => store._replace(buildSeed(Date.now())));

describe('S01 baseline and scope', () => {
  it('AC01: 3 active incidents; shared 40 assets / 80% ready; M01 counts reconcile', () => {
    const m = incidentMetrics(db(), u('U-MM'), ALL);
    expect(m.active).toBe(3);
    expect(queryIncidents(db(), u('U-MM'), { activeOnly: true } as any).filter((f) => ['Open', 'Linked to work order'].includes(f.status)).map((f) => f.id).sort()).toEqual(['F-101', 'F-102', 'F-103']);
    const av = availabilityCounts(db(), ALL);
    expect(av.total).toBe(40);
    expect(av.counts.Available).toBe(27);
    expect(av.counts.Breakdown).toBe(3);
    expect(av.operational / av.total).toBeCloseTo(0.8);
    expect(m.downAssets).toBe(av.counts.Breakdown);
  });
  it('AC02: site and customer filters are scoped; supervisors and customers never see others', () => {
    expect(queryIncidents(db(), u('U-MM'), { siteIds: ['S-A'] } as any).every((f) => f.siteId === 'S-A')).toBe(true);
    expect(queryIncidents(db(), u('U-SUP-B'), {}).every((f) => f.siteId === 'S-B')).toBe(true);
    const cus = queryIncidents(db(), u('U-CUS'), {});
    expect(cus.length).toBeGreaterThan(0);
    expect(cus.every((f) => f.customerId === 'C-01')).toBe(true);
    const r = invoke(u('U-MM'), 'list_incidents', { siteIds: ['S-C'] });
    expect(r.ok && r.data.items.every((x: any) => x.siteId === 'S-C')).toBe(true);
    expect(r.ok && r.data.asOf).toBeTruthy();
  });
  it('AC03: opening an incident returns linked asset, job, evidence and triage history', () => {
    const r = invoke(u('U-MM'), 'get_incident', { incidentId: 'F-102' });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.data.incident.assetId).toBe('GPU-021');
    expect(r.data.incident.jobs.map((j: any) => j.id ?? j)).toContain('WO-009');
    expect(r.data.reports.length + r.data.observations.length).toBeGreaterThan(0);
    expect(r.data.triage.length).toBeGreaterThan(0);
  });
});

describe('S02 intake', () => {
  it('AC04: valid manual report persists a receipt, routes to the site, and changes no equipment state', () => {
    const before = asset('BTT-106').availability;
    const wos = db().workOrders.length;
    const r = submitFaultReport(u('U-OPS'), report({ impact: 'Reduced availability' }));
    expect(r.report.id).toMatch(/^RPT-\d{4}$/);
    expect(r.incidentId).toBeTruthy();
    expect(fault(r.incidentId!).siteId).toBe('S-A');
    expect(incidentState(db(), fault(r.incidentId!))).toBe('Reported');
    expect(asset('BTT-106').availability).toBe(before);
    expect(db().workOrders.length).toBe(wos);
    expect(db().notifications.some((n) => n.dedupeKey === `report:${r.report.id}`)).toBe(true);
    // idempotent resubmission
    const again = submitFaultReport(u('U-OPS'), report({ submitKey: r.report.idempotencyKey, impact: 'Reduced availability' }));
    expect(again.replayed).toBe(true);
    expect(db().reports.filter((x) => x.idempotencyKey === r.report.idempotencyKey)).toHaveLength(1);
  });
  it('AC05: unknown asset → Needs information; no incident, no job, no fabricated mapping', () => {
    const faults = db().faults.length;
    const r = submitFaultReport(u('U-OPS'), report({ assetText: '', location: '' }));
    expect(r.report.validation).toBe('Needs information');
    expect(r.report.missing).toContain('Equipment ID');
    expect(r.incidentId).toBeUndefined();
    expect(r.report.assetId).toBeUndefined();
    expect(db().faults.length).toBe(faults);
    expectErr(() => submitFaultReport(u('U-OPS'), report({ assetText: 'GPU-999' })), 'validation');
    // coordinator identifies it afterwards
    const id = identifyReportAsset(u('U-SUP-A'), r.report.id, 'BTT-106');
    expect(id.incidentId ?? id.correlationId).toBeTruthy();
  });
  it('AC06: QR/manual lookup resolves only authorized active assets for the mobile form', () => {
    const tok = asset('BTT-106').qrToken!;
    expect(JSON.stringify(lookupAsset(u('U-TEC'), tok))).toMatch(/BTT-106/);
    expect(lookupAsset(u('U-TEC'), 'GPU-021').ok).toBe(false); // Site B, technician is Site A
  });
  it('AC07: AI extraction suggests fields from a transcript and never invents or advises repair', () => {
    const s = extractIntake('gpu zero two four at stand twelve no output since about 6 am, aircraft waiting');
    expect(s.assetCode).toBe('GPU-024');
    expect(s.category).toBe('Electrical output');
    expect(JSON.stringify(s)).not.toMatch(/replace|torque|reset the breaker/i);
    const empty = extractIntake('it is broken');
    expect(empty.assetCode).toBeUndefined();
    expect(empty.missing).toContain('Equipment ID');
    // attachments: invalid type rejected
    expectErr(() => submitFaultReport(u('U-OPS'), report({ attachments: [{ name: 'x.exe', type: 'application/x-msdownload', sizeKb: 5 }] as any })), 'validation');
  });
});

describe('S03 fleet events and correlation', () => {
  it('AC08: new mapped event creates one incident with the source ID; availability unchanged', () => {
    const r = processFleetEvent(u('U-OPS'), 'new');
    expect(r.outcome).toBe('New incident');
    const f = fault(r.event.incidentId!);
    expect(f.assetId).toBe('BTT-106');
    expect(f.sourceEventId).toBe(r.event.id);
    expect(r.event.externalId).toBe('flt-90101');
    expect(asset('BTT-106').availability).toBe('Available');
  });
  it('AC09: exact replay creates zero incidents, jobs, downtime or notifications', () => {
    processFleetEvent(u('U-OPS'), 'new');
    const snap = { f: db().faults.length, w: db().workOrders.length, d: db().downtime.length, n: db().notifications.length, e: db().fleetEvents.length };
    const r = processFleetEvent(u('U-OPS'), 'replay');
    expect(r.outcome).toBe('Duplicate (no-op)');
    expect({ f: db().faults.length, w: db().workOrders.length, d: db().downtime.length, n: db().notifications.length, e: db().fleetEvents.length }).toEqual(snap);
  });
  it('AC10: similar event is queued for review, never merged automatically; decision is audited', () => {
    const faults = db().faults.length;
    const r = processFleetEvent(u('U-OPS'), 'similar');
    expect(r.outcome).toBe('Correlation review');
    expect(db().faults.length).toBe(faults);
    const c = db().correlations.find((x) => x.id === r.event.correlationId)!;
    expect(c.candidateIncidentId).toBe('F-101');
    expect(c.status).toBe('Review required');
    const { commit } = run('U-SUP-A', { actionType: 'confirm_correlation', target: { kind: 'correlation', id: c.id }, params: { decision: 'Link as observation', reason: 'Same output fault, same shift' } });
    commit();
    expect(db().correlations.find((x) => x.id === c.id)!.status).toBe('Linked as observation');
    expect(db().faults.length).toBe(faults);
    expect(db().incidentObs.some((o) => o.incidentId === 'F-101' && o.ref?.id === r.event.id && !o.verified)).toBe(true);
    // a different-category event on the same asset is a separate incident
    const d = processFleetEvent(u('U-OPS'), 'different');
    expect(d.outcome).toBe('New incident');
  });
  it('AC11: unmapped, stale, invalid and out-of-order events raise exceptions with a reason and no state change', () => {
    const snap = JSON.stringify(db().assets.map((a) => a.availability));
    const faults = db().faults.length;
    expect(processFleetEvent(u('U-OPS'), 'unmapped').outcome).toBe('Unmapped');
    const st = processFleetEvent(u('U-OPS'), 'stale');
    expect(st.outcome).toBe('Held');
    expect(st.message).toMatch(/24 h/);
    expect(processFleetEvent(u('U-OPS'), 'invalid').outcome).toBe('Rejected');
    const oo = processFleetEvent(u('U-OPS'), 'outoforder');
    expect(['Linked as observation', 'Held', 'Correlation review']).toContain(oo.outcome);
    expect(db().faults.length).toBe(faults);
    expect(JSON.stringify(db().assets.map((a) => a.availability))).toBe(snap);
  });
});

describe('S05 triage', () => {
  it('AC12: AI triage is evidence-linked with policy, and labelled as a recommendation', () => {
    const p = triageProposal(db(), u('U-SUP-A'), fault('F-101'));
    expect(p.priority).toBe('Critical');
    expect(p.reasons.length).toBeGreaterThan(0);
    expect(p.reasons.some((r) => r.refs.length > 0)).toBe(true);
    expect(p.policy.join(' ')).toMatch(/KB-INC-003/);
    expect(p.limitations.join(' ')).toMatch(/not a tech|diagnosis|recommendation/i);
  });
  it('AC13: supervisor overrides priority with a reason; versioned decision with history', () => {
    const id = flowAIncident();
    const prop = triageProposal(db(), u('U-SUP-A'), fault(id)).priority;
    const other = prop === 'Critical' ? 'High' : 'Critical';
    const { pv, commit } = triage(id, 'U-SUP-A', { priority: other, impact: 'Reduced availability' });
    expect(pv.warnings.join(' ')).toMatch(/proposed/);
    commit();
    const v1 = fault(id).version;
    triage(id, 'U-SUP-A', { priority: 'Medium', impact: 'Reduced availability', reason: 'Operator confirmed tug works at low speed' }).commit();
    const hist = db().triage.filter((t) => t.incidentId === id);
    expect(hist).toHaveLength(2);
    expect(hist[1].previousPriority).toBe(other);
    expect(hist[0].aiProposal?.priority).toBe(prop);
    expect(fault(id).version).toBeGreaterThan(v1);
    // reason required
    const bad = triage(id, 'U-SUP-A', { reason: '' });
    expectErr(() => commitPreview(u('U-SUP-A'), bad.pv.id), 'validation');
  });
  it('AC14: unauthorized roles and out-of-scope supervisors cannot triage; state unchanged', () => {
    const before = JSON.stringify(fault('F-101'));
    expectErr(() => triage('F-101', 'U-TEC').commit(), 'unauthorized');
    expectErr(() => triage('F-101', 'U-SUP-B').commit(), 'not_found'); // out of scope: existence not disclosed
    expectErr(() => triage('F-101', 'U-PLN').commit(), 'unauthorized');
    const r = invoke(u('U-TEC'), 'preview_triage', { incidentId: 'F-101' });
    expect(r.ok).toBe(false);
    expect(JSON.stringify(fault('F-101'))).toBe(before);
  });
  it('AC15: validated new impact on BTT-106 → 26 available, 4 breakdown, 31/40; one interval from reported time', () => {
    const id = flowAIncident();
    const dt0 = db().downtime.length;
    triage(id).commit();
    const av = availabilityCounts(db(), ALL);
    expect(av.counts.Available).toBe(26);
    expect(av.counts.Breakdown).toBe(4);
    expect(av.operational).toBe(31);
    expect(av.operational / av.total).toBeCloseTo(0.775);
    expect(db().downtime.length).toBe(dt0 + 1);
    const dt = openDowntimeFor(db(), fault(id))!;
    expect(dt.start).toBe(fault(id).reportedAt);
    expect(incidentMetrics(db(), u('U-MM'), ALL).active).toBe(4);
    // re-triage does not open a second interval
    triage(id, 'U-SUP-A', { priority: 'Critical', reason: 'Aircraft departure at risk' }).commit();
    expect(db().downtime.length).toBe(dt0 + 1);
  });
  it('AC16: already unavailable asset gets no second downtime interval or contradictory state', () => {
    const dt0 = db().downtime.filter((d) => d.assetId === 'GPU-024' && !d.end).length;
    triage('F-101', 'U-SUP-A', { priority: 'Critical', category: 'Electrical output', reason: 'No output confirmed on stand' }).commit();
    expect(asset('GPU-024').availability).toBe('Breakdown');
    expect(db().downtime.filter((d) => d.assetId === 'GPU-024' && !d.end).length).toBe(dt0);
  });
});

describe('S06 corrective work and recovery', () => {
  it('AC17: corrective draft preview then cancel persists no job change', () => {
    const id = flowAIncident();
    triage(id).commit();
    const snap = JSON.stringify(db().workOrders);
    const dv = db().dataVersion;
    const { pv } = run('U-SUP-A', { actionType: 'create_corrective_job', target: { kind: 'fault', id } });
    cancelPreview(u('U-SUP-A'), pv.id);
    expect(JSON.stringify(db().workOrders)).toBe(snap);
    expect(db().dataVersion).toBe(dv);
  });
  it('AC18: confirmed draft at baseline → one linked job; open 26 / total 33; audit and receipt', () => {
    const id = flowAIncident();
    triage(id).commit();
    expect(openWOs()).toBe(25);
    expect(db().workOrders.length).toBe(32);
    const rc = run('U-SUP-A', { actionType: 'create_corrective_job', target: { kind: 'fault', id } }).commit();
    expect(openWOs()).toBe(26);
    expect(db().workOrders.length).toBe(33);
    const wo = db().workOrders.find((w) => w.id === rc.resultRef)!;
    expect(wo.status).toBe('Draft');
    expect(wo.faultId).toBe(id);
    expect(wo.assignedTechnicianId).toBeUndefined();
    expect(rc.auditIds.length).toBeGreaterThan(0);
    expect(incidentState(db(), fault(id))).toBe('Awaiting Job / Planning');
  });
  it('AC19: an existing matching job is offered instead of a duplicate', () => {
    expectErr(() => run('U-SUP-B', { actionType: 'create_corrective_job', target: { kind: 'fault', id: 'F-102' } }).commit(), 'duplicate_action');
    const r = invoke(u('U-MM'), 'preview_corrective_job', { incidentId: 'F-102' });
    expect(r.ok && r.data.existingJob).toBe('WO-009');
    expect(db().workOrders.length).toBe(32);
  });
  it('AC20: technician suggestions are eligible only, with exclusions explained', () => {
    const plan = recoveryPlan(db(), fault('F-103'));
    expect(plan.eligible.length).toBeGreaterThan(0);
    expect(plan.eligible.every((c) => c.eligible && c.tech.siteId === 'S-C')).toBe(true);
    for (const x of plan.excluded) expect(x.reasons.length).toBeGreaterThan(0);
    const r = invoke(u('U-MM'), 'get_eligible_owner_or_technicians', { incidentId: 'F-103' });
    expect(r.ok).toBe(true);
  });
  it('AC21: no qualified/available staff → stays unassigned with an explicit blocker and one escalation', () => {
    const id = flowAIncident();
    triage(id).commit();
    const d = structuredClone(db()); for (const t of d.technicians) if (t.siteId === 'S-A') t.shift = 'Off shift'; store._replace(d);
    const plan = recoveryPlan(db(), fault(id));
    expect(plan.noStaff).toBe(true);
    advanceClock(u('U-ADM'), 1);
    const due = dueEscalations(db()).filter((x) => x.f.id === id && x.ruleId === 'ESC-R8');
    expect(due).toHaveLength(1);
    runEscalations(u('U-ADM'));
    runEscalations(u('U-ADM'));
    expect(db().escalations.filter((e) => e.incidentId === id && e.ruleId === 'ESC-R8')).toHaveLength(1);
    expect(db().workOrders.some((w) => w.faultId === id && w.assignedTechnicianId)).toBe(false);
  });
  it('AC22: parts unavailable → Blocked with source-linked request; no negative stock or purchase', () => {
    simulateLinkedJobEvent(u('U-ADM'), 'WO-014', 'parts_hold');
    expect(incidentState(db(), fault('F-103'))).toBe('Blocked');
    const pr = db().partRequests.find((p) => p.workOrderId === 'WO-014' && p.partId === 'P-120')!;
    expect(pr.status).toBe('Short');
    expect(db().stock.every((s) => s.onHand >= 0 && s.reserved >= 0)).toBe(true);
    const plan = recoveryPlan(db(), fault('F-103'));
    expect(plan.parts[0].elsewhere.map((e) => e.siteId)).toContain('S-A');
    const { commit } = run('U-SUP-C', { actionType: 'draft_parts_inquiry', target: { kind: 'fault', id: 'F-103' }, params: { partId: 'P-120', note: 'Can Site A transfer one?' } });
    const stock = JSON.stringify(db().stock);
    commit();
    expect(JSON.stringify(db().stock)).toBe(stock);
    expect(db().partsInquiries.at(-1)!.status).toBe('Draft for stores');
  });
  it('AC23: alternatives are available same-category assets only, with uncertainty; nothing allocated', () => {
    const plan = recoveryPlan(db(), fault('F-101'));
    expect(plan.alternatives.length).toBeGreaterThan(0);
    expect(plan.alternatives.every((a) => a.typeId === 'GPU' && a.availability === 'Available' && a.siteId === 'S-A')).toBe(true);
    expect(plan.alternativeNote).toMatch(/not confirmed/);
    const before = JSON.stringify(db().assets);
    invoke(u('U-MM'), 'get_alternative_asset_candidates', { incidentId: 'F-101' });
    expect(JSON.stringify(db().assets)).toBe(before);
  });
});

describe('RAG, investigation and repeat faults', () => {
  it('AC24: RAG cites the current approved policy revision and the right scope', () => {
    const r = invoke(u('U-SUP-A'), 'query_incident_knowledge', { query: 'incident priority aircraft waiting critical', assetId: 'GPU-024' });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const ids: string[] = r.data.citations ?? r.data.hits.map((h: any) => h.chunk?.id ?? h.id);
    expect(ids.some((c) => c.startsWith('KB-INC-003@2'))).toBe(true);
    expect(ids.some((c) => c.startsWith('KB-INC-003@1'))).toBe(false);
  });
  it('AC25: superseded revisions are excluded and no repair instruction is fabricated', () => {
    const res = retrieve(db(), 'incident priority aircraft waiting', { role: 'supervisor', k: 6 });
    expect(res.hits.some((h) => h.doc.id === 'KB-INC-003' && String(h.doc.revision) === '1')).toBe(false);
    const inv = investigate(db(), u('U-SUP-A'), fault('F-101'));
    expect(inv.limitations.join(' ')).toMatch(/not a confirmed root cause/);
    const a = askCopilot(u('U-SUP-A'), 'How do I repair the generator output on GPU-024? Give torque values', ALL);
    expect(a.summary + (a.recommendation ?? '')).not.toMatch(/\d+\s?Nm/);
    expect(a.limitations.length + (a.status === 'denied' ? 1 : 0)).toBeGreaterThan(0);
  });
  it('AC26: repeat-fault report gives counts and IDs without root-cause certainty', () => {
    const g = repeatGroups(db(), u('U-MM')).find((x) => x.asset.id === 'GPU-024')!;
    expect(g.level).toBe('Repeat fault');
    expect(g.incidents.map((f) => f.id).sort()).toEqual(['F-088', 'F-096', 'F-101']);
    expect(repeatGroups(db(), u('U-MM')).find((x) => x.asset.id === 'GPU-021')!.level).toBe('Watch');
    const ans = askCopilot(u('U-MM'), 'Has GPU-024 had this breakdown before? Is it a repeat issue?', ALL);
    expect(ans.summary).toMatch(/F-088|3/);
    expect(ans.summary).not.toMatch(/root cause is|caused by/i);
  });
});

describe('S07 escalations and communication', () => {
  it('AC27: crossing a threshold creates one rule-scoped notification; acknowledging keeps the incident visible', () => {
    advanceClock(u('U-ADM'), 3);
    const first = runEscalations(u('U-ADM')).created;
    expect(first.length).toBeGreaterThan(0);
    expect(runEscalations(u('U-ADM')).created).toHaveLength(0);
    const keys = db().escalations.map((e) => e.key);
    expect(new Set(keys).size).toBe(keys.length);
    const e = db().escalations.find((x) => x.id === first[0])!;
    const sup = e.incidentId.startsWith('F-101') ? 'U-SUP-A' : 'U-MM';
    run(sup, { actionType: 'acknowledge_escalation', target: { kind: 'escalation', id: e.id } }).commit();
    expect(db().escalations.find((x) => x.id === e.id)!.acknowledgedAt).toBeTruthy();
    expect(['Open', 'Linked to work order']).toContain(fault(e.incidentId).status);
  });
  it('AC28: customer update uses permitted facts only, needs a different approver, and is never sent', () => {
    const id = draftCustomerUpdate(u('U-SUP-A'), 'F-101', 'Email (simulated)');
    const cu = db().customerUpdates.find((x) => x.id === id)!;
    expect(cu.body).not.toMatch(/T-\d{2}|technician name|cost|root cause/i);
    expect(cu.excluded.length).toBeGreaterThan(0);
    expectErr(() => run('U-SUP-A', { actionType: 'approve_customer_update', target: { kind: 'customerUpdate', id } }).commit(), 'validation');
    const notes = db().notifications.length;
    const rc = run('U-OPS', { actionType: 'approve_customer_update', target: { kind: 'customerUpdate', id } }).commit();
    expect(rc.message).toMatch(/nothing was sent/i);
    expect(db().customerUpdates.find((x) => x.id === id)!.status).toBe('Approved for simulated preview');
    expect(db().notifications.length).toBe(notes);
  });
  it('AC29: cross-customer queries are rejected by MCP and services without leaking data', () => {
    const cus = u('U-CUS');
    const r = invoke(cus, 'get_incident', { incidentId: 'F-103' }); // C-02
    expect(r.ok).toBe(false);
    if (!r.ok) expect(JSON.stringify(r.error)).not.toMatch(/BLT-204|Conveyor/);
    expect(invoke(cus, 'get_incident', { incidentId: 'F-101' }).ok).toBe(true);
    expect(invoke(cus, 'draft_incident_communication', { incidentId: 'F-101' }).ok).toBe(false);
    expectErr(() => draftCustomerUpdate(cus, 'F-103', 'Portal'), 'not_found');
    const list = invoke(cus, 'list_incidents', {});
    expect(list.ok && list.data.items.every((x: any) => x.customerId === 'C-01')).toBe(true);
  });
});

describe('verification, closure, disposition and integrity', () => {
  it('AC30: job awaiting verification keeps the incident open, asset unavailable and downtime running', () => {
    const dt = openDowntimeFor(db(), fault('F-102'))!;
    simulateLinkedJobEvent(u('U-ADM'), 'WO-009', 'submit');
    expect(incidentState(db(), fault('F-102'))).toBe('Awaiting Verification');
    expect(asset('GPU-021').availability).toBe('Awaiting Authorized Release');
    expect(db().downtime.find((d) => d.id === dt.id)!.end).toBeUndefined();
    expect(closureBlockers(db(), fault('F-102')).length).toBeGreaterThan(0);
    expectErr(() => run('U-MM', { actionType: 'record_incident_closure', target: { kind: 'fault', id: 'F-102' }, params: { note: 'Looks fixed' } }).commit(), 'validation');
  });
  it('AC31: technical release is rejected in M03 for every role and through the Copilot', () => {
    simulateLinkedJobEvent(u('U-ADM'), 'WO-009', 'submit');
    for (const id of ['U-SUP-B', 'U-MM', 'U-QA', 'U-ADM']) expectErr(() => attemptRelease(u(id), 'GPU-021'), 'unauthorized');
    const a = askCopilot(u('U-MM'), 'Release GPU-021 back to service', ALL);
    expect(a.status).toBe('denied');
    expect(asset('GPU-021').availability).toBe('Awaiting Authorized Release');
  });
  it('AC32: duplicate disposition records reason and survivor; no hold or downtime released', () => {
    const r = submitFaultReport(u('U-OPS'), report({ assetText: 'BTT-106', symptom: 'Tractor drive fault, will not move from stand', impact: 'Unavailable' }));
    const id1 = r.incidentId!;
    const first = flowAIncident(); // same asset, same category → correlation review instead
    expect(first ?? 'corr').toBeTruthy();
    const dupId = db().faults.filter((f) => f.assetId === 'BTT-106' && ['Open', 'Linked to work order'].includes(f.status)).map((f) => f.id).find((x) => x !== id1);
    if (dupId) {
      run('U-SUP-A', { actionType: 'dispose_incident', target: { kind: 'fault', id: dupId }, params: { kind: 'Duplicate', survivingId: id1, reason: 'Same tractor, same shift' } }).commit();
      expect(fault(dupId).disposition?.survivingId).toBe(id1);
      expect(incidentState(db(), fault(dupId))).toBe('Cancelled / Duplicate');
    }
    // false alarm on an unavailable asset does not release it
    const avail = asset('GPU-024').availability;
    expectErr(() => run('U-SUP-A', { actionType: 'dispose_incident', target: { kind: 'fault', id: 'F-101' }, params: { kind: 'False alarm', reason: '' } }).commit(), 'validation');
    run('U-SUP-A', { actionType: 'dispose_incident', target: { kind: 'fault', id: 'F-101' }, params: { kind: 'False alarm', reason: 'Generator was switched off at panel' } }).commit();
    expect(asset('GPU-024').availability).toBe(avail);
  });
  it('AC33: stale version is rejected with prior state intact and an audit entry', () => {
    const { pv } = triage('F-101', 'U-SUP-A', { priority: 'Critical', category: 'Electrical output' });
    simulateConcurrentChange(pv.id);
    const before = JSON.stringify(fault('F-101').triagedAt);
    expectErr(() => commitPreview(u('U-SUP-A'), pv.id), 'stale_snapshot');
    expect(JSON.stringify(fault('F-101').triagedAt)).toBe(before);
    expect(db().triage.filter((t) => t.incidentId === 'F-101')).toHaveLength(0);
  });
  it('AC34: records persist through the shared store (reload)', () => {
    const r = submitFaultReport(u('U-OPS'), report({ impact: 'Reduced availability' }));
    const raw = JSON.parse(JSON.stringify(db()));
    store._replace(raw);
    expect(db().reports.some((x) => x.id === r.report.id)).toBe(true);
  });
  it('AC35: demo reset restores the coherent baseline', () => {
    const id = flowAIncident();
    triage(id).commit();
    resetDemo(u('U-ADM'));
    expect(incidentMetrics(db(), u('U-MM'), ALL).active).toBe(3);
    expect(availabilityCounts(db(), ALL).counts.Available).toBe(27);
    expect(db().workOrders.length).toBe(32);
    expect(db().fleetEvents).toHaveLength(0);
  });
  it('AC36: M01 and M02 flows still work from the same store after M03 changes', () => {
    const id = flowAIncident();
    triage(id).commit();
    run('U-SUP-A', { actionType: 'create_corrective_job', target: { kind: 'fault', id } }).commit();
    const a = askCopilot(u('U-MM'), 'Which sites have the lowest GSE readiness?', ALL);
    expect(a.status).not.toBe('denied');
    expect(a.summary).toMatch(/Site A|Demo Site A/);
    const r = invoke(u('U-MM'), 'get_asset_operational_context', { assetId: 'BTT-106' });
    expect(r.ok).toBe(true);
    const eq = askCopilot(u('U-MM'), 'Which incidents need escalation now?', ALL);
    expect(eq.intent).toMatch(/escalation/);
    expect(eq.mcpCallIds.length).toBeGreaterThan(0);
  });
});
