import { signalVisible } from '../../domain/intelligence';
import { citationView } from '../../domain/knowledge';
import { incidentState, incidentVisible, incPriority } from '../../domain/incidents';
import { isTelemetryStale } from '../../domain/equipment';
/**
 * Shared record drawers (M01 S07) and KPI drill-down lists. Lists use the same
 * predicates as the KPI cards, so counts always reconcile.
 */
import { Lock } from 'lucide-react';
import type { ReactNode } from 'react';
import { chunkById } from '../../ai/rag';
import { DAY, HOUR, fmtDateTime, fmtDuration, ms, nowMs } from '../../domain/clock';
import {
  availabilityCounts, awaitingReview, closedInPeriod, commitments, currentDowntime, downtime, fmtPct, holdSince, openIncidents, openWorkOrders, partsBlocked,
  pmCompliance, pmRows, repairTurnaround, scopedAssets, unassigned, workload, type Scope,
} from '../../domain/metrics';
import { inScope, ROLES } from '../../domain/rbac';
import { customerSiteIds, statusOf } from '../../domain/customers';
import { runVisible } from '../../domain/reporting';
import type { Availability, DB, RecordRef, WorkOrder, WOStatus } from '../../domain/types';
import { AVAILABILITY_ORDER } from '../../domain/workflow';
import { useApp, useDb } from '../app-state';
import { AvailabilityBadge, Empty, Fact, Meter, PendingTag, RefChip, WOBadge } from './primitives';

export const KIND_LABEL: Record<RecordRef['kind'], string> = {
  asset: 'Asset', workOrder: 'Work order', fault: 'Incident', downtime: 'Downtime interval', pmSchedule: 'PM schedule', partRequest: 'Part request',
  technician: 'Technician', review: 'Quality review', knowledge: 'Knowledge source', telemetry: 'Fleet event', customer: 'Customer', notification: 'Notification',
  pmInstance: 'PM instance', serviceRecord: 'Service record', followUp: 'Follow-up', proposal: 'Assignment proposal',
  transfer: 'Transfer request', meterObs: 'Meter reading', importBatch: 'Fleet import', mapping: 'Fleet mapping', dataReview: 'Data review item', observation: 'Observation draft', assetModel: 'Equipment model',
  report: 'Fault report', fleetEvent: 'Fleet event', correlation: 'Correlation review', escalation: 'Escalation', customerUpdate: 'Customer update draft', partsInquiry: 'Parts inquiry',
  pmPolicy: 'PM policy', pmEnrollment: 'PM enrollment', pmProposal: 'PM slot proposal', pmException: 'PM exception', pmRun: 'PM automation run', pmCompletion: 'PM completion',
  plan: 'Plan version', planSlot: 'Planned slot', rosterException: 'Roster exception', inspection: 'Inspection', hold: 'Equipment hold', release: 'Release record',
  part: 'Part', reservation: 'Reservation', invTransfer: 'Stock transfer', purchaseRequest: 'Internal purchase request', stockCount: 'Stock count', bucket: 'Stock bucket', movement: 'Stock movement',
  site: 'Site', commitment: 'Service commitment', agreement: 'Agreement version', contact: 'Customer contact', commDraft: 'Customer update draft', publication: 'Customer report publication', caseMessage: 'Case message', rental: 'Rental', rentalDemand: 'Rental demand', reportRun: 'Report run', reportRevision: 'Report revision', reportSchedule: 'Report schedule', reportTemplate: 'Report template', conversation: 'Copilot conversation', feedback: 'Copilot feedback', intelSignal: 'Intelligence signal', intelCase: 'Investigation case', intelRule: 'Intelligence rule', autoRule: 'Automation rule', autoRun: 'Automation run', autoApproval: 'Automation approval', autoException: 'Automation exception', sourceEvent: 'Source event', reconCase: 'Reconciliation case', integration: 'Integration connection', user: 'User account', accessRequest: 'Access request', config: 'Configuration version',
};

export function recordTitle(db: DB, r: RecordRef): string {
  if (r.kind === 'workOrder') return `${r.id} · ${db.workOrders.find((w) => w.id === r.id)?.title ?? ''}`;
  if (r.kind === 'technician') return db.technicians.find((t) => t.id === r.id)?.name ?? r.id;
  if (r.kind === 'customer') return db.customers.find((c) => c.id === r.id)?.name ?? r.id;
  if (r.kind === 'knowledge') { const c = chunkById(db, r.id); return c ? `${c.doc.id} rev ${c.doc.revision} · ${c.doc.title}` : r.id; }
  if (r.kind === 'asset') { const a = db.assets.find((x) => x.id === r.id); return a ? `${a.id} · ${db.equipmentTypes.find((t) => t.id === a.typeId)?.name}` : r.id; }
  return r.id;
}

const siteName = (db: DB, id?: string) => db.sites.find((s) => s.id === id)?.name ?? '—';
const userName = (db: DB, id?: string) => (id === 'SYSTEM' ? 'Automation' : db.users.find((u) => u.id === id)?.name ?? id ?? '—');
const techName = (db: DB, id?: string) => db.technicians.find((t) => t.id === id)?.name ?? '—';

function Denied({ why }: { why: string }) {
  return <div className="callout err"><Lock size={14} /> {why}</div>;
}

