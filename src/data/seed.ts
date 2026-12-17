/**
 * Deterministic synthetic seed — M01 initial snapshot (M01 requirements §12).
 * ALL records are fictional demonstration data. Times are relative to the fixed
 * demo clock, 16 Dec 2026 08:00 AM Asia/Riyadh.
 *
 * Snapshot invariants (verified by tests):
 *  Site A 12/2/1/2/1 = 18 · Site B 10/2/1/0/1 = 14 · Site C 5/1/1/1/0 = 8 · total 27/5/3/3/2 = 40 active
 *  (Available / In Use / Breakdown / Maintenance / Awaiting Authorized Release). One retired asset is excluded.
 *  32 work orders: Draft 5, Triaged 4, Assigned 5, In Progress 6, On Hold 3 (2 Parts Unavailable), Awaiting Review 2, Closed 6, Cancelled 1.
 *  3 unresolved incidents on the 3 Breakdown assets; GPU-024 has 3 similar incidents in 60 days including the current one.
 *  PM: 4 due today, 2 overdue, 5 upcoming (next 14 days). Roster: 7 on shift with booked jobs, 3 on shift available, 2 off shift.
 */
import { DAY, DEMO_EPOCH_MS, HOUR, rel } from '../domain/clock';
import { assetExtras, extendWithM02, PASSIVE, UNMAPPED_POWERED } from './seed-equipment';
import { extendWithM03 } from './seed-incidents';
import { extendWithM04 } from './seed-pm';
import { extendWithM05 } from './seed-workorders';
import { extendWithM06 } from './seed-planning';
import { extendWithM07 } from './seed-mobile';
import { extendWithM08 } from './seed-quality';
import { extendWithM09 } from './seed-inventory';
import { extendWithM10 } from './seed-customers';
import { extendWithM11 } from './seed-portal';
import { extendWithM12 } from './seed-rental';
import { extendWithM13 } from './seed-reporting';
import { extendWithM14 } from './seed-knowledge';
import { extendWithM15 } from './seed-intelligence';
import { extendWithM16 } from './seed-automation';
import { extendWithM17 } from './seed-integrations';
import { extendWithM18 } from './seed-admin';
import type {
  Asset, Availability, AutomationRule, AutomationRun, Customer, DB, DowntimeEvent, EquipmentTypeId, Fault, HoldReason, KnowledgeDoc, Notification, Part,
  PartRequest, PMInstance, PMPolicy, PMSchedule, Priority, QualityReview, ServiceRecord, SLAPolicy, Site, StockLevel, Technician, TelemetryEvent, User,
  WOStatus, WOType, WorkOrder,
} from '../domain/types';

export const SCHEMA_VERSION = 28;

const sites: Site[] = [
  { id: 'S-A', code: 'DSA', name: 'Demo Site A', region: 'Central region (fictional)', timezone: 'Asia/Riyadh', workshopName: 'Workshop A1' },
  { id: 'S-B', code: 'DSB', name: 'Demo Site B', region: 'Western region (fictional)', timezone: 'Asia/Riyadh', workshopName: 'Workshop B1' },
  { id: 'S-C', code: 'DSC', name: 'Demo Site C', region: 'Eastern region (fictional)', timezone: 'Asia/Riyadh', workshopName: 'Workshop C1' },
];

const slaPolicies: SLAPolicy[] = [
  { id: 'SLA-STD', name: 'Standard (demo example values)', exampleOnly: true, responseHours: { P1: 1, P2: 4, P3: 24, P4: 48 }, restoreHours: { P1: 8, P2: 36, P3: 96, P4: 120 } },
  { id: 'SLA-PRI', name: 'Priority (demo example values)', exampleOnly: true, responseHours: { P1: 0.5, P2: 2, P3: 12, P4: 24 }, restoreHours: { P1: 6, P2: 24, P3: 72, P4: 120 } },
];

const customers: Customer[] = [
  { id: 'C-01', name: 'Falcon Regional Air', type: 'Airline', siteIds: ['S-A', 'S-B'], slaPolicyId: 'SLA-PRI', contactRole: 'Station operations desk' },
  { id: 'C-02', name: 'Desert Cargo Lines', type: 'Cargo operator', siteIds: ['S-A', 'S-C'], slaPolicyId: 'SLA-PRI', contactRole: 'Cargo ramp manager' },
  { id: 'C-03', name: 'Oasis Ground Handling', type: 'Ground handler', siteIds: ['S-A', 'S-B', 'S-C'], slaPolicyId: 'SLA-STD', contactRole: 'Equipment coordinator' },
  { id: 'C-04', name: 'Crescent Charter', type: 'Charter operator', siteIds: ['S-B'], slaPolicyId: 'SLA-STD', contactRole: 'Duty manager' },
];

const equipmentTypes = [
  { id: 'GPU' as const, name: 'Ground power unit', meterUnit: 'h' as const },
  { id: 'BTT' as const, name: 'Baggage tractor', meterUnit: 'h' as const },
  { id: 'BLT' as const, name: 'Belt loader', meterUnit: 'h' as const },
  { id: 'PBT' as const, name: 'Aircraft pushback tractor', meterUnit: 'h' as const },
  { id: 'PST' as const, name: 'Passenger steps', meterUnit: 'h' as const },
  { id: 'ACU' as const, name: 'Air conditioning unit', meterUnit: 'h' as const },
];

const MODELS: Record<EquipmentTypeId, { mfr: string; model: string; baseHours: number }> = {
  GPU: { mfr: 'Demo OEM Alpha', model: 'GPU-90 (placeholder)', baseHours: 6200 },
  BTT: { mfr: 'Demo OEM Bravo', model: 'BT-25E (placeholder)', baseHours: 8400 },
  BLT: { mfr: 'Demo OEM Charlie', model: 'BL-8 (placeholder)', baseHours: 5100 },
  PBT: { mfr: 'Demo OEM Delta', model: 'PB-120 (placeholder)', baseHours: 7300 },
  PST: { mfr: 'Demo OEM Echo', model: 'PS-40 (placeholder)', baseHours: 3900 },
  ACU: { mfr: 'Demo OEM Foxtrot', model: 'AC-60 (placeholder)', baseHours: 4600 },
  DLY: { mfr: 'Demo OEM Golf', model: 'DL-4 baggage dolly (placeholder)', baseHours: 0 },
};

type AssetSpec = [id: string, site: string, avail: Availability, customer?: string];
const A: AssetSpec[] = [
  // Demo Site A — 12 Available, 2 In Use, 1 Breakdown, 2 Maintenance, 1 Awaiting release = 18
  ['GPU-018', 'S-A', 'Available', 'C-01'], ['GPU-019', 'S-A', 'Maintenance', 'C-03'], ['GPU-023', 'S-A', 'Available', 'C-03'], ['GPU-024', 'S-A', 'Breakdown', 'C-01'],
  ['GPU-027', 'S-A', 'Available'], ['BTT-101', 'S-A', 'In Use', 'C-03'], ['BTT-102', 'S-A', 'Available', 'C-01'], ['BTT-106', 'S-A', 'Available', 'C-02'],
  ['BTT-107', 'S-A', 'Available', 'C-02'], ['BLT-201', 'S-A', 'Maintenance', 'C-03'], ['BLT-205', 'S-A', 'Awaiting Authorized Release', 'C-03'], ['BLT-208', 'S-A', 'Available', 'C-03'],
  ['PST-301', 'S-A', 'In Use', 'C-01'], ['PBT-401', 'S-A', 'Available', 'C-02'], ['PBT-404', 'S-A', 'Available', 'C-03'], ['PBT-406', 'S-A', 'Available'],
  ['ACU-501', 'S-A', 'Available', 'C-01'], ['ACU-502', 'S-A', 'Available'],
  // Demo Site B — 10 / 2 / 1 / 0 / 1 = 14
  ['GPU-020', 'S-B', 'Available'], ['GPU-021', 'S-B', 'Breakdown', 'C-04'], ['GPU-025', 'S-B', 'In Use', 'C-01'], ['BTT-103', 'S-B', 'Available', 'C-03'],
  ['BTT-104', 'S-B', 'Available', 'C-01'], ['BTT-108', 'S-B', 'In Use', 'C-04'], ['BLT-202', 'S-B', 'Available', 'C-03'], ['BLT-203', 'S-B', 'Available', 'C-01'],
  ['BLT-206', 'S-B', 'Awaiting Authorized Release', 'C-04'], ['PST-302', 'S-B', 'Available', 'C-01'], ['PST-305', 'S-B', 'Available'], ['PBT-402', 'S-B', 'Available', 'C-01'],
  ['ACU-503', 'S-B', 'Available', 'C-04'], ['ACU-504', 'S-B', 'Available', 'C-03'],
  // Demo Site C — 5 / 1 / 1 / 1 / 0 = 8
  ['GPU-022', 'S-C', 'Available', 'C-02'], ['GPU-026', 'S-C', 'Maintenance', 'C-03'], ['BTT-105', 'S-C', 'Available', 'C-02'], ['BTT-109', 'S-C', 'In Use', 'C-03'],
  ['BLT-204', 'S-C', 'Breakdown', 'C-02'], ['BLT-207', 'S-C', 'Available', 'C-03'], ['PST-303', 'S-C', 'Available'], ['ACU-505', 'S-C', 'Available', 'C-02'],
];
const RETIRED: AssetSpec = ['PST-306', 'S-B', 'Maintenance'];

