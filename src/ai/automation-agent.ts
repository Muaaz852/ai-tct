/**
 * M16 Automation agent (deterministic): explains runs and failures from MCP results, turns a
 * request into a typed draft rule (never active), and refuses prohibited automation.
 */
import type { AssistantAnswer } from './copilot';

type Call = (tool: string, args?: Record<string, unknown>) => { ok: true; data: any } | { ok: false; error: { code: string; message: string } };
export const AUTO_WORDS = /(automation|automate|automatically|\brule\b|notification (fail|not|didn)|why did .*notif|run history|dead.?letter|approval inbox)/i;

export function askAutomation(q: string, base: AssistantAnswer, call: Call): AssistantAnswer {
  const done = (a: Partial<AssistantAnswer>): AssistantAnswer => ({ ...base, intent: 'automation', agent: 'automation', status: 'answered', ...a });
  if (/(when|whenever|automatically|create a rule|set up a rule|every day|each morning)/i.test(q) && !/why/i.test(q)) {
    const r = call('draft_automation_rule', { text: q });
    if (!r.ok) return done({ status: 'denied', summary: r.error.message });
    if (r.data.refused) return done({ status: 'denied', summary: `That cannot be automated. ${r.data.refused}`, recommendation: r.data.suggestion, limitations: ['Prohibited actions stay with the responsible person.'] });
    const s = r.data.spec;
    return done({ status: r.data.ok ? 'answered' : 'limited', summary: `Draft rule (not active): when "${s.trigger ?? 'unknown trigger'}", ${s.steps.map((x: any) => `${x.type}${x.toRole ? ` → ${x.toRole}` : ''}`).join(', ')}. Unknown conditions go to manual review.`,
      facts: (r.data.errors as string[]).map((e) => ({ text: e, refs: [] })), recommendation: 'Save it as a draft in Automation › Rule builder, dry-run it, then submit for an owner to approve. It does nothing until approved.', limitations: ['The engine, not the assistant, evaluates conditions and permissions.'] });
  }
  if (/notif|deliver|sent|email|sms/i.test(q)) {
    const r = call('get_notification_history');
    if (!r.ok) return done({ status: 'denied', summary: r.error.message });
    const notSent = r.data.deliveries.filter((d: any) => d.status !== 'Delivered (in-app)');
    return done({ summary: notSent.length ? `${notSent.length} delivery attempt(s) were not confirmed: ${notSent.slice(-3).map((d: any) => `${d.channel} ${d.status}`).join('; ')}.` : 'All recorded deliveries were in-app and delivered.',
      facts: r.data.channels.map((c: any) => ({ text: `${c.channel}: ${c.state}. ${c.note}`, refs: [] })), limitations: ['Unconfigured channels never send; no delivery receipt is invented.'] });
  }
  const r = call('get_run_history', {});
  if (!r.ok) return done({ status: 'denied', summary: r.error.message });
  const bad = r.data.filter((x: any) => !['Succeeded', 'Skipped'].includes(x.state));
  const ex = call('get_pending_approvals');
  return done({ summary: `${r.data.length} automation run(s) in your scope; ${bad.length} need attention${ex.ok ? `, ${ex.data.length} approval(s) pending` : ''}.`,
    facts: bad.slice(-5).map((x: any) => ({ text: `${x.id} ${x.rule}: ${x.state}${x.reason ? ` (${x.reason})` : ''}`, refs: [{ kind: 'autoRun' as const, id: x.id }] })), recommendation: bad.length ? 'Open Automation › Exceptions or Runs for the step trace.' : undefined, limitations: ['Counts come from recorded runs only.'] });
}