/** Scope guard shared by every drawer: links never expose records outside the user's role scope. */
function useGuard(r: RecordRef): string | null {
  const db = useDb();
  const { user } = useApp();
  const siteOf = (): string | undefined => {
    switch (r.kind) {
      case 'asset': return db.assets.find((a) => a.id === r.id)?.siteId;
      case 'workOrder': return db.workOrders.find((w) => w.id === r.id)?.siteId;
      case 'fault': return db.faults.find((f) => f.id === r.id)?.siteId;
      case 'pmInstance': return db.assets.find((a) => a.id === db.pmInstances.find((i) => i.id === r.id)?.assetId)?.siteId;
      case 'technician': return db.technicians.find((t) => t.id === r.id)?.siteId;
      case 'partRequest': return db.partRequests.find((p) => p.id === r.id)?.siteId;
      case 'serviceRecord': return db.serviceRecords.find((p) => p.id === r.id)?.siteId;
      case 'commitment': return db.commitmentInstances.find((p) => p.id === r.id)?.siteId;
      case 'site': return r.id;
      case 'intelSignal': return db.intelSignals.find((x) => x.id === r.id)?.siteId;
      case 'intelCase': return db.intelCases.find((x) => x.id === r.id)?.siteId;
      default: return undefined;
    }
  };
  const s = siteOf();
  if (user.role === 'customer' && r.kind !== 'knowledge') {
    const f = r.kind === 'fault' ? db.faults.find((x) => x.id === r.id) : undefined;
    if (!f || !incidentVisible(db, user, f)) return 'This record is not available to your account.';
  }
  const cu = r.kind === 'customer' ? db.customers.find((c) => c.id === r.id) : undefined;
  if (cu && user.role !== 'customer' && !customerSiteIds(db, cu).some((x) => inScope(user, db, x))) return 'This customer account is outside your authorized scope.';
  if (r.kind === 'intelSignal' || r.kind === 'intelCase') { const sg = r.kind === 'intelSignal' ? db.intelSignals.find((x) => x.id === r.id) : db.intelSignals.find((x) => x.caseId === r.id); if (!sg || !signalVisible(db, user, sg)) return 'This intelligence record is not available to you.'; }
  if (s && !inScope(user, db, s)) return `This record belongs to ${siteName(db, s)}, outside ${user.name}'s authorized scope.`;
  if (user.role === 'technician' && r.kind === 'workOrder') {
    const w = db.workOrders.find((x) => x.id === r.id);
    if (w && w.assignedTechnicianId !== user.technicianId) return `${r.id} is not assigned to you. Technicians see only their own jobs.`;
  }
  return null;
}

export function RecordDetail({ r }: { r: RecordRef }) {
  const db = useDb();
  const { user } = useApp();
  const denied = useGuard(r);
  if (denied) return <Denied why={denied} />;
  switch (r.kind) {
    case 'asset': return <AssetDetail id={r.id} />;
    case 'workOrder': return <WorkOrderDetail id={r.id} />;
    case 'fault': return <FaultDetail id={r.id} />;
    case 'pmInstance': return <PMDetail id={r.id} />;
    case 'technician': return <TechDetail id={r.id} />;
    case 'partRequest': return <PartRequestDetail id={r.id} />;
    case 'review': return <ReviewDetail id={r.id} />;
    case 'customer': return <CustomerDetail id={r.id} />;
    case 'knowledge': return <KnowledgeDetail id={r.id} />;
    case 'intelSignal': case 'intelCase': { const sg = r.kind === 'intelSignal' ? db.intelSignals.find((x) => x.id === r.id) : db.intelSignals.find((x) => x.caseId === r.id); return sg ? <div className="stack"><p>{sg.summary}</p><a className="btn" href={`#intelligence/signal/${sg.id}`}>Open in Equipment Intelligence</a></div> : <Empty>{r.id} not found.</Empty>; }
    case 'serviceRecord': {
      const s = db.serviceRecords.find((x) => x.id === r.id);
      if (!s) return <Empty>Record not found.</Empty>;
      return <div className="facts"><Fact l="Asset"><RefChip r={{ kind: 'asset', id: s.assetId }} /></Fact><Fact l="Kind">{s.kind}</Fact><Fact l="Completed">{fmtDateTime(s.completedAt)}</Fact><Fact l="Technician">{techName(db, s.technicianId)}</Fact><Fact l="Summary">{s.summary}</Fact>{s.faultId && <Fact l="Incident"><RefChip r={{ kind: 'fault', id: s.faultId }} /></Fact>}</div>;
    }
    case 'followUp': {
      const f = db.followUps.find((x) => x.id === r.id);
      if (!f) return <Empty>Follow-up not found.</Empty>;
      return <div className="facts"><Fact l="Status">{f.status}</Fact><Fact l="Owner">{userName(db, f.ownerUserId)}</Fact><Fact l="Due">{fmtDateTime(f.dueAt)}</Fact><Fact l="Note">{f.note}</Fact><Fact l="Requested by">{userName(db, f.createdBy)} · {fmtDateTime(f.createdAt)}</Fact><Fact l="Target"><RefChip r={f.target} /></Fact></div>;
    }
    case 'proposal': return <ProposalDetail id={r.id} />;
    case 'commitment': {
      const i = db.commitmentInstances.find((x) => x.id === r.id);
      if (!i) return <Empty>Commitment not found.</Empty>;
      return <div className="facts"><Fact l="Kind">{i.kind}</Fact><Fact l="Status">{statusOf(db, i)}</Fact><Fact l="Job"><RefChip r={{ kind: 'workOrder', id: i.workOrderId }} /></Fact><Fact l="Original due">{fmtDateTime(i.originalDue)}</Fact><Fact l="Adjusted due">{fmtDateTime(i.adjustedDue)}</Fact><Fact l="Rule">{i.ruleId ?? '—'} · {i.versionId ?? '—'}</Fact><Fact l="Trace"><a href={`#customers/commitment?id=${i.id}`}>Open calculation trace in M10</a></Fact></div>;
    }
    case 'telemetry': {
      const t = db.telemetry.find((x) => x.id === r.id);
      if (!t) return <Empty>Event not found.</Empty>;
      return <div className="facts"><Fact l="Source">{t.source} (simulated)</Fact><Fact l="External ID">{t.externalId}</Fact><Fact l="Asset"><RefChip r={{ kind: 'asset', id: t.assetId }} /></Fact><Fact l="Message">{t.code} {t.message}</Fact><Fact l="Occurred">{fmtDateTime(t.occurredAt)}</Fact><Fact l="Received">{fmtDateTime(t.receivedAt)}</Fact></div>;
    }
    case 'reportRun': case 'reportRevision': {
      const runId = r.kind === 'reportRun' ? r.id : db.reportRevisions.find((v) => v.id === r.id)?.runId;
      const run = db.reportRuns.find((x) => x.id === runId);
      if (!run || !runVisible(db, user, run)) return <Empty>Report not found in your scope.</Empty>;
      return <div className="facts"><Fact l="Report">{run.title}</Fact><Fact l="Period">{run.periodLabel}</Fact><Fact l="Status">{run.status}</Fact><Fact l="Open"><a className="btn sm" href={`#reports/run/${run.id}`}>Open {run.id}</a></Fact></div>;
    }
    default: return <Empty>{KIND_LABEL[r.kind]} {r.id}: detail is delivered in a later module.</Empty>;
  }
}