// Open downtime starts (hours) for every non-operational asset.
const DOWN_SINCE: Record<string, number> = { 'GPU-024': -3, 'GPU-021': -10, 'BLT-204': -14, 'GPU-019': -26, 'BLT-201': -30, 'GPU-026': -20, 'BLT-205': -40, 'BLT-206': -28 };
// Telemetry older than the 24 h freshness threshold.
const STALE: Record<string, number> = { 'PST-303': -41, 'BLT-207': -29, 'ACU-505': -52 };

function buildAssets(): Asset[] {
  const DRAFT: AssetSpec = ['GPU-030', 'S-A', 'Awaiting Authorized Release'];
  return [...A, RETIRED, DRAFT].map(([id, siteId, availability, customerId], i) => {
    const typeId = id.slice(0, 3) as EquipmentTypeId;
    const m = MODELS[typeId];
    const ownership: Asset['ownership'] = !customerId ? 'Rental pool' : i % 5 === 0 ? 'Customer owned' : i % 3 === 0 ? 'TCT owned' : 'Leased to customer';
    const passive = PASSIVE.has(id);
    const draft = id === DRAFT[0];
    const year = draft ? 2026 : 2016 + (i % 9);
    const base = {
      id, typeId, manufacturer: passive ? 'Demo OEM Echo' : m.mfr, model: passive ? 'PS-20T towable (placeholder)' : m.model,
      serial: draft ? 'DEMO-GPU-2210' : `DEMO-${typeId}-${String(1000 + i * 37)}`,
      year, siteId, customerId, ownership, rentalRef: id === 'GPU-025' ? 'RNT-0012' : id === 'BTT-108' ? 'RNT-0014' : undefined,
      lifecycle: (id === RETIRED[0] ? 'Retired' : draft ? 'Registration Draft' : 'Active') as Asset['lifecycle'], availability,
      availabilitySince: draft ? rel(-20) : rel(DOWN_SINCE[id] ?? -(12 + (i % 7) * 9)), version: 1,
      meterHours: passive || draft ? null : m.baseHours + ((i * 613) % 2900),
      meterReadAt: passive || draft ? null : id === UNMAPPED_POWERED ? rel(-30) : rel(STALE[id] ?? -(0.2 + (i % 5) * 0.3)),
      telemetrySourceId: passive || draft || id === UNMAPPED_POWERED ? undefined : `FGW-${siteId.slice(2)}-${4100 + i * 3}`,
    };
    const cust = customers.find((c) => c.id === customerId)?.name;
    return {
      ...base, ...assetExtras(base, i, cust),
      ...(draft ? { registrationNote: 'Registered from delivery paperwork; awaiting commissioning checks and activation by a Maintenance Manager.', createdBy: 'U-SUP-A', tags: ['New delivery'] } : {}),
    };
  });
}

function tech(id: string, name: string, siteId: string, grade: Technician['grade'], skills: EquipmentTypeId[], shift: Technician['shift']): Technician {
  return {
    id, name, siteId, grade, skills, shift, shiftHoursToday: shift === 'On shift' ? 8 : 0,
    shiftStart: shift === 'On shift' ? rel(-2) : undefined, shiftEnd: shift === 'On shift' ? rel(8) : undefined,
    certifications: [
      { name: 'Airside driving permit (demo label)', status: 'Valid', expiresAt: rel(200 * 24) },
      { name: 'GSE electrical safety (demo label)', status: 'Valid', expiresAt: rel(320 * 24) },
    ],
  };
}
function buildTechnicians(): Technician[] {
  const t = [
    tech('T-01', 'Omar Haddad', 'S-A', 'Lead Technician', ['GPU', 'BTT', 'PBT', 'ACU'], 'On shift'),
    tech('T-02', 'Khalid Rahman', 'S-A', 'Senior Technician', ['GPU', 'BLT', 'PST'], 'On shift'),
    tech('T-03', 'Yousef Nasser', 'S-A', 'Technician II', ['BTT', 'BLT'], 'On shift'),
    tech('T-04', 'Bilal Qureshi', 'S-A', 'Technician I', ['GPU', 'PST', 'ACU'], 'On shift'),
    tech('T-05', 'Rakan Al-Otaibi', 'S-A', 'Technician II', ['GPU', 'PBT', 'BTT'], 'Off shift'),
    tech('T-06', 'Ahmed Saleh', 'S-B', 'Senior Technician', ['GPU', 'BTT', 'BLT'], 'On shift'),
    tech('T-07', 'Imran Siddiqui', 'S-B', 'Technician II', ['PST', 'PBT', 'BLT'], 'On shift'),
    tech('T-08', 'Saeed Al-Ghamdi', 'S-B', 'Technician I', ['BTT', 'BLT', 'GPU'], 'On shift'),
    tech('T-09', 'Joseph Mathew', 'S-B', 'Technician II', ['GPU', 'PBT', 'ACU'], 'On shift'),
    tech('T-10', 'Hassan Farouk', 'S-C', 'Lead Technician', ['GPU', 'BTT', 'BLT', 'PST', 'PBT', 'ACU'], 'On shift'),
    tech('T-11', 'Nabil Karam', 'S-C', 'Technician II', ['GPU', 'BTT', 'BLT'], 'On shift'),
    tech('T-12', 'Majed Al-Shehri', 'S-C', 'Technician I', ['PST', 'PBT', 'ACU'], 'Off shift'),
  ];
  t[7].certifications[1] = { name: 'GSE electrical safety (demo label)', status: 'Expired', expiresAt: rel(-9 * 24) };
  t[8].certifications[0] = { name: 'Airside driving permit (demo label)', status: 'Expiring', expiresAt: rel(12 * 24) };
  return t;
}

const users: User[] = [
  { id: 'U-OPS', name: 'Sara Al-Qahtani', role: 'ops_manager', siteScope: 'all', title: 'Operations Manager' },
  { id: 'U-MM', name: 'Faisal Rahimi', role: 'maint_manager', siteScope: 'all', title: 'Maintenance Manager' },
  { id: 'U-SUP-A', name: 'Hani Barakat', role: 'supervisor', siteScope: ['S-A'], title: 'Maintenance Supervisor, Site A' },
  { id: 'U-SUP-B', name: 'Mohammed Idris', role: 'supervisor', siteScope: ['S-B'], title: 'Maintenance Supervisor, Site B' },
  { id: 'U-SUP-C', name: 'Layla Fares', role: 'supervisor', siteScope: ['S-C'], title: 'Maintenance Supervisor, Site C' },
  { id: 'U-PLN', name: 'Noura Saeed', role: 'planner', siteScope: 'all', title: 'Maintenance Planner' },
  { id: 'U-TEC', name: 'Yousef Nasser', role: 'technician', siteScope: ['S-A'], technicianId: 'T-03', title: 'Technician II, Site A' },
  { id: 'U-STK', name: 'Adel Mahmoud', role: 'storekeeper', siteScope: 'all', title: 'Stores & Procurement' },
  { id: 'U-QA', name: 'Reem Al-Harbi', role: 'quality', siteScope: 'all', title: 'Quality / Release Reviewer' },
  { id: 'U-CUS', name: 'Falcon Regional Air desk', role: 'customer', siteScope: ['S-A', 'S-B'], customerScope: 'C-01', title: 'Customer user (Falcon Regional Air)' },
  { id: 'U-ADM', name: 'Platform Admin', role: 'admin', siteScope: 'all', title: 'System Administrator' },
];

