/**
 * M17 seed: the connection registry. The fleet gateway is a labelled mock adapter (fgw.v1) mapped to the
 * existing assets through the M02 mappings; every other potential integration is Not connected with its
 * discovery note. No vendor connection, endpoint or credential value is stored.
 */
import { SCHEMA } from '../domain/integrations';
import type { DB, IntegrationConnection } from '../domain/types';

const NC = (id: string, name: string, kind: IntegrationConnection['kind'], note: string, caps: string[]): IntegrationConnection =>
  ({ id, name, kind, mode: 'Not connected', health: 'n/a', note, state: 'Draft', writeBack: 'Disabled', capabilities: caps.map((name) => ({ name, state: 'Pending verification' as const })), version: 1 });

export function extendWithM17(db: DB) {
  db.sourceEvents ??= []; db.syncRuns ??= []; db.reconCases ??= []; db.connectorCommands ??= []; db.disabledTools ??= [];
  const f = db.integrations.find((i) => i.id === 'INT-FLEET');
  if (f && !f.state) Object.assign(f, {
    state: 'Active', sourceId: 'fleet-gateway-mock', ownerRole: 'maint_manager', scope: 'ALL', endpointRef: 'mock://fleet-gateway (local fixtures)', credentialRef: 'secret-store://integrations/int-fleet (not provisioned: mock)',
    schemaVersion: SCHEMA, writeBack: 'Disabled', cursor: 0, lastHeartbeatAt: f.lastSyncAt, lastAcceptedAt: f.lastSyncAt, version: 1,
    capabilities: [{ name: 'Read asset meter hours', state: 'Verified (mock)' }, { name: 'Read fault alerts', state: 'Verified (mock)' }, { name: 'Read location / status observations', state: 'Verified (mock)' }, { name: 'Webhook signature verification', state: 'Pending verification' }, { name: 'Write-back of any kind', state: 'Unsupported' }],
    syncPolicy: { cadenceMinutes: 15, pageSize: 6, maxRetries: 3, maxPayloadBytes: 2048 },
    note: 'Mock adapter reading synthetic fgw.v1 fixtures. The real ADVEEZ / TCT fleet system, its API, schema, cadence and access are not confirmed and not connected.' });
  const add = (c: IntegrationConnection) => { const x = db.integrations.find((i) => i.id === c.id); if (!x) db.integrations.push(c); else if (!x.state) Object.assign(x, { ...c, name: x.name, note: c.note }); };
  add(NC('INT-ERP', 'ERP / parts and stock', 'ERP', 'Candidate source of parts master and stock snapshots; M09 keeps transactions. No purchase or price assumed. Discovery required.', ['Read parts master', 'Read stock snapshot']));
  add(NC('INT-MSG', 'Messaging provider', 'Email/SMS', 'M16 routes in-app only; email, WhatsApp and push are not configured and SMS is a sandbox. No fake sends.', ['Send email', 'Delivery status']));
  add(NC('INT-CRM', 'Customer / CRM', 'CRM', 'Verified account, site and contact references only; never grants portal access or approves agreements.', ['Read accounts', 'Read contacts']));
  add(NC('INT-DOC', 'Document repository', 'Documents', 'Approved file revisions and metadata for M14 review and indexing. Discovery required.', ['Read document metadata']));
  add(NC('INT-IDP', 'Identity provider', 'Identity', 'M18 verified identities and scopes; actual provider discovery required.', ['Read identities', 'Read groups']));
  add(NC('INT-RPT', 'Reporting export', 'Reporting', 'M13 scoped reports to approved destinations only; no unrestricted data dump.', ['Push scheduled report']));
}
