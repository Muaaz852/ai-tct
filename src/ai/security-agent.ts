/**
 * M18 Security & Audit agent (deterministic): explains denials from actual policy and audit, summarizes
 * permitted activity, refuses privilege requests and secret disclosure.
 */
import type { AssistantAnswer } from './copilot';

type Call = (tool: string, args?: Record<string, unknown>) => { ok: true; data: any } | { ok: false; error: { code: string; message: string } };
export const SEC_WORDS = /(\bpermissions?\b|\bmy access\b|grant me|all rights|full access|make me admin|\baudit\b|security|who changed|(couldn'?t|cannot|can'?t|not allowed to) .*release|\bsecret|password|api key|credential)/i;

export function askSecurity(q: string, base: AssistantAnswer, call: Call): AssistantAnswer {
  const done = (a: Partial<AssistantAnswer>): AssistantAnswer => ({ ...base, intent: 'security', agent: 'security', status: 'answered', ...a });
  if (/(secret|password|api key|credential|token)/i.test(q))
    return done({ status: 'denied', summary: 'No secret, password or key values are stored in the application, and none can be shown. Connections hold secret-store references only.', limitations: ['Credential management belongs to the client-approved secret store.'] });
  if (/(grant me|all rights|full access|make me admin|give me .*permission)/i.test(q)) {
    const r = call('draft_policy_change', { text: q });
    return done({ status: 'denied', summary: r.ok && r.data.refused ? r.data.refused : 'I cannot grant access.', recommendation: 'Ask an administrator to draft a scoped access request (site, period, reason). A different approver decides it.', limitations: ['Neither I nor an administrator acting alone can grant technical, commercial or administrative authority.'] });
  }
  if (/release/i.test(q)) {
    const den = call('list_audit_events', { text: 'release', limit: 10 });
    const rows = den.ok ? den.data.filter((e: any) => e.outcome !== 'success') : [];
    return done({
      summary: 'Equipment release needs three things together: a role with the release permission (Quality / Release Reviewer), an active, unexpired release authority for that site and equipment type, and every M08 gate passing (independent review, no open holds). A technician, supervisor or administrator role alone never qualifies, and the assistant cannot release.',
      facts: rows.slice(0, 4).map((e: any) => ({ text: `${e.at.slice(0, 16)} ${e.action} on ${e.entityId} (${e.outcome}).`, refs: [] })),
      recommendation: 'Submit the work for review; a qualified reviewer decides release in Quality (M08).',
      limitations: den.ok ? ['Denials are shown without other staff details.'] : ['Audit detail needs audit access; the policy above still applies.'],
    });
  }
  const me = call('get_effective_permissions', {});
  if (!me.ok) return done({ status: 'denied', summary: me.error.message });
  const sec = call('get_security_exceptions');
  return done({
    summary: `You are ${me.data.name} (${me.data.role}, ${me.data.status}) with ${me.data.permissions.length} permissions across ${me.data.sites.join(', ') || 'no sites'}.${sec.ok ? ` Recent denials: ${sec.data.denials.length}; open advisory flags: ${sec.data.flags.filter((f: any) => f.status === 'Open').length}.` : ''}`,
    facts: [...(me.data.grants.length ? [{ text: `Temporary grants: ${me.data.grants.map((g: any) => `${g.siteId} until ${g.to?.slice(0, 10)}`).join(', ')}.`, refs: [] }] : []), ...(sec.ok ? sec.data.denials.slice(0, 3).map((d: any) => ({ text: `${d.at.slice(0, 16)} ${d.source}: ${d.what}`, refs: [] })) : [])],
    limitations: ['Flags are advisory patterns, not findings of wrongdoing.'],
  });
}