// ---------- Work orders (32) ----------
interface WOSpec {
  id: string; type: WOType; asset: string; pri: Priority; status: WOStatus; created: number; title: string;
  tech?: string; est: number; logged?: number; hold?: HoldReason; holdNote?: string; holdAt?: number; start?: number;
  closedAfter?: number; fault?: string; pm?: string; desc?: string; origin?: WorkOrder['origin']; cancel?: string; sched?: number;
}
const WO: WOSpec[] = [
  // Draft (5)
  { id: 'WO-001', type: 'Preventive', asset: 'ACU-502', pri: 'P3', status: 'Draft', created: -20, est: 4, pm: 'PMI-ACU-502-T', origin: 'Automation', title: 'ACU A-service (due today)' },
  { id: 'WO-002', type: 'Inspection', asset: 'BTT-107', pri: 'P4', status: 'Draft', created: -6, est: 1, title: 'Post-incident walkaround inspection' },
  { id: 'WO-003', type: 'Corrective', asset: 'PBT-404', pri: 'P3', status: 'Draft', created: -4, est: 2, title: 'Steering play reported by operator' },
  { id: 'WO-004', type: 'Preventive', asset: 'BLT-208', pri: 'P3', status: 'Draft', created: -10, est: 4, pm: 'PMI-BLT-208-U', origin: 'Automation', title: 'Belt loader A-service (upcoming)' },
  { id: 'WO-005', type: 'Inspection', asset: 'GPU-022', pri: 'P4', status: 'Draft', created: -2, est: 1.5, title: 'Quarterly electrical safety inspection' },
  // Triaged (4)
  { id: 'WO-006', type: 'Corrective', asset: 'GPU-025', pri: 'P3', status: 'Triaged', created: -7, est: 3, title: 'Intermittent 400 Hz output dropouts (operator report)' },
  { id: 'WO-007', type: 'Corrective', asset: 'BTT-102', pri: 'P4', status: 'Triaged', created: -12, est: 1, title: 'Seat belt warning lamp inoperative' },
  { id: 'WO-008', type: 'Corrective', asset: 'PST-305', pri: 'P3', status: 'Triaged', created: -30, est: 2, title: 'Canopy latch stiff' },
  { id: 'WO-014', type: 'Corrective', asset: 'BLT-204', pri: 'P2', status: 'Triaged', created: -14, est: 4, fault: 'F-103', title: 'Conveyor stopped under load' },
  // Assigned (5)
  { id: 'WO-009', type: 'Corrective', asset: 'GPU-021', pri: 'P2', status: 'Assigned', created: -10, est: 4, tech: 'T-09', fault: 'F-102', sched: 1, title: 'Output voltage out-of-tolerance alarm' },
  { id: 'WO-010', type: 'Preventive', asset: 'BLT-202', pri: 'P3', status: 'Assigned', created: -16, est: 4, tech: 'T-06', pm: 'PMI-BLT-202-U', sched: 3, title: 'Belt loader A-service (upcoming)' },
  { id: 'WO-011', type: 'Preventive', asset: 'BTT-106', pri: 'P3', status: 'Assigned', created: -18, est: 3, tech: 'T-03', pm: 'PMI-BTT-106-T', sched: 4, title: 'Tractor B-service (due today)' },
  { id: 'WO-012', type: 'Inspection', asset: 'PBT-401', pri: 'P4', status: 'Assigned', created: -8, est: 1.5, tech: 'T-01', sched: 6, title: 'Quarterly safety inspection' },
  { id: 'WO-013', type: 'Corrective', asset: 'GPU-027', pri: 'P3', status: 'Assigned', created: -9, est: 2, tech: 'T-02', sched: 2, title: 'Cable reel retraction slow' },
  // In Progress (6)
  { id: 'WO-015', type: 'Corrective', asset: 'GPU-019', pri: 'P2', status: 'In Progress', created: -26, est: 6, logged: 2, tech: 'T-01', start: -2, title: 'Engine overheating alarm during operation' },
  { id: 'WO-016', type: 'Corrective', asset: 'BLT-201', pri: 'P2', status: 'In Progress', created: -30, est: 5, logged: 3, tech: 'T-03', start: -2, title: 'Conveyor belt tracking fault' },
  { id: 'WO-017', type: 'Corrective', asset: 'GPU-026', pri: 'P2', status: 'In Progress', created: -20, est: 6, logged: 1, tech: 'T-10', start: -1.5, title: 'Output contactor chatter under load' },
  { id: 'WO-018', type: 'Inspection', asset: 'ACU-501', pri: 'P4', status: 'In Progress', created: -5, est: 3, logged: 1, tech: 'T-01', start: -1, title: 'Annual inspection on standby unit' },
  { id: 'WO-019', type: 'Corrective', asset: 'PST-302', pri: 'P3', status: 'In Progress', created: -9, est: 2, logged: 0.5, tech: 'T-07', start: -1, title: 'Handrail light replacement' },
  { id: 'WO-020', type: 'Inspection', asset: 'BTT-109', pri: 'P4', status: 'In Progress', created: -4, est: 4, logged: 0.5, tech: 'T-10', start: -0.5, title: 'In-service inspection' },
  // On Hold (3): two Parts Unavailable, one Access
  { id: 'WO-021', type: 'Corrective', asset: 'BTT-104', pri: 'P2', status: 'On Hold', created: -34, est: 5, logged: 1.5, tech: 'T-06', hold: 'Parts Unavailable', holdAt: -30, start: -32, holdNote: 'Drive motor bearing kit P-101 not in stock at Site B. Deferred defect; unit serviceable with speed restriction.', title: 'Drive motor bearing noise' },
  { id: 'WO-022', type: 'Corrective', asset: 'PBT-402', pri: 'P2', status: 'On Hold', created: -20, est: 3, logged: 1, tech: 'T-09', hold: 'Parts Unavailable', holdAt: -17, start: -18, holdNote: 'Tow bar shear pin set P-105 not in stock at Site B. Deferred defect; spare pins fitted.', title: 'Tow bar shear pin set worn' },
  { id: 'WO-023', type: 'Corrective', asset: 'BTT-108', pri: 'P3', status: 'On Hold', created: -14, est: 2, tech: 'T-06', hold: 'Access', holdAt: -10, holdNote: 'Unit on hire; customer release window 6:00 PM', title: 'Horn and beacon inoperative' },
  // Awaiting Review (2)
  { id: 'WO-024', type: 'Corrective', asset: 'BLT-205', pri: 'P3', status: 'Awaiting Review', created: -42, est: 5, logged: 5.5, tech: 'T-03', start: -38, title: 'Belt drive replacement' },
  { id: 'WO-025', type: 'Corrective', asset: 'BLT-206', pri: 'P3', status: 'Awaiting Review', created: -28, est: 3, logged: 3, tech: 'T-07', start: -26, title: 'Side guard replacement' },
  // Closed (6)
  { id: 'WO-026', type: 'Corrective', asset: 'GPU-024', pri: 'P2', status: 'Closed', created: -11 * 24, est: 4, logged: 6.5, tech: 'T-01', closedAfter: 11, fault: 'F-096', title: 'Output voltage instability under load (repeat)', desc: 'Voltage regulator module P-109 replaced. Monitoring recommended by technician.' },
  { id: 'WO-027', type: 'Corrective', asset: 'BTT-103', pri: 'P3', status: 'Closed', created: -3 * 24, est: 3, logged: 3, tech: 'T-06', closedAfter: 6, fault: 'F-097', title: 'Traction battery connector fault' },
  { id: 'WO-028', type: 'Preventive', asset: 'GPU-023', pri: 'P3', status: 'Closed', created: -2 * 24 - 4, est: 6, logged: 5.5, tech: 'T-02', closedAfter: 9, pm: 'PMI-GPU-023-H', title: 'GPU A-service' },
  { id: 'WO-029', type: 'Corrective', asset: 'PBT-406', pri: 'P2', status: 'Closed', created: -5 * 24, est: 4, logged: 4.5, tech: 'T-01', closedAfter: 8, fault: 'F-098', title: 'Hydraulic leak at lift cylinder' },
  { id: 'WO-030', type: 'Preventive', asset: 'BLT-207', pri: 'P3', status: 'Closed', created: -30, est: 4, logged: 4, tech: 'T-10', closedAfter: 9, pm: 'PMI-BLT-207-H', title: 'Belt loader A-service' },
  { id: 'WO-031', type: 'Corrective', asset: 'ACU-503', pri: 'P3', status: 'Closed', created: -6 * 24, est: 5, logged: 6, tech: 'T-09', closedAfter: 10, fault: 'F-099', title: 'Cooling capacity low' },
  // Cancelled (1)
  { id: 'WO-032', type: 'Corrective', asset: 'BLT-208', pri: 'P4', status: 'Cancelled', created: -12, est: 1, cancel: 'Duplicate of WO-004', title: 'Belt guard check (duplicate request)' },
];

