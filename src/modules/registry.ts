import type { ModuleId, AgentId } from '../domain/types';

export type NavGroup = 'Operations' | 'Maintenance' | 'Resources' | 'Commercial' | 'Insight & AI' | 'Platform';

export interface ModuleDef {
  id: ModuleId;
  route: string; // plain hash name
  nav: string; // navigation label (spec §4)
  navAr: string; // Arabic label (partial localization preview)
  title: string;
  group: NavGroup;
  status: 'live' | 'pending';
  summary: string;
  agents: AgentId[];
  mcpTools: string[];
  /** Data this module already supplies to M01 through the shared store. */
  feedsM01?: string;
}

export const MODULES: ModuleDef[] = [
  { id: 'M01', route: 'operations', nav: 'Command Center', navAr: 'مركز القيادة', title: 'AI Operations Command Center', group: 'Operations', status: 'live',
    summary: 'Unified readiness, exceptions, AI daily briefing and drill-downs across sites, customers and periods.',
    agents: ['operations', 'maintenance', 'planning', 'inventory', 'quality', 'reporting', 'automation'], mcpTools: ['get_operations_snapshot', 'list_operational_exceptions', 'get_asset_summary', 'get_work_order_summary', 'get_pm_due_list', 'get_technician_capacity', 'get_inventory_blockers', 'get_pending_reviews', 'get_service_commitment_risks', 'get_fleet_sync_status', 'get_downtime_summary', 'search_knowledge', 'preview_operational_action', 'acknowledge_exception', 'create_work_order_draft', 'submit_assignment_proposal', 'request_follow_up', 'execute_previewed_action'] },
  { id: 'M02', route: 'equipment', nav: 'Equipment', navAr: 'المعدات', title: 'GSE Asset & Equipment Management', group: 'Operations', status: 'live',
    summary: 'Asset registry, equipment profile, history, meters, documents, QR identifiers, lifecycle, availability, ownership and fleet data quality.',
    agents: ['maintenance', 'equipment_intel', 'operations', 'quality', 'automation'], mcpTools: ['list_assets', 'get_asset', 'get_asset_history', 'get_asset_meter_history', 'get_applicable_documents', 'check_asset_duplicates', 'get_fleet_mapping', 'preview_asset_registration', 'confirm_asset_registration', 'preview_asset_metadata_update', 'submit_location_transfer', 'submit_meter_observation', 'submit_document_for_review', 'preview_fleet_import', 'commit_reviewed_import', 'create_service_request_draft', 'get_asset_intelligence'], feedsM01: 'Asset master, lifecycle, availability, meters, telemetry mapping and ownership.' },
  { id: 'M03', route: 'breakdowns', nav: 'Breakdowns', navAr: 'الأعطال', title: 'Breakdown & Corrective Maintenance', group: 'Maintenance', status: 'live',
    summary: 'Fault intake (desk, mobile, customer, fleet events), correlation review, AI triage, incident workspace, corrective job drafts, recovery options, escalations, customer update drafts and repeat faults.',
    agents: ['maintenance', 'operations', 'planning', 'inventory', 'quality', 'automation'], mcpTools: ['list_incidents', 'get_incident', 'get_related_faults', 'get_asset_operational_context', 'get_incident_events', 'query_incident_knowledge', 'get_eligible_owner_or_technicians', 'get_incident_parts_context', 'get_service_commitment_context', 'get_alternative_asset_candidates', 'preview_report_intake', 'submit_fault_report', 'preview_triage', 'confirm_triage', 'preview_correlation', 'confirm_correlation', 'preview_corrective_job', 'create_corrective_job_draft', 'draft_incident_communication', 'preview_recovery_followup', 'submit_assignment_proposal', 'acknowledge_escalation', 'get_incident_audit'], feedsM01: 'Incidents, validated breakdown status, downtime intervals, corrective job drafts and escalations.' },
  { id: 'M04', route: 'preventive', nav: 'Preventive Maintenance', navAr: 'الصيانة الوقائية', title: 'AI-Powered Preventive Maintenance', group: 'Maintenance', status: 'live',
    summary: 'Approved PM policies, enrollments, date/meter/combined due calculation, due board, service calendar and slot proposals, occurrence detail, service history with next due, PM exceptions and automation runs.',
    agents: ['planning', 'maintenance', 'equipment_intel', 'inventory', 'operations', 'reporting', 'automation'], mcpTools: ['list_pm_policies', 'get_pm_policy', 'get_asset_pm_enrollment', 'list_pm_occurrences', 'get_pm_occurrence', 'evaluate_pm_due_preview', 'get_pm_history', 'get_pm_resource_context', 'query_approved_pm_knowledge', 'preview_policy_draft', 'submit_policy_for_approval', 'preview_asset_enrollment', 'confirm_enrollment', 'preview_pm_job', 'create_pm_job_draft', 'preview_pm_plan_slot', 'submit_pm_plan_proposal', 'preview_pm_data_correction', 'request_pm_followup', 'get_pm_automation_runs', 'get_pm_metrics'], feedsM01: 'PM policies, enrollments, occurrences, due/overdue states, job drafts and PM exceptions.' },
  { id: 'M05', route: 'work-orders', nav: 'Work Orders', navAr: 'أوامر العمل', title: 'AI-Powered Work Order Management', group: 'Maintenance', status: 'live',
    summary: 'Job list and board, drafts from requests, incidents and PM, triage with approved templates, eligible assignment, tasks, labor, parts requests, holds, evidence, submission, correction, verified-reference closure, report drafts and automation.',
    agents: ['maintenance', 'planning', 'inventory', 'quality', 'reporting', 'automation'], mcpTools: ['list_work_orders', 'get_work_order', 'get_job_context', 'get_job_tasks', 'get_job_evidence', 'get_job_labor', 'get_job_parts', 'get_job_review', 'find_existing_job', 'query_job_knowledge', 'get_eligible_candidates', 'get_job_metrics', 'draft_service_report', 'record_work_observation', 'submit_labor_log', 'preview_job_draft', 'confirm_job_draft', 'preview_job_transition', 'submit_job_transition', 'preview_assignment', 'submit_job_assignment', 'submit_for_review', 'confirm_submission', 'preview_job_closure', 'close_authorized_job'], feedsM01: 'Jobs in every lifecycle state, holds and blockers, submissions, reviews, labor and closure events.' },
  { id: 'M06', route: 'planning', nav: 'Planning', navAr: 'التخطيط', title: 'AI-Powered Intelligent Planning & Scheduling', group: 'Resources', status: 'live',
    summary: 'Roster and qualification-aware dispatch, calendar, workshop bays, what-if planning, conflict review and approved plan publishing.',
    agents: ['planning'], mcpTools: ['list_planning_demand', 'get_job_requirements', 'list_roster', 'get_roster_capacity', 'get_candidate_eligibility', 'find_feasible_slots', 'get_resource_capacity', 'get_parts_readiness', 'get_schedule_conflicts', 'get_current_plan', 'query_planning_knowledge', 'preview_schedule_plan', 'preview_slot_change', 'submit_plan_for_approval', 'preview_publish_plan', 'approve_publish_plan', 'request_roster_exception', 'acknowledge_schedule_change', 'commit_roster_or_ack', 'get_schedule_activity'], feedsM01: 'Technician shifts, skills, certifications and capacity.' },
  { id: 'M07', route: 'technicians', nav: 'Mobile Workspace', navAr: 'مساحة العمل المتنقلة', title: 'AI-Powered Technician & Mobile Operations Portal', group: 'Resources', status: 'live',
    summary: 'Phone-first, role-aware field app: today and my jobs, QR/manual equipment check, checklist, voice notes, evidence, time, meter, parts, submission, offline drafts with sync, supervisor and limited customer views.',
    agents: ['technician', 'customer', 'quality', 'inventory', 'automation'], mcpTools: ['get_my_shift_and_jobs', 'resolve_asset_identifier', 'get_assigned_job_context', 'get_applicable_job_knowledge', 'get_my_job_tasks', 'preview_job_action', 'confirm_job_action', 'draft_voice_note', 'submit_observation', 'upload_evidence', 'submit_task_record', 'submit_labor_log', 'submit_meter_reading_mobile', 'draft_part_request', 'get_parts_request_status', 'preview_job_submission', 'confirm_submission', 'get_review_status', 'get_mobile_notifications', 'acknowledge_schedule_change', 'report_availability_conflict', 'submit_customer_request', 'get_customer_visible_status'], feedsM01: 'Field execution, actual labor, evidence and submissions on the shared job records.' },
  { id: 'M08', route: 'quality', nav: 'Quality', navAr: 'الجودة', title: 'AI-Powered Inspection, Quality Control & Authorized Release', group: 'Maintenance', status: 'live',
    summary: 'Inspection checklists, independent review, findings and correction, deterministic release gate, holds, simulated authorized release and immutable history.',
    agents: ['quality', 'technician', 'automation'], mcpTools: ['list_quality_queue', 'get_review_snapshot', 'get_inspection_checklist', 'get_evidence_manifest', 'get_job_context', 'get_review_history', 'get_asset_holds', 'get_release_assessment', 'search_approved_quality_docs', 'list_eligible_reviewers', 'draft_quality_summary', 'draft_review_findings', 'draft_correction_request', 'preview_reviewer_assignment', 'draft_quality_report', 'confirm_assignment', 'confirm_correction_request'], feedsM01: 'Pending reviews, holds and assets awaiting authorized release.' },
  { id: 'M09', route: 'inventory', nav: 'Parts', navAr: 'المخزون', title: 'AI-Powered Spare Parts & Inventory Management', group: 'Resources', status: 'live',
    summary: 'Catalog and applicability, ledger-derived stock by site/bin/condition, reservations, issue and return, transfers, synthetic receipts, cycle counts with independent adjustment, shortages, forecast and internal purchase requests.',
    agents: ['inventory', 'automation'], mcpTools: ['search_parts', 'get_part_profile', 'get_stock_snapshot', 'get_job_part_requirements', 'get_part_request', 'get_inventory_blockers', 'get_reservations', 'get_movement_history', 'get_inbound_supply', 'search_approved_part_docs', 'get_forecast', 'get_procurement_request', 'draft_part_request', 'preview_reservation', 'preview_issue', 'preview_transfer', 'draft_purchase_request', 'draft_discrepancy_review', 'confirm_reservation', 'confirm_request_submission', 'confirm_transfer_request', 'confirm_purchase_request_submission'], feedsM01: 'Parts blockers, stock by site, reservations and shortages from the movement ledger.' },
  { id: 'M10', route: 'customers', nav: 'Customers & Sites', navAr: 'العملاء والمواقع', title: 'Customer & Site Management', group: 'Commercial', status: 'live',
    summary: 'Customer accounts, site directory, linked assets and jobs, service commitment settings.',
    agents: ['customer'], mcpTools: ['list_customers', 'get_customer_overview', 'list_customer_sites', 'get_site_context', 'get_customer_assets', 'get_customer_work', 'get_service_commitments', 'get_commitment_detail', 'get_customer_commitment_risks', 'get_customer_service_status', 'search_approved_agreement', 'get_communication_history', 'get_allowed_update_context', 'draft_account_briefing', 'draft_agreement_rule', 'preview_service_assignment', 'draft_escalation', 'draft_customer_update', 'draft_account_report', 'preview_internal_followup', 'preview_customer_update_draft', 'confirm_internal_followup', 'save_customer_update_draft'], feedsM01: 'Customers, sites and example SLA policies.' },
  { id: 'M11', route: 'customer-portal', nav: 'Customer Portal', navAr: 'بوابة العملاء', title: 'Customer Self-Service Portal', group: 'Commercial', status: 'live',
    summary: 'Service request form, own assets and requests, job progress, approved reports and notifications.',
    agents: ['customer'], mcpTools: ['get_my_portal_scope', 'get_my_equipment', 'get_my_equipment_detail', 'get_my_requests', 'get_my_request_status', 'get_my_request_thread', 'get_my_reports', 'get_my_notifications', 'search_customer_guidance', 'draft_customer_request', 'find_my_similar_requests', 'preview_request_submission', 'confirm_customer_request_submission', 'preview_request_reply', 'confirm_request_reply', 'preview_service_feedback', 'confirm_service_feedback', 'get_portal_case_queue'] },
  { id: 'M12', route: 'rental', nav: 'Rental', navAr: 'التأجير', title: 'Rental & Fleet Availability', group: 'Commercial', status: 'live',
    summary: 'Rental demand, deterministic allocation, availability calendar, handover/return, extensions, replacements, utilization and forecast.',
    agents: ['fleet'], mcpTools: ['list_rental_demands', 'get_rental_demand', 'search_fleet_candidates', 'get_asset_availability_calendar', 'get_allocation_constraints', 'get_rental_assignment', 'get_handover_return_history', 'get_fleet_conflicts', 'get_maintenance_constraints', 'get_fleet_forecast', 'search_approved_rental_policy', 'get_customer_visible_rental_status', 'draft_rental_demand', 'preview_rental_demand', 'confirm_rental_demand', 'preview_allocation', 'draft_extension_request', 'draft_replacement_plan', 'draft_handover_note', 'draft_return_summary', 'draft_fleet_report', 'draft_rental_customer_update'], feedsM01: 'Rental allocations linked to assets; handover/return use the shared asset state rules.' },
  { id: 'M13', route: 'reports', nav: 'Reports', navAr: 'التقارير', title: 'Reports & Operational Analytics', group: 'Insight & AI', status: 'pending',
    summary: 'Summary dashboards, report builder, filters, export and report history.',
    agents: ['reporting'], mcpTools: ['get_operational_metrics', 'compare_downtime', 'generate_report_draft'] },
  { id: 'M14', route: 'copilot', nav: 'AI Copilot', navAr: 'المساعد الذكي', title: 'AI Maintenance Copilot & Knowledge Base', group: 'Insight & AI', status: 'pending',
    summary: 'Global AI panel, conversation history, knowledge library, cited document viewer and action approval.',
    agents: ['operations', 'maintenance', 'technician'], mcpTools: ['search_knowledge'], feedsM01: 'Synthetic knowledge library used by RAG retrieval (global Copilot panel is available now in operations scope).' },
  { id: 'M15', route: 'intelligence', nav: 'Equipment Intelligence', navAr: 'ذكاء المعدات', title: 'AI Equipment Intelligence & Predictive Maintenance', group: 'Insight & AI', status: 'pending',
    summary: 'Risk queue, asset trends, repeat fault patterns, explainability and data quality.',
    agents: ['equipment_intel'], mcpTools: ['get_asset_event_history'], feedsM01: 'Rule-based repeat-fault signals (transparent, not predictive).' },
  { id: 'M16', route: 'automation', nav: 'Automation', navAr: 'الأتمتة', title: 'AI Agents, Automation & Notifications', group: 'Platform', status: 'pending',
    summary: 'Rules, triggers, runs, approval queue, notifications and exception log.',
    agents: ['automation'], mcpTools: [], feedsM01: 'Automation rules, run history and notifications.' },
  { id: 'M17', route: 'integrations', nav: 'Integrations', navAr: 'التكاملات', title: 'MCP, Fleet & External System Integrations', group: 'Platform', status: 'pending',
    summary: 'Connections, event log, asset mappings, sync runs, freshness and failed records.',
    agents: ['automation'], mcpTools: ['get_connection_status', 'list_sync_exceptions'], feedsM01: 'Simulated fleet gateway events and telemetry freshness.' },
  { id: 'M18', route: 'administration', nav: 'Administration', navAr: 'الإدارة', title: 'Administration, Security & Audit Trails', group: 'Platform', status: 'pending',
    summary: 'Users, roles, scopes, approval policies, settings, audit log, AI configuration and demo reset.',
    agents: [], mcpTools: [], feedsM01: 'Audit entries for every state change, MCP call and approval.' },
];

export const moduleById = (id: ModuleId) => MODULES.find((m) => m.id === id)!;
export const moduleByRoute = (route: string) => MODULES.find((m) => m.route === route);