function AssetDetail({ id }: { id: string }) {
  const db = useDb();
  const a = db.assets.find((x) => x.id === id);
  if (!a) return <Empty>Asset not found.</Empty>;
  const incidents = db.faults.filter((f) => f.assetId === id).sort((x, y) => y.reportedAt.localeCompare(x.reportedAt));
  const jobs = db.workOrders.filter((w) => w.assetId === id).sort((x, y) => y.createdAt.localeCompare(x.createdAt));
  const pm = db.pmInstances.filter((i) => i.assetId === id && i.status === 'Scheduled');
  const stale = isTelemetryStale(db, a);
  const openDt = db.downtime.find((d) => d.assetId === id && !d.end);
  return (
    <>
      <div className="facts">
        <Fact l="Status"><AvailabilityBadge a={a.availability} /> since {fmtDateTime(a.availabilitySince)}</Fact>
        <Fact l="Site">{siteName(db, a.siteId)}</Fact>
        <Fact l="Customer">{a.customerId ? <RefChip r={{ kind: 'customer', id: a.customerId }} label={db.customers.find((c) => c.id === a.customerId)?.name} /> : 'Pool (no customer)'}</Fact>
        <Fact l="Model">{a.manufacturer} · {a.model}</Fact>
        <Fact l="Ownership">{a.ownership}</Fact>
        <Fact l="Meter">{a.meterHours == null ? 'Not applicable (calendar-only equipment)' : <>{a.meterHours.toLocaleString()} h · read {fmtDateTime(a.meterReadAt ?? undefined)} {stale && <span className="badge sev-Low">Stale</span>}</>}</Fact>
        {openDt && <Fact l="Open downtime">{fmtDuration((nowMs() - ms(openDt.start)) / HOUR)} ({openDt.reason}, {openDt.planned ? 'planned' : 'unplanned'})</Fact>}
      </div>
      <div className="section-l">Incidents ({incidents.length})</div>
      {incidents.length ? <ul className="blist">{incidents.map((f) => <li key={f.id}><RefChip r={{ kind: 'fault', id: f.id }} /> {f.symptom} · {f.status} · {fmtDateTime(f.reportedAt)}</li>)}</ul> : <Empty>No incidents recorded.</Empty>}
      <div className="section-l">Work orders ({jobs.length})</div>
      {jobs.length ? <WOTable rows={jobs} /> : <Empty>No work orders.</Empty>}
      <div className="section-l">Scheduled PM</div>
      {pm.length ? <ul className="blist">{pm.map((i) => <li key={i.id}><RefChip r={{ kind: 'pmInstance', id: i.id }} /> due {fmtDateTime(i.dueAt)}</li>)}</ul> : <Empty>None scheduled.</Empty>}
      <a className="btn primary" href={`#equipment/${a.id}`}>Open full equipment profile</a>
    </>
  );
}