// Incidents. Three unresolved (one per Breakdown asset); the rest are resolved history.
const FAULTS: [id: string, asset: string, at: number, symptom: string, sev: Fault['severity'], source: Fault['source'], status: Fault['status'], wo?: string][] = [
  ['F-101', 'GPU-024', -3, 'Output voltage out of tolerance under load (fleet alert OV-201)', 'Critical', 'Fleet alert', 'Open'],
  ['F-102', 'GPU-021', -10, 'Output voltage out-of-tolerance alarm', 'Major', 'Fleet alert', 'Linked to work order', 'WO-009'],
  ['F-103', 'BLT-204', -14, 'Conveyor stopped under load; burning smell reported', 'Major', 'Operator report', 'Linked to work order', 'WO-014'],
  ['F-088', 'GPU-024', -52 * 24, 'Output voltage instability under load', 'Major', 'Fleet alert', 'Resolved'],
  ['F-096', 'GPU-024', -11 * 24, 'Output voltage instability under load (repeat)', 'Major', 'Fleet alert', 'Resolved', 'WO-026'],
  ['F-090', 'BTT-107', -40 * 24, 'Drive system stops under load', 'Major', 'Operator report', 'Resolved'],
  ['F-093', 'BTT-107', -19 * 24, 'Drive system stops under load (repeat)', 'Major', 'Operator report', 'Resolved'],
  ['F-089', 'GPU-021', -33 * 24, 'Output cable damage', 'Minor', 'Technician', 'Resolved'],
  ['F-097', 'BTT-103', -3 * 24, 'Traction battery connector fault', 'Major', 'Operator report', 'Resolved', 'WO-027'],
  ['F-098', 'PBT-406', -5 * 24, 'Hydraulic leak at lift cylinder', 'Major', 'Operator report', 'Resolved', 'WO-029'],
  ['F-099', 'ACU-503', -6 * 24, 'Cooling capacity low', 'Minor', 'Customer request', 'Resolved', 'WO-031'],
];

// Historical service records (synthetic history before the current work order set).
const HISTORY: [id: string, asset: string, kind: ServiceRecord['kind'], startH: number, durH: number, tech: string, summary: string, fault?: string][] = [
  ['SR-H01', 'GPU-024', 'Repair', -52 * 24, 8, 'T-02', 'Regulator recalibrated in workshop; returned to service after review.', 'F-088'],
  ['SR-H02', 'PBT-401', 'Preventive', -15 * 24, 6, 'T-01', 'Pushback A-service completed (2 days after due date).'],
  ['SR-H03', 'BTT-101', 'Preventive', -9 * 24, 5, 'T-01', 'Tractor B-service completed.'],
  ['SR-H04', 'PST-301', 'Preventive', -20 * 24, 4, 'T-02', 'Steps B-service completed.'],
  ['SR-H05', 'ACU-505', 'Preventive', -25 * 24, 5, 'T-10', 'ACU A-service completed.'],
  ['SR-H06', 'GPU-027', 'Preventive', -12 * 24, 6, 'T-02', 'GPU A-service completed.'],
  ['SR-H07', 'BLT-201', 'Preventive', -28 * 24, 4, 'T-03', 'Belt loader A-service completed.'],
  ['SR-H08', 'GPU-021', 'Repair', -33 * 24, 7, 'T-09', 'Output cable replaced.', 'F-089'],
  ['SR-H09', 'BTT-107', 'Repair', -40 * 24, 9, 'T-01', 'Drive controller reset; connector reseated.', 'F-090'],
  ['SR-H10', 'BTT-107', 'Repair', -19 * 24, 14, 'T-03', 'Traction harness section replaced; recurrence possible per technician note.', 'F-093'],
];

const policies: PMPolicy[] = [
  { id: 'PM-GPU-A', typeId: 'GPU', name: 'GPU A-service (demo policy)', intervalDays: 90, intervalHours: 500, estimatedHours: 6, knowledgeRef: 'KB-PM-004', approved: true },
  { id: 'PM-BTT-B', typeId: 'BTT', name: 'Tractor B-service (demo policy)', intervalDays: 180, intervalHours: 1000, estimatedHours: 5, knowledgeRef: 'KB-PM-004', approved: true },
  { id: 'PM-BLT-A', typeId: 'BLT', name: 'Belt loader A-service (demo policy)', intervalDays: 120, intervalHours: 750, estimatedHours: 4, knowledgeRef: 'KB-PM-004', approved: true },
  { id: 'PM-PBT-A', typeId: 'PBT', name: 'Pushback A-service (demo policy)', intervalDays: 120, intervalHours: 800, estimatedHours: 6, knowledgeRef: 'KB-PM-004', approved: true },
  { id: 'PM-PST-B', typeId: 'PST', name: 'Steps B-service (demo policy)', intervalDays: 180, intervalHours: 600, estimatedHours: 4, knowledgeRef: 'KB-PM-004', approved: true },
  { id: 'PM-ACU-A', typeId: 'ACU', name: 'ACU A-service (demo policy)', intervalDays: 90, intervalHours: 500, estimatedHours: 4, knowledgeRef: 'KB-PM-004', approved: true },
];
// Open PM instances: T = due today, O = overdue, U = upcoming (≤14 days). dueAt in hours from the clock.
const PM_OPEN: [asset: string, tag: 'T' | 'O' | 'U', dueH: number][] = [
  ['BTT-106', 'T', 4], ['ACU-502', 'T', 8], ['PST-303', 'T', -2], ['GPU-020', 'T', 10],
  ['GPU-018', 'O', -3 * 24], ['PBT-404', 'O', -6 * 24],
  ['BLT-202', 'U', 2 * 24], ['BLT-208', 'U', 4 * 24], ['GPU-022', 'U', 5 * 24], ['BTT-105', 'U', 6 * 24], ['ACU-504', 'U', 9 * 24],
];
// Completed PM instances: [asset, dueH, completedH, link]
const PM_DONE: [asset: string, dueH: number, doneH: number, link: string][] = [
  ['GPU-023', -24, -2 * 24 + 5, 'WO-028'], ['BLT-207', -20, -21, 'WO-030'], ['PBT-401', -17 * 24, -15 * 24 + 6, 'SR-H02'], ['BTT-101', -9 * 24, -9 * 24 + 5, 'SR-H03'],
  ['PST-301', -20 * 24 + 10, -20 * 24 + 4, 'SR-H04'], ['ACU-505', -24 * 24, -25 * 24 + 5, 'SR-H05'], ['GPU-027', -12 * 24 + 8, -12 * 24 + 6, 'SR-H06'], ['BLT-201', -28 * 24 + 8, -28 * 24 + 4, 'SR-H07'],
];

const parts: Part[] = [
  { id: 'P-101', partNumber: 'DEMO-DRV-BRG', name: 'Drive motor bearing kit', compatibleTypes: ['BTT'], unit: 'set', reorderPoint: 2 },
  { id: 'P-102', partNumber: 'DEMO-HYD-HOSE', name: 'Hydraulic hose assembly', compatibleTypes: ['BLT', 'PST', 'PBT'], unit: 'ea', reorderPoint: 4 },
  { id: 'P-103', partNumber: 'DEMO-OUT-CTR', name: 'Output contactor', compatibleTypes: ['GPU'], unit: 'ea', reorderPoint: 2 },
  { id: 'P-104', partNumber: 'DEMO-BELT-8', name: 'Conveyor drive belt', compatibleTypes: ['BLT'], unit: 'ea', reorderPoint: 2 },
  { id: 'P-105', partNumber: 'DEMO-SHEAR-SET', name: 'Tow bar shear pin set', compatibleTypes: ['PBT'], unit: 'set', reorderPoint: 3 },
  { id: 'P-106', partNumber: 'DEMO-BRK-PAD', name: 'Brake pad set', compatibleTypes: ['BTT', 'PBT', 'PST'], unit: 'set', reorderPoint: 4 },
  { id: 'P-107', partNumber: 'DEMO-OIL-FLT', name: 'Engine oil filter', compatibleTypes: ['GPU', 'PBT', 'PST', 'BLT', 'ACU'], unit: 'ea', reorderPoint: 10 },
  { id: 'P-108', partNumber: 'DEMO-AIR-FLT', name: 'Air filter element', compatibleTypes: ['GPU', 'PBT', 'PST', 'BLT', 'ACU'], unit: 'ea', reorderPoint: 8 },
  { id: 'P-109', partNumber: 'DEMO-VREG', name: 'Voltage regulator module', compatibleTypes: ['GPU'], unit: 'ea', reorderPoint: 1 },
  { id: 'P-110', partNumber: 'DEMO-REFRIG', name: 'Refrigerant service kit', compatibleTypes: ['ACU'], unit: 'set', reorderPoint: 1 },
];
const STOCK: [part: string, a: number, b: number, c: number][] = [
  ['P-101', 1, 0, 2], ['P-102', 6, 3, 2], ['P-103', 2, 1, 1], ['P-104', 2, 1, 1], ['P-105', 4, 0, 1], ['P-106', 8, 5, 3],
  ['P-107', 24, 15, 9], ['P-108', 18, 6, 7], ['P-109', 1, 0, 0], ['P-110', 2, 1, 1],
];

function kb(id: string, revision: string, status: KnowledgeDoc['status'], title: string, category: KnowledgeDoc['category'], effectiveDays: number,
  chunks: [string, string][], o: { supersededBy?: string; audience?: KnowledgeDoc['audience']; appliesTo?: KnowledgeDoc['appliesTo'] } = {}): KnowledgeDoc {
  return {
    id, title, category, revision, status, effectiveFrom: rel(effectiveDays * 24), supersededBy: o.supersededBy, appliesTo: o.appliesTo ?? ['ALL'],
    audience: o.audience ?? ['ops_manager', 'maint_manager', 'supervisor', 'planner', 'technician', 'storekeeper', 'quality', 'admin'],
    source: 'Synthetic approved-for-demo record (not TCT or OEM material)', synthetic: true,
    chunks: chunks.map(([heading, text], i) => ({ id: `${id}@${revision}#${i + 1}`, heading, text })),
  };
}
const knowledge: KnowledgeDoc[] = [
  kb('KB-OPS-001', '1', 'Approved (demo)', 'Operational priority matrix', 'Operational policy', -120, [
    ['Critical', 'Critical: equipment in Breakdown without an assigned technician, a customer commitment already passed, or a high-priority job blocked by parts while its commitment is due within 8 hours. Critical items stay visible until resolved; acknowledgement does not remove them.'],
    ['High', 'High: preventive maintenance overdue, a customer commitment due within 24 hours where work has not started, a repeat-fault pattern (three or more similar incidents on one asset in 60 days), or parts blockers older than 24 hours.'],
    ['Medium and Low', 'Medium: preventive maintenance due today without a ready job, quality reviews waiting more than 12 hours, technician booked over shift capacity. Low: stale fleet data and informational watch items.'],
    ['Use of the matrix', 'Priority is set by these deterministic rules. AI agents may explain a priority or propose a different one for review but never change it silently. A priority is an operational category, not a safety diagnosis.'],
  ]),
  kb('KB-ESC-002', '1', 'Approved (demo)', 'Exception escalation rules', 'Operational policy', -90, [
    ['Breakdowns', 'A Critical breakdown without an assigned technician is escalated to the responsible site supervisor within 1 hour of the incident being recorded.'],
    ['Service commitments', 'When a customer service commitment is due within 24 hours and the job is not in progress, the operations manager is notified and a follow-up owner is recorded.'],
    ['Parts', 'Jobs on hold for Parts Unavailable for more than 24 hours are routed to stores for a follow-up. Inter-site transfer of approved stock is preferred over new purchase. Purchases require separate authorization.'],
  ]),
  kb('KB-ESC-002', '0', 'Obsolete', 'Exception escalation rules', 'Operational policy', -400, [
    ['Breakdowns', 'A Critical breakdown without an assigned technician is escalated to the site supervisor within 4 hours.'],
  ], { supersededBy: 'KB-ESC-002@1' }),
  kb('KB-PM-004', '1', 'Approved (demo)', 'Maintenance planning policy', 'Maintenance policy', -200, [
    ['Due and overdue', 'A preventive instance is due today when its due date falls on the current local day at the site. It is overdue when its due date is before the current local day and it is not complete.'],
    ['Drafts', 'One draft work order may be generated per schedule instance. A planner or supervisor confirms before submission. Approved intervals are never changed by automation or AI.'],
    ['Assignment', 'Assign qualified, on-shift technicians at the job site. Proposals that exceed shift capacity are flagged as conflicts and need supervisor approval.'],
  ]),
  kb('KB-MNT-010', '1', 'Approved (demo)', 'Repeat incident review guideline', 'Maintenance policy', -150, [
    ['Trigger', 'Three or more similar incidents on the same asset within 60 days, including an open incident, indicate a repeat-fault pattern. Two place the asset on watch.'],
    ['Response', 'Request a supervisor-led investigation work order, review linked incidents and prior repairs, and assign a senior or lead technician qualified for the equipment type.'],
    ['Limits', 'Pattern detection identifies candidates for review only. It does not establish a technical diagnosis or authorize repair or release.'],
  ]),
  kb('KB-QA-003', '1', 'Approved (demo)', 'Review and release policy', 'Quality procedure', -180, [
    ['Authority', 'Only an authorized quality reviewer may release equipment to service, through the controlled review workflow. Technicians, administrators and AI assistants cannot release equipment. Dashboard acknowledgement is not a release.'],
    ['Timeliness', 'Submissions waiting more than 12 hours are flagged to the quality lead. The asset remains in Awaiting Authorized Release until the decision.'],
  ]),
  kb('KB-MET-005', '1', 'Approved (demo)', 'Operational metric definitions', 'Operational policy', -60, [
    ['Readiness', 'Operational readiness = (Available + In Use) / active assets in scope. Retired or disposed assets are excluded. Readiness is not a flight safety measure. With no assets in scope it is N/A.'],
    ['Downtime', 'Downtime sums non-overlapping unavailable intervals per asset, clipped to the selected period; active intervals end at the as-of time. Planned (preventive) and unplanned time are shown separately.'],
    ['Turnaround and compliance', 'Mean repair turnaround runs from repair start to technician completion for closed corrective jobs, with sample count. PM compliance = instances completed on or before due / instances due in the period; no denominator gives N/A.'],
  ]),
  kb('KB-COM-006', '1', 'Approved (demo)', 'Site and customer communication policy', 'Service commitment', -100, [
    ['Internal first', 'Operational notifications in this prototype are in-app only. Customer-facing updates are drafted for review and are not sent automatically. Commitment targets shown are demo examples, not contractual terms.'],
  ]),
  kb('KB-CUS-007', '1', 'Approved (demo)', 'Customer guide: tracking a service request', 'Service commitment', -100, [
    ['Tracking', 'Customers can view agreed status for their own equipment and requests in the customer portal.'],
  ], { audience: ['customer', 'ops_manager', 'maint_manager', 'supervisor', 'admin'] }),
];