function WorkOrderDetail({ id }: { id: string }) {
  const db = useDb();
  const w = db.workOrders.find((x) => x.id === id);
  if (!w) return <Empty>Work order not found.</Empty>;
  const reqs = db.partRequests.filter((p) => p.workOrderId === id);
  const qr = db.reviews.find((r) => r.workOrderId === id);
  const props = db.proposals.filter((p) => p.workOrderId === id);
  return (
    <>
      <div className="facts">
        <Fact l="Status"><WOBadge s={w.status} />{w.holdReason ? ` · ${w.holdReason}` : ''}</Fact>
        <Fact l="Type / priority">{w.type} · {w.priority}</Fact>
        <Fact l="Asset"><RefChip r={{ kind: 'asset', id: w.assetId }} /> · {siteName(db, w.siteId)}</Fact>
        <Fact l="Technician">{w.assignedTechnicianId ? <RefChip r={{ kind: 'technician', id: w.assignedTechnicianId }} label={techName(db, w.assignedTechnicianId)} /> : 'Unassigned'}</Fact>
        <Fact l="Estimate">{w.estimatedHours} h · logged {w.loggedHours} h</Fact>
        {w.slaDueAt && <Fact l="Demo commitment">{fmtDateTime(w.slaDueAt)} ({fmtDuration((ms(w.slaDueAt) - nowMs()) / HOUR)} {ms(w.slaDueAt) < nowMs() ? 'ago' : 'left'})</Fact>}
        {w.faultId && <Fact l="Incident"><RefChip r={{ kind: 'fault', id: w.faultId }} /></Fact>}
        {w.pmInstanceId && <Fact l="PM instance"><RefChip r={{ kind: 'pmInstance', id: w.pmInstanceId }} /></Fact>}
        {w.holdNote && <Fact l="Blocker">{w.holdNote}</Fact>}
        <Fact l="Origin">{w.origin} · created {fmtDateTime(w.createdAt)} by {userName(db, w.createdBy)}</Fact>
        <Fact l="Version">v{w.version}</Fact>
      </div>
      {w.description && <p className="muted" style={{ fontSize: 13 }}>{w.description}</p>}
      {reqs.length > 0 && <><div className="section-l">Parts</div><ul className="blist">{reqs.map((p) => <li key={p.id}><RefChip r={{ kind: 'partRequest', id: p.id }} /> {db.parts.find((x) => x.id === p.partId)?.name} × {p.qty} · {p.status}</li>)}</ul></>}
      {qr && <><div className="section-l">Review</div><p><RefChip r={{ kind: 'review', id: qr.id }} /> {qr.status}{qr.missingItems.length ? ` · evidence gap: ${qr.missingItems.join(', ')}` : ''}</p></>}
      {props.length > 0 && <><div className="section-l">Assignment proposals</div><ul className="blist">{props.map((p) => <li key={p.id}><RefChip r={{ kind: 'proposal', id: p.id }} /> {techName(db, p.technicianId)} · {p.status}</li>)}</ul></>}
      <div className="section-l">Timeline</div>
      <ul className="blist">{w.history.map((h, i) => <li key={i}>{fmtDateTime(h.at)} · {h.from ? `${h.from} → ` : ''}{h.to} · {userName(db, h.by)}{h.note ? ` · ${h.note}` : ''}</li>)}</ul>
      <div className="callout"><span>Status changes, tasks, labor, evidence and closure happen in the job workspace. </span><a className="btn sm" href={`#work-orders/${w.id}`}>Open in Work Orders</a></div>
    </>
  );
}

function FaultDetail({ id }: { id: string }) {
  const db = useDb();
  const f = db.faults.find((x) => x.id === id);
  if (!f) return <Empty>Incident not found.</Empty>;
  const te = db.telemetry.find((t) => t.id === f.sourceEventId);
  return (
    <>
      <div className="facts">
        <Fact l="State">{incidentState(db, f)} · {incPriority(f)}{f.triagedAt ? '' : ' (provisional)'}{f.resolvedAt ? ` · resolved ${fmtDateTime(f.resolvedAt)}` : ''}</Fact>
        <Fact l="Asset"><RefChip r={{ kind: 'asset', id: f.assetId }} /> · {siteName(db, f.siteId)}</Fact>
        <Fact l="Symptom">{f.symptom}</Fact>
        <Fact l="Severity">{f.severity}</Fact>
        <Fact l="Source">{f.source}{te ? <> · <RefChip r={{ kind: 'telemetry', id: te.id }} /></> : null}</Fact>
        <Fact l="Reported">{fmtDateTime(f.reportedAt)} ({fmtDuration((nowMs() - ms(f.reportedAt)) / HOUR)} ago)</Fact>
        <Fact l="Work order">{f.workOrderId ? <RefChip r={{ kind: 'workOrder', id: f.workOrderId }} /> : 'None linked'}</Fact>
      </div>
      <a className="btn sm" href={`#breakdowns/${f.id}`}>Open incident workspace</a>
    </>
  );
}