const rules: AutomationRule[] = [
  { id: 'AR-01', name: 'Daily shift briefing', module: 'M01', trigger: 'Demo schedule 6:00 AM AST, or scenario clock / manual', conditions: 'Per user scope', action: 'Operations Agent drafts scoped briefing with data timestamp', approver: 'None (read-only summary)', enabled: true, idempotency: 'briefing:{date}:{scope}', retry: '3 attempts, 5 min backoff' },
  { id: 'AR-02', name: 'New fleet event (simulated)', module: 'M01', trigger: 'Fleet gateway event received', conditions: 'Valid mapping and unique event ID', action: 'Record event, open incident, set Breakdown, open downtime, notify site supervisor', approver: 'None (validated ingestion)', enabled: true, idempotency: '{source}:{externalId}', retry: 'Dead-letter after 3 attempts' },
  { id: 'AR-03', name: 'Repeated fleet event', module: 'M17', trigger: 'Event with existing dedupe key', conditions: 'Same source and event ID', action: 'Acknowledge duplicate; no incident, job or notification', approver: 'None', enabled: true, idempotency: '{source}:{externalId}', retry: 'n/a' },
  { id: 'AR-04', name: 'PM crosses due threshold', module: 'M04', trigger: 'Daily 5:00 AM AST', conditions: 'Active approved schedule; no open job for the instance', action: 'Surface due exception; create one draft where enabled', approver: 'Planner or supervisor confirms draft', enabled: true, idempotency: 'pm-draft:{instanceId}', retry: '3 attempts' },
  { id: 'AR-05', name: 'Job becomes overdue', module: 'M05', trigger: 'Hourly check', conditions: 'Commitment or due time passed; job not complete', action: 'Add exception; notify owner or supervisor once', approver: 'None (internal notification)', enabled: true, idempotency: 'overdue:{workOrderId}', retry: '3 attempts' },
  { id: 'AR-06', name: 'Parts shortage', module: 'M09', trigger: 'Part request evaluated', conditions: 'Available stock below required quantity', action: 'Flag job blocker; notify stores', approver: 'No purchase or stock change without authorization', enabled: true, idempotency: 'parts:{workOrderId}', retry: '3 attempts' },
  { id: 'AR-07', name: 'Technician submits job', module: 'M08', trigger: 'Job submitted for review', conditions: 'Required fields and evidence present per demo policy', action: 'Queue for quality reviewer; never release equipment', approver: 'Authorized reviewer decides', enabled: true, idempotency: 'review:{workOrderId}', retry: '3 attempts' },
  { id: 'AR-08', name: 'Stale telemetry', module: 'M17', trigger: 'Freshness check', conditions: 'Last reading older than 24 h', action: 'Stale badge and exception; notify integration owner', approver: 'None', enabled: true, idempotency: 'stale:{assetId}:{date}', retry: 'n/a' },
  { id: 'AR-09', name: 'Action rejected or failed', module: 'M01', trigger: 'Authorization, stale version or integration error', conditions: 'Any commit attempt', action: 'Preserve previous state; show error; audit', approver: 'n/a', enabled: true, idempotency: 'preview:{previewId}', retry: 'Safe retry with idempotency key' },
];

export function buildSeed(realAnchorMs: number): DB {
  const assets = buildAssets();
  const technicians = buildTechnicians();
  const byId = new Map(assets.map((a) => [a.id, a]));
  const slaFor = (customerId?: string) => slaPolicies.find((p) => p.id === customers.find((c) => c.id === customerId)?.slaPolicyId);

  const workOrders: WorkOrder[] = WO.map((s) => {
    const asset = byId.get(s.asset)!;
    const createdAt = rel(s.created);
    const sla = slaFor(asset.customerId);
    const history: WorkOrder['history'] = [{ at: createdAt, from: null, to: 'Draft', by: s.origin === 'Automation' ? 'SYSTEM' : 'U-SUP-A', note: s.origin === 'Automation' ? 'Generated from PM schedule instance (AR-04)' : 'Created' }];
    const path = lifecyclePath(s.status);
    const end = s.closedAfter != null ? s.created + s.closedAfter : s.holdAt ?? (s.status === 'Awaiting Review' ? s.start! + (s.logged ?? 1) + 2 : s.start ?? s.created + 1);
    path.forEach((st, i) => {
      const t = i === path.length - 1 ? end : s.created + ((end - s.created) * (i + 1)) / (path.length + 0.0001);
      history.push({ at: rel(t), from: history[history.length - 1].to, to: st, by: st === 'Closed' ? 'U-QA' : ['In Progress', 'Completed by Technician', 'Awaiting Review'].includes(st) ? 'U-TEC' : 'U-SUP-A',
        note: st === 'On Hold' ? `Hold reason: ${s.hold}` : st === 'Cancelled' ? `Cancelled: ${s.cancel}` : undefined });
    });
    const completed = s.status === 'Closed' ? rel(s.created + (s.closedAfter ?? 4) - 1) : s.status === 'Awaiting Review' ? rel(end - 0.5) : undefined;
    return {
      id: s.id, title: s.title, type: s.type, assetId: s.asset, siteId: asset.siteId, customerId: asset.customerId, faultId: s.fault, pmInstanceId: s.pm,
      priority: s.pri, status: s.status, holdReason: s.hold, holdNote: s.holdNote, createdAt, createdBy: s.origin === 'Automation' ? 'SYSTEM' : 'U-SUP-A',
      dueAt: rel(s.created + ({ P1: 8, P2: 24, P3: 72, P4: 120 }[s.pri])),
      slaDueAt: s.type === 'Corrective' && sla ? rel(s.created + sla.restoreHours[s.pri]) : undefined,
      assignedTechnicianId: s.tech, scheduledStart: s.sched != null ? rel(s.sched) : s.start != null && s.status === 'In Progress' ? rel(s.start) : undefined,
      estimatedHours: s.est, loggedHours: s.logged ?? 0,
      repairStartedAt: s.start != null ? rel(s.start) : s.status === 'Closed' ? rel(s.created + 1) : undefined, technicianCompletedAt: completed,
      closedAt: s.status === 'Closed' ? rel(s.created + (s.closedAfter ?? 0)) : s.status === 'Cancelled' ? rel(s.created + 1) : undefined,
      cancelReason: s.cancel, description: s.desc ?? s.title, origin: s.origin ?? 'Seed', history, version: 1,
    };
  });

  const faults: Fault[] = FAULTS.map(([id, assetId, at, symptom, severity, source, status, wo]) => {
    const w = workOrders.find((x) => x.id === wo);
    return { id, assetId, siteId: byId.get(assetId)!.siteId, source, symptom, severity, reportedAt: rel(at), status, workOrderId: wo,
      resolvedAt: status === 'Resolved' ? (w?.technicianCompletedAt ?? rel(at + 8)) : undefined, sourceEventId: id === 'F-101' ? 'TE-9101' : id === 'F-102' ? 'TE-9102' : undefined, version: 1 };
  });

  const serviceRecords: ServiceRecord[] = HISTORY.map(([id, assetId, kind, startH, durH, technicianId, summary, faultId]) => ({
    id, assetId, siteId: byId.get(assetId)!.siteId, kind, faultId, summary, startedAt: rel(startH), completedAt: rel(startH + durH), technicianId,
  }));

  // Downtime: history from closed jobs and service records; one open interval per non-operational asset.
  const downtime: DowntimeEvent[] = [];
  let dt = 1;
  const push = (d: Omit<DowntimeEvent, 'id'>) => downtime.push({ id: `DT-${String(dt++).padStart(4, '0')}`, ...d });
  for (const w of workOrders.filter((x) => x.status === 'Closed')) push({ assetId: w.assetId, siteId: w.siteId, reason: w.type === 'Preventive' ? 'Preventive' : 'Breakdown', planned: w.type === 'Preventive', start: w.createdAt, end: w.closedAt, workOrderId: w.id, faultId: w.faultId });
  for (const r of serviceRecords) push({ assetId: r.assetId, siteId: r.siteId, reason: r.kind === 'Preventive' ? 'Preventive' : 'Breakdown', planned: r.kind === 'Preventive', start: r.startedAt, end: r.completedAt, serviceRecordId: r.id, faultId: r.faultId });
  for (const a of assets.filter((x) => x.lifecycle === 'Active' && !['Available', 'In Use'].includes(x.availability))) {
    const w = workOrders.find((x) => x.assetId === a.id && !['Closed', 'Cancelled'].includes(x.status));
    const f = faults.find((x) => x.assetId === a.id && ['Open', 'Linked to work order'].includes(x.status));
    push({ assetId: a.id, siteId: a.siteId, reason: a.availability === 'Breakdown' ? 'Breakdown' : 'Corrective', planned: false, start: a.availabilitySince, workOrderId: w?.id, faultId: f?.id });
  }
  // Overlapping interval for BLT-205: the awaiting-release interval sits inside its repair interval and must not be double counted.
  push({ assetId: 'BLT-205', siteId: 'S-A', reason: 'Awaiting release', planned: false, start: rel(-12), workOrderId: 'WO-024' });

  const pmSchedules: PMSchedule[] = assets.filter((a) => a.lifecycle === 'Active').map((a) => ({ id: `PMS-${a.id}`, assetId: a.id, policyId: policies.find((p) => p.typeId === a.typeId)!.id, active: true }));
  const pmInstances: PMInstance[] = [];
  for (const s of pmSchedules) {
    const asset = byId.get(s.assetId)!;
    const pol = policies.find((p) => p.id === s.policyId)!;
    const open = PM_OPEN.find((x) => x[0] === s.assetId);
    const tag = open ? open[1] : 'F';
    const dueH = open ? open[2] : 24 * (20 + ((s.assetId.charCodeAt(4) * 7 + s.assetId.charCodeAt(6)) % 60));
    const id = `PMI-${s.assetId}-${tag}`;
    const wo = workOrders.find((w) => w.pmInstanceId === id);
    pmInstances.push({ id, scheduleId: s.id, assetId: s.assetId, policyId: pol.id, dueAt: rel(dueH), dueMeterHours: asset.meterHours == null ? undefined : asset.meterHours + Math.max(0, Math.round(pol.intervalHours * (dueH / 24 / pol.intervalDays))), status: 'Scheduled', workOrderId: wo?.id });
  }
  for (const [assetId, dueH, doneH, link] of PM_DONE) {
    const pol = policies.find((p) => p.typeId === assetId.slice(0, 3))!;
    pmInstances.push({ id: `PMI-${assetId}-H`, scheduleId: `PMS-${assetId}`, assetId, policyId: pol.id, dueAt: rel(dueH), status: 'Completed', completedAt: rel(doneH),
      workOrderId: link.startsWith('WO') ? link : undefined, serviceRecordId: link.startsWith('SR') ? link : undefined });
  }

  const stock: StockLevel[] = STOCK.flatMap(([partId, a, b, c]) => [
    { partId, siteId: 'S-A', onHand: a, reserved: 0 }, { partId, siteId: 'S-B', onHand: b, reserved: 0 }, { partId, siteId: 'S-C', onHand: c, reserved: 0 },
  ]);
  const partRequests: PartRequest[] = [
    { id: 'PR-501', workOrderId: 'WO-021', partId: 'P-101', siteId: 'S-B', qty: 1, status: 'Short', requestedAt: rel(-30), expectedAt: rel(48) },
    { id: 'PR-502', workOrderId: 'WO-022', partId: 'P-105', siteId: 'S-B', qty: 1, status: 'Short', requestedAt: rel(-17) },
    { id: 'PR-503', workOrderId: 'WO-016', partId: 'P-104', siteId: 'S-A', qty: 1, status: 'Reserved', requestedAt: rel(-2) },
    { id: 'PR-504', workOrderId: 'WO-015', partId: 'P-107', siteId: 'S-A', qty: 1, status: 'Issued', requestedAt: rel(-2) },
    { id: 'PR-505', workOrderId: 'WO-017', partId: 'P-103', siteId: 'S-C', qty: 1, status: 'Reserved', requestedAt: rel(-1.5) },
  ];
  for (const r of partRequests.filter((x) => x.status === 'Reserved')) stock.find((s) => s.partId === r.partId && s.siteId === r.siteId)!.reserved += r.qty;

  const reviews: QualityReview[] = [
    { id: 'QR-801', workOrderId: 'WO-024', assetId: 'BLT-205', submittedAt: workOrders.find((w) => w.id === 'WO-024')!.history.at(-1)!.at, reviewerRole: 'quality', status: 'Pending', missingItems: ['Belt tension record photo'] },
    { id: 'QR-802', workOrderId: 'WO-025', assetId: 'BLT-206', submittedAt: workOrders.find((w) => w.id === 'WO-025')!.history.at(-1)!.at, reviewerRole: 'quality', status: 'Pending', missingItems: [] },
  ];

  const telemetry: TelemetryEvent[] = assets.filter((a) => a.lifecycle === 'Active' && a.telemetrySourceId).map((a, i) => ({
    id: `TE-${9000 + i}`, source: 'fleet-gateway-mock', externalId: `hb-${a.telemetrySourceId}`, externalAssetRef: a.telemetrySourceId!, assetId: a.id, kind: 'heartbeat',
    message: `Meter ${a.meterHours} h`, occurredAt: a.meterReadAt!, receivedAt: a.meterReadAt!, synthetic: true,
  }));
  telemetry.push(
    { id: 'TE-9101', source: 'fleet-gateway-mock', externalId: 'flt-80118', externalAssetRef: byId.get('GPU-024')!.telemetrySourceId!, assetId: 'GPU-024', kind: 'fault', code: 'OV-201', severity: 'critical', message: 'Output voltage out of tolerance under load', occurredAt: rel(-3), receivedAt: rel(-3), synthetic: true },
    { id: 'TE-9102', source: 'fleet-gateway-mock', externalId: 'flt-80071', externalAssetRef: byId.get('GPU-021')!.telemetrySourceId!, assetId: 'GPU-021', kind: 'fault', code: 'OV-201', severity: 'critical', message: 'Output voltage out of tolerance', occurredAt: rel(-10), receivedAt: rel(-10), synthetic: true },
  );

  const notifications: Notification[] = [
    { id: 'N-001', at: rel(-3), toRole: 'supervisor', toSiteId: 'S-A', title: 'Critical fleet alert: GPU-024', body: 'OV-201 output voltage out of tolerance. Asset set to Breakdown; incident F-101 opened.', severity: 'critical', link: { kind: 'fault', id: 'F-101' }, ruleId: 'AR-02', read: false, dedupeKey: 'notify:F-101' },
    { id: 'N-002', at: rel(-6), toRole: 'storekeeper', title: 'Parts shortage: WO-021', body: 'Drive motor bearing kit P-101 not in stock at Demo Site B.', severity: 'warning', link: { kind: 'workOrder', id: 'WO-021' }, ruleId: 'AR-06', read: false, dedupeKey: 'parts:WO-021' },
    { id: 'N-003', at: rel(-1), toRole: 'ops_manager', title: 'Job overdue against commitment: WO-021', body: 'Falcon Regional Air demo commitment passed for BTT-104.', severity: 'warning', link: { kind: 'workOrder', id: 'WO-021' }, ruleId: 'AR-05', read: false, dedupeKey: 'overdue:WO-021' },
    { id: 'N-004', at: rel(-2), toRole: 'admin', title: 'Stale telemetry: 3 assets', body: 'PST-303, BLT-207 and ACU-505 have no reading for more than 24 h.', severity: 'info', ruleId: 'AR-08', read: false, dedupeKey: 'stale:2026-12-16' },
    { id: 'N-005', at: rel(-17), toRole: 'storekeeper', title: 'Parts shortage: WO-022', body: 'Tow bar shear pin set P-105 not in stock at Demo Site B.', severity: 'warning', link: { kind: 'workOrder', id: 'WO-022' }, ruleId: 'AR-06', read: true, dedupeKey: 'parts:WO-022' },
  ];
  const automationRuns: AutomationRun[] = [
    { id: 'RUN-0001', ruleId: 'AR-02', at: rel(-3), idempotencyKey: 'fleet-gateway-mock:flt-80118', outcome: 'Executed', detail: 'GPU-024 incident F-101 opened; supervisor notified (N-001).' },
    { id: 'RUN-0002', ruleId: 'AR-03', at: rel(-2.9), idempotencyKey: 'fleet-gateway-mock:flt-80118', outcome: 'Skipped (duplicate)', detail: 'Gateway resent flt-80118; acknowledged as duplicate. No new incident or notification.' },
    { id: 'RUN-0003', ruleId: 'AR-06', at: rel(-6), idempotencyKey: 'parts:WO-021', outcome: 'Executed', detail: 'Stores notified (N-002).' },
    { id: 'RUN-0004', ruleId: 'AR-04', at: rel(-3), idempotencyKey: 'pm-draft:PMI-ACU-502-T', outcome: 'Skipped (duplicate)', detail: 'Draft WO-001 already exists for this instance.' },
    { id: 'RUN-0005', ruleId: 'AR-08', at: rel(-2), idempotencyKey: 'stale:2026-12-16', outcome: 'Executed', detail: 'Integration owner notified (N-004).' },
    { id: 'RUN-0006', ruleId: 'AR-02', at: rel(-7), idempotencyKey: 'fleet-gateway-mock:flt-79990', outcome: 'Failed', detail: 'Schema validation failed: missing occurredAt. Held in dead-letter for review.' },
    { id: 'RUN-0007', ruleId: 'AR-05', at: rel(-1), idempotencyKey: 'overdue:WO-021', outcome: 'Executed', detail: 'Operations manager notified (N-003).' },
  ];

  const db: DB = {
    schemaVersion: SCHEMA_VERSION, seededAt: new Date(realAnchorMs).toISOString(), realAnchorMs, clockMs: DEMO_EPOCH_MS, dataVersion: 1, demoFlags: { failNextAction: false },
    sites, customers, users, technicians, equipmentTypes, assets, telemetry, faults, workOrders, downtime, reviews, pmPolicies: policies, pmSchedules, pmInstances, serviceRecords,
    followUps: [], proposals: [], previews: [], parts, stock, partRequests, slaPolicies,
    rentals: [
      { id: 'RNT-0012', assetId: 'GPU-025', customerId: 'C-01', start: rel(-6 * 24), end: rel(9 * 24), status: 'On hire' },
      { id: 'RNT-0014', assetId: 'BTT-108', customerId: 'C-04', start: rel(-2 * 24), end: rel(3 * 24), status: 'On hire' },
    ],
    serviceRequests: [
      { id: 'SR-701', customerId: 'C-01', siteId: 'S-B', assetId: 'GPU-025', summary: 'Intermittent power dropouts during turnaround', createdAt: rel(-8), status: 'Linked to work order', workOrderId: 'WO-006' },
      { id: 'SR-702', customerId: 'C-04', siteId: 'S-B', assetId: 'BTT-108', summary: 'Horn and beacon not working', createdAt: rel(-15), status: 'Linked to work order', workOrderId: 'WO-023' },
    ],
    knowledge, notifications, automationRules: rules, automationRuns, mcpLog: [], exceptionState: {},
    audit: [{ id: 'AUD-000001', at: rel(-0.01), actorUserId: 'SYSTEM', actorRole: 'admin', action: 'Demo data seeded', entity: 'system', entityId: 'seed', detail: `Synthetic dataset v${SCHEMA_VERSION}; demo clock 16 Dec 2026 8:00 AM AST`, via: 'System', outcome: 'success' }],
    integrations: [
      { id: 'INT-FLEET', name: 'Fleet telemetry gateway', kind: 'Fleet telemetry', mode: 'Simulated', health: 'Healthy', lastSyncAt: rel(-0.2), freshnessHours: 0.2, staleThresholdHours: 24, note: 'Simulated adapter with deterministic event replay. The real ADVEEZ / TCT fleet system is not connected.' },
      { id: 'INT-ERP', name: 'ERP / finance', kind: 'ERP', mode: 'Not connected', health: 'n/a', note: 'Integration discovery required with TCT.' },
      { id: 'INT-MSG', name: 'Email / SMS / WhatsApp / push', kind: 'Email/SMS', mode: 'Not connected', health: 'n/a', note: 'Notifications are in-app only in M01; external channels are previewed, never sent.' },
    ],
    briefings: [], idempotency: {},
    counters: { WO: 32, F: 103, DT: dt, N: 5, RUN: 7, AUD: 1, TE: 9200, MCP: 0, FU: 0, AP: 0, PV: 0, BRF: 0 },
    assetModels: [], mappings: [], assignments: [], transfers: [], meterObs: [], observations: [], imports: [], dataReviews: [],
    reports: [], incidentObs: [], fleetEvents: [], correlations: [], triage: [], escalationRules: [], escalations: [], customerUpdates: [], partsInquiries: [],
    pmDefs: [], pmEnrollments: [], pmProposals: [], pmCompletions: [], pmExceptions: [], pmRuns: [],
    woTemplates: [], woTasks: [], woLabor: [], woEvidence: [], woHolds: [], woSubmissions: [],
    rosters: [], quals: [], planResources: [], jobReqs: [], planSlots: [], plans: [], rosterExceptions: [], scheduleAcks: [],
    qTemplates: [], inspections: [], qFindings: [], qDecisions: [], holds: [], authorities: [], releases: [],
    stores: [], buckets: [], movements: [], reservations: [], invTransfers: [], invReceipts: [], counts: [], purchaseRequests: [], partCompat: [], invAuthorities: [],
    calendars: [], agreements: [], agreementAuthorities: [], customerSites: [], assetServices: [], contacts: [], commitmentInstances: [], commitmentEvents: [], clockPauses: [], serviceEscalations: [], commDrafts: [],
    portalMemberships: [], caseMessages: [], publications: [], feedback: [],
    rentalDemands: [], rentalEligibility: [], handovers: [],
    reportRuns: [], reportTemplates: [], reportRevisions: [], reportSchedules: [],
    conversations: [], savedQuestions: [], assistantFeedback: [], indexJobs: [], evalRuns: [], aiConfig: undefined as never,
    intelRules: [], intelSignals: [], intelCases: [], modelVersions: [],
    autoRules: [], triggerEvents: [], ruleRuns: [], approvals: [], autoExceptions: [], deliveries: [], channels: [], notificationPrefs: [], autoSeen: undefined as never,
    sourceEvents: [], syncRuns: [], reconCases: [], connectorCommands: [], disabledTools: [],
    environment: 'demo-synthetic', scopeGrants: [], accessRequests: [], roleChanges: [], configVersions: [], securityFlags: [], backupRuns: [], resetRuns: [],
  };
  extendWithM02(db);
  extendWithM03(db);
  extendWithM04(db);
  extendWithM05(db);
  extendWithM06(db);
  extendWithM07(db);
  extendWithM08(db);
  extendWithM09(db);
  extendWithM10(db);
  extendWithM11(db);
  extendWithM12(db);
  extendWithM13(db);
  extendWithM14(db);
  extendWithM15(db);
  extendWithM16(db);
  extendWithM17(db);
  extendWithM18(db);
  return db;
}

function lifecyclePath(status: WOStatus): WOStatus[] {
  switch (status) {
    case 'Draft': return [];
    case 'Triaged': return ['Triaged'];
    case 'Assigned': return ['Triaged', 'Assigned'];
    case 'In Progress': return ['Triaged', 'Assigned', 'In Progress'];
    case 'On Hold': return ['Triaged', 'Assigned', 'In Progress', 'On Hold'];
    case 'Completed by Technician': return ['Triaged', 'Assigned', 'In Progress', 'Completed by Technician'];
    case 'Awaiting Review': return ['Triaged', 'Assigned', 'In Progress', 'Completed by Technician', 'Awaiting Review'];
    case 'Correction Required': return ['Triaged', 'Assigned', 'In Progress', 'Completed by Technician', 'Awaiting Review', 'Correction Required'];
    case 'Closed': return ['Triaged', 'Assigned', 'In Progress', 'Completed by Technician', 'Awaiting Review', 'Closed'];
    case 'Cancelled': return ['Cancelled'];
  }
}

export const _internals = { DAY, HOUR };