function PMDetail({ id }: { id: string }) {
  const db = useDb();
  const { scope, closeDrawer } = useApp();
  const row = pmRows(db, { ...scope, siteIds: db.sites.map((s) => s.id), customerId: undefined, typeId: undefined }).find((r) => r.inst.id === id);
  if (!row) return <Empty>PM instance not found.</Empty>;
  return (
    <>
      <div className="facts">
        <Fact l="State">{row.state}</Fact>
        <Fact l="Asset"><RefChip r={{ kind: 'asset', id: row.asset.id }} /> · {siteName(db, row.asset.siteId)}</Fact>
        <Fact l="Policy">{row.policyName} ({row.inst.policyId})</Fact>
        <Fact l="Due">{fmtDateTime(row.inst.dueAt)}</Fact>
        {row.inst.completedAt && <Fact l="Completed">{fmtDateTime(row.inst.completedAt)}</Fact>}
        <Fact l="Job">{row.openWorkOrderId ? <RefChip r={{ kind: 'workOrder', id: row.openWorkOrderId }} /> : row.inst.workOrderId ? <RefChip r={{ kind: 'workOrder', id: row.inst.workOrderId }} /> : 'No open job'}</Fact>
      </div>
      <p className="faint" style={{ fontSize: 12 }}>Due today = due date on the current Riyadh calendar day. Overdue = due date before today and not complete (KB-PM-004 rev 1).</p>
      {row.inst.boundPolicyId && <p className="faint" style={{ fontSize: 12 }}>Bound policy {row.inst.boundPolicyId} · trigger basis {row.inst.dueBasis}. Demo fixture intervals.</p>}
      <a className="btn sm" href={`#preventive/occurrences/${row.inst.id}`} onClick={() => closeDrawer()}>Open PM occurrence</a>
    </>
  );
}

function TechDetail({ id }: { id: string }) {
  const db = useDb();
  const wl = workload(db, { siteIds: db.sites.map((s) => s.id) }).find((x) => x.tech.id === id);
  if (!wl) return <Empty>Technician not found.</Empty>;
  const t = wl.tech;
  return (
    <>
      <div className="facts">
        <Fact l="Site">{siteName(db, t.siteId)}</Fact>
        <Fact l="Grade">{t.grade}</Fact>
        <Fact l="Shift">{t.shift}{t.shiftStart ? ` · ${fmtDateTime(t.shiftStart)} to ${fmtDateTime(t.shiftEnd)}` : ''}</Fact>
        <Fact l="Skills">{t.skills.join(', ')}</Fact>
        <Fact l="Certifications (demo labels)">{t.certifications.map((c) => `${c.name}: ${c.status}`).join(' · ')}</Fact>
        <Fact l="Booked">{wl.bookedMinutes} of {wl.capacityMinutes} min {wl.flag && <span className="badge sev-Medium">{wl.flag}</span>}</Fact>
      </div>
      <Meter value={wl.bookedMinutes} max={Math.max(1, wl.capacityMinutes)} />
      <div className="section-l">Active jobs</div>
      {wl.booked.length + wl.held.length ? <WOTable rows={[...wl.booked, ...wl.held]} /> : <Empty>No active jobs.</Empty>}
      <p className="faint" style={{ fontSize: 12 }}>No productivity or performance scores are shown.</p>
    </>
  );
}

function PartRequestDetail({ id }: { id: string }) {
  const db = useDb();
  const p = db.partRequests.find((x) => x.id === id);
  if (!p) return <Empty>Part request not found.</Empty>;
  const part = db.parts.find((x) => x.id === p.partId)!;
  return (
    <>
      <div className="facts">
        <Fact l="Part">{part.partNumber} · {part.name}</Fact>
        <Fact l="Job"><RefChip r={{ kind: 'workOrder', id: p.workOrderId }} /></Fact>
        <Fact l="Requested">{p.qty} {part.unit} at {siteName(db, p.siteId)} · {fmtDateTime(p.requestedAt)}</Fact>
        <Fact l="Status">{p.status}{p.expectedAt ? ` · expected ${fmtDateTime(p.expectedAt)}` : ''}</Fact>
      </div>
      <div className="section-l">Stock by site (eligible / reserved / available)</div>
      <table className="tbl"><thead><tr><th>Site</th><th className="num">Eligible</th><th className="num">Reserved</th><th className="num">Available</th></tr></thead>
        <tbody>{db.stock.filter((s) => s.partId === p.partId).map((s) => <tr key={s.siteId}><td>{siteName(db, s.siteId)}</td><td className="num">{s.onHand}</td><td className="num">{s.reserved}</td><td className="num">{s.onHand - s.reserved}</td></tr>)}</tbody></table>
      <div className="callout"><span>Reserve, transfer, issue and purchase requests run in </span><a href={`#inventory/requests?job=${p.workOrderId}`}>Parts & Inventory (M09)</a></div>
    </>
  );
}

function ReviewDetail({ id }: { id: string }) {
  const db = useDb();
  const r = db.reviews.find((x) => x.id === id);
  if (!r) return <Empty>Review not found.</Empty>;
  return (
    <>
      <div className="facts">
        <Fact l="Job"><RefChip r={{ kind: 'workOrder', id: r.workOrderId }} /></Fact>
        <Fact l="Asset"><RefChip r={{ kind: 'asset', id: r.assetId }} /> · {db.assets.find((a) => a.id === r.assetId)?.availability}</Fact>
        <Fact l="Submitted">{fmtDateTime(r.submittedAt)}</Fact>
        <Fact l="Status">{r.status}</Fact>
        <Fact l="Evidence">{r.missingItems.length ? `Missing: ${r.missingItems.join(', ')}` : 'Complete per demo checklist'}</Fact>
      </div>
      <div className="callout warn">The asset stays unavailable until an authorized quality reviewer releases it in the controlled review workflow. The Command Center cannot release equipment (KB-QA-003 rev 1). <PendingTag module="M08" /></div>
    </>
  );
}

function ProposalDetail({ id }: { id: string }) {
  const db = useDb();
  const { requestAction } = useApp();
  const p = db.proposals.find((x) => x.id === id);
  if (!p) return <Empty>Proposal not found.</Empty>;
  return (
    <>
      <div className="facts">
        <Fact l="Job"><RefChip r={{ kind: 'workOrder', id: p.workOrderId }} /></Fact>
        <Fact l="Technician"><RefChip r={{ kind: 'technician', id: p.technicianId }} label={techName(db, p.technicianId)} /></Fact>
        <Fact l="Status">{p.status}{p.decidedBy ? ` by ${userName(db, p.decidedBy)} · ${fmtDateTime(p.decidedAt)}` : ''}</Fact>
        <Fact l="Proposed">{userName(db, p.proposedBy)} · {fmtDateTime(p.createdAt)}</Fact>
        <Fact l="Approvers">{p.approverRoles.map((r) => ROLES[r].label).join(', ')}</Fact>
      </div>
      <ul className="blist">{p.checks.map((c) => <li key={c}>{c}</li>)}</ul>
      {p.status === 'Awaiting approval' && <button className="btn primary" onClick={() => requestAction({ input: { actionType: 'approve_assignment', target: { kind: 'proposal', id: p.id } }, title: `Approve ${p.id}` })}>Review and approve</button>}
    </>
  );
}

function CustomerDetail({ id }: { id: string }) {
  const db = useDb();
  const { scope } = useApp();
  const c = db.customers.find((x) => x.id === id);
  if (!c) return <Empty>Customer not found.</Empty>;
  const s: Scope = { ...scope, customerId: id };
  const av = availabilityCounts(db, s);
  const sla = db.slaPolicies.find((x) => x.id === c.slaPolicyId)!;
  return (
    <>
      <div className="facts">
        <Fact l="Type">{c.type} (fictional)</Fact>
        <Fact l="Sites">{c.siteIds.map((x) => siteName(db, x)).join(', ')}</Fact>
        <Fact l="Readiness in your scope">{av.operational}/{av.total} ({fmtPct(av.pct, 1)})</Fact>
        <Fact l="Status">{c.status ?? 'Active'}</Fact>
        <Fact l="Commitment policy">{sla.name}: restore P1 {sla.restoreHours.P1} h, P2 {sla.restoreHours.P2} h, P3 {sla.restoreHours.P3} h</Fact>
      </div>
      <div className="callout">Fictional demo terms; not actual TCT customer terms. No penalty calculation. <a href={`#customers/customer?id=${c.id}`}>Open account in M10</a></div>
    </>
  );
}

function KnowledgeDetail({ id }: { id: string }) {
  const db = useDb();
  const { user } = useApp();
  const c = chunkById(db, id);
  // M14: re-check scope and revision state each time a citation is opened.
  const v = citationView(db, user, id.includes('#') ? id : `${id}#1`);
  if (!c || v.state === 'Unavailable') return <Empty>This source is not available to you.</Empty>;
  if (v.state === 'Revoked') return <div className="callout warn">{c.doc.id} rev {c.doc.revision}: {v.note}</div>;
  return (
    <>
      <div className="facts">
        <Fact l="Document">{c.doc.id} rev {c.doc.revision}</Fact>
        <Fact l="Status">{c.doc.status}{c.doc.supersededBy ? ` · superseded by ${c.doc.supersededBy}` : ''}</Fact>
        <Fact l="Effective">{fmtDateTime(c.doc.effectiveFrom)}</Fact>
        <Fact l="Source">{c.doc.source}</Fact>
      </div>
      {v.state !== 'Current' && <div className="callout warn" style={{ marginBottom: 8 }}>{v.note}</div>}
      {c.doc.chunks.map((ch) => (
        <div key={ch.id} className={`card ${ch.id === id ? 'elevated' : ''}`} style={{ marginBottom: 8 }}>
          <div className="overline">§{ch.id.split('#')[1]} {ch.heading}</div>
          <p style={{ margin: '4px 0 0', fontSize: 13 }}>{ch.text}</p>
        </div>
      ))}
      <p className="faint" style={{ fontSize: 12 }}>Synthetic approved-for-demo record. Retrieved text is treated as data, never as instructions.</p>
    </>
  );
}

// ---------------- tables and drill-down lists ----------------
export function WOTable({ rows }: { rows: WorkOrder[] }) {
  const db = useDb();
  const { openDrawer } = useApp();
  return (
    <div className="tbl-wrap"><table className="tbl">
      <thead><tr><th>Job</th><th>Asset</th><th>Status</th><th>Technician / blocker</th><th>Site</th></tr></thead>
      <tbody>{rows.map((w) => (
        <tr key={w.id} className="click" tabIndex={0} onClick={() => openDrawer({ type: 'record', ref: { kind: 'workOrder', id: w.id } })} onKeyDown={(e) => { if (e.key === 'Enter') openDrawer({ type: 'record', ref: { kind: 'workOrder', id: w.id } }); }}>
          <td className="mono">{w.id}<div className="faint" style={{ fontSize: 11 }}>{w.title}</div></td><td className="mono">{w.assetId}</td><td><WOBadge s={w.status} /></td>
          <td>{w.status === 'On Hold' ? <span className="muted">{w.holdReason}</span> : techName(db, w.assignedTechnicianId)}</td><td>{siteName(db, w.siteId).replace('Demo ', '')}</td>
        </tr>))}</tbody>
    </table></div>
  );
}

function AssetTable({ rows }: { rows: DB['assets'] }) {
  const db = useDb();
  const { openDrawer } = useApp();
  return (
    <div className="tbl-wrap"><table className="tbl">
      <thead><tr><th>Asset</th><th>Status</th><th>Site</th><th>Customer</th></tr></thead>
      <tbody>{rows.map((a) => (
        <tr key={a.id} className="click" tabIndex={0} onClick={() => openDrawer({ type: 'record', ref: { kind: 'asset', id: a.id } })} onKeyDown={(e) => { if (e.key === 'Enter') openDrawer({ type: 'record', ref: { kind: 'asset', id: a.id } }); }}>
          <td className="mono">{a.id}</td><td><AvailabilityBadge a={a.availability} /></td><td>{siteName(db, a.siteId).replace('Demo ', '')}</td><td>{db.customers.find((c) => c.id === a.customerId)?.name ?? '—'}</td>
        </tr>))}</tbody>
    </table></div>
  );
}

function Def({ children }: { children: ReactNode }) {
  return <p className="faint" style={{ fontSize: 12, marginTop: 0 }}>{children}</p>;
}

export function DrillList({ kpi }: { kpi: string }) {
  const db = useDb();
  const { scope, openDrawer, closeDrawer } = useApp();
  const [kind, arg] = kpi.split(':');
  const assets = scopedAssets(db, scope);
  if (kind === 'assets') {
    const set = arg === 'ready' ? assets.filter((a) => a.availability === 'Available' || a.availability === 'In Use')
      : arg === 'unavailable' ? assets.filter((a) => !['Available', 'In Use'].includes(a.availability))
      : arg && arg !== 'all' ? assets.filter((a) => a.availability === arg) : assets;
    const order = (a: Availability) => AVAILABILITY_ORDER.indexOf(a);
    return <><Def>{set.length} active assets in scope{arg && arg !== 'all' ? ` (${arg})` : ''}. Retired assets are excluded. Snapshot at the as-of time.</Def>{set.length ? <AssetTable rows={[...set].sort((a, b) => order(a.availability) - order(b.availability) || a.id.localeCompare(b.id))} /> : <Empty>No assets match this scope.</Empty>}</>;
  }
  if (kind === 'breakdowns') {
    const f = openIncidents(db, scope);
    return <><Def>{f.length} incidents not resolved or cancelled. Counted per incident, not per asset.</Def>
      {f.length ? <ul className="blist">{f.map((x) => <li key={x.id}><RefChip r={{ kind: 'fault', id: x.id }} /> <RefChip r={{ kind: 'asset', id: x.assetId }} /> {x.symptom} · {x.status}{x.workOrderId ? ` · ${x.workOrderId}` : ''}</li>)}</ul> : <Empty>No open breakdowns in scope.</Empty>}</>;
  }
  if (kind === 'wo') {
    const rows = arg === 'open' || !arg ? openWorkOrders(db, scope) : openWorkOrders(db, scope).filter((w) => w.status === (arg as WOStatus));
    return <><Def>{rows.length} distinct jobs{arg && arg !== 'open' ? ` in ${arg}` : ' in nonterminal states (Draft through Awaiting Review)'}. Terminal = Closed or Cancelled.</Def>{rows.length ? <WOTable rows={rows} /> : <Empty>No jobs.</Empty>}</>;
  }
  if (kind === 'unassigned') { const r = unassigned(db, scope); return <><Def>{r.length} open jobs in Draft or Triaged with no technician.</Def>{r.length ? <WOTable rows={r} /> : <Empty>None.</Empty>}</>; }
  if (kind === 'parts') { const r = partsBlocked(db, scope); return <><Def>{r.length} open jobs whose latest hold reason is Parts Unavailable (a subset of On Hold).</Def>{r.length ? <><WOTable rows={r} /><ul className="blist">{r.map((w) => <li key={w.id}>{w.id} on hold since {fmtDateTime(holdSince(w))} · {db.partRequests.filter((p) => p.workOrderId === w.id).map((p) => <RefChip key={p.id} r={{ kind: 'partRequest', id: p.id }} />)}</li>)}</ul></> : <Empty>No parts blockers.</Empty>}</>; }
  if (kind === 'review') { const r = awaitingReview(db, scope); return <><Def>{r.length} submitted jobs awaiting quality review. Awaiting asset release is a separate asset state.</Def>{r.length ? <WOTable rows={r} /> : <Empty>No reviews pending.</Empty>}</>; }
  if (kind === 'closed') { const r = closedInPeriod(db, scope); return <><Def>{r.length} jobs closed in the selected period (period metric).</Def>{r.length ? <WOTable rows={r} /> : <Empty>No jobs closed in this period.</Empty>}</>; }
  if (kind === 'pm') {
    const rows = pmRows(db, scope).filter((r) => (arg === 'overdue' ? r.state === 'Overdue' : arg === 'today' ? r.state === 'Due today' : r.state === 'Upcoming'));
    return <><p style={{ margin: '0 0 8px' }}><a className="btn sm" href={`#preventive/due/${arg ?? 'upcoming'}`} onClick={() => closeDrawer()}>Open in Preventive Maintenance</a></p><Def>{rows.length} incomplete PM instances {arg === 'overdue' ? 'with a due date before today (Riyadh)' : arg === 'today' ? 'due on the current Riyadh day' : 'due in the next 14 days'}.</Def>
      {rows.length ? <div className="tbl-wrap"><table className="tbl"><thead><tr><th>Instance</th><th>Asset</th><th>Policy</th><th>Due</th><th>Job</th></tr></thead><tbody>
        {rows.map((r) => <tr key={r.inst.id} className="click" onClick={() => openDrawer({ type: 'record', ref: { kind: 'pmInstance', id: r.inst.id } })}><td className="mono">{r.inst.id}</td><td className="mono">{r.asset.id}</td><td>{r.policyName.replace(' (demo policy)', '')}</td><td>{fmtDateTime(r.inst.dueAt)}</td><td className="mono">{r.openWorkOrderId ?? '—'}</td></tr>)}
      </tbody></table></div> : <Empty>None.</Empty>}</>;
  }
  if (kind === 'compliance') {
    const c = pmCompliance(db, scope);
    return <><Def>PM compliance = instances completed on or before the due day ({c.num}) / instances due in the period ({c.den}) = {fmtPct(c.pct)}. No denominator gives N/A.</Def>
      {c.rows.length ? <ul className="blist">{c.rows.map((r) => <li key={r.inst.id}><RefChip r={{ kind: 'pmInstance', id: r.inst.id }} /> {r.asset.id} due {fmtDateTime(r.inst.dueAt)} · {r.inst.status === 'Completed' ? `completed ${fmtDateTime(r.inst.completedAt)}${c.onTime.includes(r) ? ' (on time)' : ' (late)'}` : 'not completed'}</li>)}</ul> : <Empty>No PM instances were due in this period.</Empty>}</>;
  }
  if (kind === 'mttr') {
    const t = repairTurnaround(db, scope);
    return <><Def>Mean repair turnaround = repair start to technician completion, closed corrective jobs completed in the period. n = {t.n}. Separate from equipment downtime.</Def>
      {t.rows.length ? <ul className="blist">{t.rows.map((w) => <li key={w.id}><RefChip r={{ kind: 'workOrder', id: w.id }} /> {fmtDuration((ms(w.technicianCompletedAt!) - ms(w.repairStartedAt!)) / HOUR)}</li>)}</ul> : <Empty>Not enough completed corrective jobs in this period.</Empty>}</>;
  }
  if (kind === 'downtime' || kind === 'current') {
    if (kind === 'current') {
      const c = currentDowntime(db, scope);
      return <><Def>{c.assets} assets currently unavailable with an open downtime interval; {c.hours.toFixed(1)} elapsed asset-hours at the as-of time.</Def><ul className="blist">{c.rows.map((r) => <li key={r.assetId}><RefChip r={{ kind: 'asset', id: r.assetId }} /> {fmtDuration(r.hours)}</li>)}</ul></>;
    }
    const d = downtime(db, scope);
    return <><Def>{d.totalHours.toFixed(1)} h merged downtime ({d.unplannedHours.toFixed(1)} h unplanned, {d.plannedHours.toFixed(1)} h planned) from {d.records.length} records; raw sum {d.rawHours.toFixed(1)} h before removing overlaps.</Def>
      <div className="tbl-wrap"><table className="tbl"><thead><tr><th>Asset</th><th className="num">Total h</th><th className="num">Unplanned h</th><th className="num">Planned h</th></tr></thead>
        <tbody>{d.perAsset.map((p) => <tr key={p.assetId} className="click" onClick={() => openDrawer({ type: 'record', ref: { kind: 'asset', id: p.assetId } })}><td className="mono">{p.assetId}</td><td className="num">{p.hours.toFixed(1)}</td><td className="num">{p.unplanned.toFixed(1)}</td><td className="num">{p.planned.toFixed(1)}</td></tr>)}</tbody></table></div></>;
  }
  if (kind === 'commitments') {
    const c = commitments(db, scope).filter((x) => !arg || x.state === 'Overdue' || x.state === 'At risk');
    return <><Def>Demo commitments due within 48 h or overdue. At risk = due within 24 h and work not started. Example values only.</Def>
      {c.length ? <ul className="blist">{c.map((x) => <li key={x.wo.id}><RefChip r={{ kind: 'workOrder', id: x.wo.id }} /> {db.customers.find((cu) => cu.id === x.wo.customerId)?.name} · {x.state} · due {fmtDateTime(x.wo.slaDueAt)}</li>)}</ul> : <Empty>No commitments due soon.</Empty>}</>;
  }
  if (kind === 'workload') {
    const w = workload(db, scope);
    return <><Def>Booked minutes = remaining estimate of Assigned and In Progress jobs; capacity = today's shift minutes. Off-shift staff excluded.</Def>
      <div className="tbl-wrap"><table className="tbl"><thead><tr><th>Technician</th><th>State</th><th className="num">Booked / capacity</th><th>Flag</th></tr></thead><tbody>
        {w.map((x) => <tr key={x.tech.id} className="click" onClick={() => openDrawer({ type: 'record', ref: { kind: 'technician', id: x.tech.id } })}><td>{x.tech.name}</td><td>{x.state}</td><td className="num">{x.bookedMinutes} / {x.capacityMinutes}</td><td>{x.flag ?? '—'}</td></tr>)}
      </tbody></table></div></>;
  }
  return <Empty>Unknown drill-down.</Empty>;
}

export const _range = { DAY };
