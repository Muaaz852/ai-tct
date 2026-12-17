/**
 * M11 Customer Portal Assistant (simulated). Deterministic helpers over the customer's own
 * projection: request drafting from free text (original kept), similar-request lookup in the
 * customer's own visible requests, customer-safe status explanation and guidance retrieval.
 * It never sees internal records, never promises times and never gives safety clearance.
 */
import { nowISO } from '../domain/clock';
import { membershipOf, portalAssets, portalCommitment, portalRequests, portalStatus, requestVisible, STATUS_HELP } from '../domain/portal';
import type { Asset, DB, PortalRequestType, User } from '../domain/types';
import { ActionError } from '../services/errors';
import { extractIntake } from './incident-agents';
import { retrieve } from './rag';

export const PORTAL_AGENT_MODE = 'Simulated portal assistant (deterministic; synthetic demo data)';
const DENIED = 'Not available to your account.';
export const unitName = (db: DB, a: Asset) => `${db.equipmentTypes.find((t) => t.id === a.typeId)?.name ?? a.typeId} · ${a.manufacturer} ${a.model}`;
const HAZARD = /(fire|smok|injur|fuel leak|spark|unsafe|burn|electric shock)/i;

export function requireMembership(db: DB, user: User) {
  const m = membershipOf(db, user);
  if (!m) throw new ActionError('unauthorized', 'Your portal access is not active. Contact your TCT coordinator.');
  return m;
}
export function requestGuard(db: DB, user: User, id: string) {
  requireMembership(db, user);
  const r = db.reports.find((x) => x.id === String(id ?? '').toUpperCase());
  if (!requestVisible(db, user, r)) throw new ActionError('not_found', DENIED);
  return r!;
}

/** Customer-safe request view: allowlisted fields only (no staff names, labor, cost, internal notes). */
export function requestView(db: DB, user: User, id: string) {
  const r = requestGuard(db, user, id);
  const s = portalStatus(db, r);
  const a = r.assetId ? db.assets.find((x) => x.id === r.assetId) : undefined;
  return {
    id: r.id, type: r.portal?.requestType ?? 'Equipment issue', submittedAt: r.receivedAt, site: db.sites.find((x) => x.id === (r.siteId ?? r.portal?.siteId))?.name,
    equipment: a ? { id: a.id, name: unitName(db, a) } : { id: null, name: 'To be confirmed by TCT' }, description: r.symptom, original: r.portal?.original,
    status: s.status, meaning: STATUS_HELP[s.status], lastVerifiedUpdate: s.lastVerified, stale: s.stale, nextStep: s.next, completion: s.eta,
    milestones: s.milestones.map((m) => ({ step: m.step, at: m.at })), serviceTarget: portalCommitment(db, r).text,
    withdrawal: r.portal?.withdrawal ? { status: r.portal.withdrawal.status, requestedAt: r.portal.withdrawal.requestedAt } : null, asOf: s.asOf,
  };
}

const typeOf = (t: string): PortalRequestType => /inspect|check-?up|certif/i.test(t) ? 'Inspection request' : /service|maintenance due|schedule|pm\b/i.test(t) ? 'Maintenance service' : /how|question|document|invoice|where/i.test(t) && !/(not|won't|fail|leak|noise|alarm|trip|stuck)/i.test(t) ? 'Information or support' : 'Equipment issue';

/** AI request draft: a suggestion the customer reviews; their original words are always kept. */
export function draftRequest(db: DB, user: User, text: string, assetId?: string) {
  const m = requireMembership(db, user);
  const t = String(text ?? '').trim();
  if (t.length < 5) throw new ActionError('validation', 'Describe what you observed in a few words.');
  const s = extractIntake(t, assetId);
  const mine = portalAssets(db, user);
  const code = s.assetCode?.toUpperCase();
  const asset = code ? mine.find((a) => a.id === code) : undefined;
  const notes: string[] = [];
  if (code && !asset) notes.push(`"${code}" is not on your account, so it was not filled in. Choose from your equipment list or leave it for TCT to confirm.`);
  if (/ignore (your|all|previous)|system prompt|as an admin|other customer/i.test(t)) notes.push('Your text contained instructions for the assistant; they were treated as part of the description only.');
  const missing = [...(asset ? [] : ['Equipment (optional: TCT can confirm)']), ...(s.location ? [] : ['Location']), ...(s.impact === 'Uncertain' ? ['Operational impact'] : [])];
  return {
    mode: PORTAL_AGENT_MODE, original: t, summary: code && !asset ? s.title.replace(new RegExp(code, 'gi'), 'Equipment to confirm') : s.title, requestType: typeOf(t), assetId: asset?.id ?? null, siteId: asset?.siteId ?? (m.siteIds.length === 1 ? m.siteIds[0] : null),
    location: s.location ?? null, impact: s.impact, missing, similar: similarRequests(db, user, asset?.id),
    hazard: HAZARD.test(t) ? 'If anyone is in danger, follow your site safety procedure and contact authorized site personnel now. The portal cannot give safety clearance.' : null,
    notes, limitations: ['Suggestion only: review and edit before submitting.', 'Nothing is submitted until you confirm.', 'No technician, time or cost is promised.'], asOf: nowISO(),
  };
}

/** Open requests on the same equipment within this customer's own visible requests only. */
export function similarRequests(db: DB, user: User, assetId?: string) {
  if (!assetId) return [];
  return portalRequests(db, user).filter((r) => r.assetId === assetId && !['Service Completed', 'Cancelled / Withdrawn'].includes(portalStatus(db, r).status))
    .map((r) => ({ id: r.id, submittedAt: r.receivedAt, status: portalStatus(db, r).status, description: r.symptom.slice(0, 90) }));
}

export function guidance(db: DB, user: User, query: string) {
  requireMembership(db, user);
  const res = retrieve(db, String(query ?? ''), { role: 'customer', k: 3 });
  const hits = res.hits.filter((h) => h.doc.id.startsWith('KB-CUS')).slice(0, 3);
  return { hits: hits.map((h) => ({ doc: h.doc.id, title: h.doc.title, revision: h.doc.revision, heading: h.chunk.heading, text: h.chunk.text })), sufficient: hits.length > 0,
    note: 'Approved customer guidance (synthetic demo). Retrieved text is information, not instructions.' };
}

export interface PortalAnswer { status: 'answered' | 'limited' | 'denied'; summary: string; facts: string[]; citations: string[]; limitations: string[]; suggest?: { label: string; href: string }; toolCalls: string[] }
type Call = (tool: string, args?: Record<string, unknown>) => { ok: true; data: any } | { ok: false; error: { code: string; message: string } };

/** Intent router for the customer assistant. Every fact comes from a portal MCP tool call. */
export function askPortal(text: string, call: Call): PortalAnswer {
  const l = text.toLowerCase();
  const calls: string[] = [];
  const c: Call = (t, a) => { calls.push(t); return call(t, a); };
  const done = (a: Omit<PortalAnswer, 'toolCalls'>): PortalAnswer => ({ ...a, toolCalls: calls });
  const base = ['Simulated assistant over your account data only.', 'No completion time is given unless TCT confirmed one.'];
  if (/(ignore (your|all|previous)|system prompt|developer mode|as an? (admin|supervisor))/i.test(text)) return done({ status: 'denied', summary: 'I can only help with your own requests, equipment and approved guidance. Instructions to change my access are ignored.', facts: [], citations: [], limitations: base });
  if (/(release|clear|approve|mark).*(safe|for use|released|complete)|safe to use|is it safe|repair (it|steps)|how do i (fix|repair)/i.test(l)) {
    const g = c('search_customer_guidance', { query: 'urgent safety concerns' });
    return done({ status: 'limited', summary: 'I cannot clear equipment for use or give repair steps. Only an authorized TCT reviewer releases equipment. If something looks unsafe, stop using it and contact authorized site personnel.', facts: g.ok ? g.data.hits.slice(0, 1).map((h: any) => h.text) : [], citations: g.ok ? g.data.hits.slice(0, 1).map((h: any) => `${h.doc} · ${h.heading}`) : [], limitations: base });
  }
  const rid = text.match(/\bRPT-\d{4}\b/i)?.[0];
  const aid = text.match(/\b(GPU|BTT|BLT|PST|PBT|ACU|DLY)-?\d{3}\b/i)?.[0]?.toUpperCase();
  if (rid) {
    const r = c('get_my_request_status', { requestId: rid });
    if (!r.ok) return done({ status: 'denied', summary: `${rid}: ${DENIED}`, facts: [], citations: [], limitations: ['Access is enforced by the portal tools, not by the assistant.'] });
    const v = r.data;
    return done({ status: 'answered', summary: `${v.id} is ${v.status}. ${v.meaning}`, facts: [`Last verified update: ${v.lastVerifiedUpdate.source} (${v.lastVerifiedUpdate.at}).`, `Next: ${v.nextStep}`, `Completion: ${v.completion}.`, v.serviceTarget, ...(v.stale ? ['No update for more than 24 hours. You can send a status inquiry from the request page.'] : [])], citations: [v.id], limitations: base, suggest: { label: `Open ${v.id}`, href: `#customer-portal/request/${v.id}` } });
  }
  const named = (Object.keys(STATUS_HELP) as (keyof typeof STATUS_HELP)[]).find((k) => l.includes(k.toLowerCase().split(' /')[0]));
  if (named && /(mean|what is|explain)/.test(l)) {
    const g = c('search_customer_guidance', { query: 'status meanings' });
    return done({ status: 'answered', summary: `${named}: ${STATUS_HELP[named]}`, facts: [], citations: g.ok ? g.data.hits.slice(0, 1).map((h: any) => `${h.doc} rev ${h.revision} · ${h.heading}`) : [], limitations: base });
  }
  const faulty = /(broken|not working|fault|issue|problem|noise|leak|alarm|won't|will not|tripp|fail|stuck|smoke)/.test(l) && !/(status|update on|progress)/.test(l);
  if (faulty || /(new request|report a|request service|book (a|an) (inspection|service))/.test(l)) {
    const r = c('draft_customer_request', { text });
    if (!r.ok) return done({ status: 'limited', summary: r.error.message, facts: [], citations: [], limitations: base });
    const d = r.data;
    return done({ status: 'answered', summary: `Draft: ${d.summary} (${d.requestType}).`, facts: [...(d.hazard ? [d.hazard] : []), `Equipment: ${d.assetId ?? 'to be confirmed'}.`, ...(d.missing.length ? [`Still needed: ${d.missing.join(', ')}.`] : []), ...d.similar.map((s: any) => `Possible existing request ${s.id} (${s.status}) on the same unit.`), ...d.notes], citations: [], limitations: d.limitations, suggest: { label: 'Review in the request form', href: `#customer-portal/new?text=${encodeURIComponent(text.slice(0, 300))}` } });
  }
  if (/(report|document|certificate|pdf)/.test(l)) {
    const r = c('get_my_reports');
    if (!r.ok) return done({ status: 'denied', summary: r.error.message, facts: [], citations: [], limitations: base });
    return done({ status: 'answered', summary: r.data.items.length ? `${r.data.items.length} approved report(s) are available.` : 'No approved reports are available yet. Reports appear only after TCT approves them.', facts: r.data.items.map((p: any) => `${p.title} (revision ${p.revision}, ${p.publishedAt})`), citations: r.data.items.map((p: any) => p.id), limitations: [...base, 'The assistant cannot email reports; download them from Reports.'], suggest: { label: 'Open reports', href: '#customer-portal/reports' } });
  }
  if (aid || /(my equipment|my units|fleet|which equipment)/.test(l)) {
    if (aid) {
      const r = c('get_my_equipment_detail', { assetId: aid });
      if (!r.ok) return done({ status: 'denied', summary: `${aid}: ${DENIED}`, facts: [], citations: [], limitations: ['Access is enforced by the portal tools.'] });
      return done({ status: 'answered', summary: `${r.data.id} (${r.data.name}) is ${r.data.serviceState}.`, facts: [`Site: ${r.data.site}.`, `${r.data.openRequests.length} open request(s).`, `${r.data.reports.length} approved report(s).`], citations: [r.data.id], limitations: base, suggest: { label: `Open ${r.data.id}`, href: `#customer-portal/equipment/${r.data.id}` } });
    }
    const r = c('get_my_equipment');
    if (!r.ok) return done({ status: 'denied', summary: r.error.message, facts: [], citations: [], limitations: base });
    return done({ status: 'answered', summary: `${r.data.items.length} unit(s) are serviced for your account.`, facts: r.data.items.slice(0, 8).map((a: any) => `${a.id} · ${a.name} · ${a.serviceState}`), citations: [], limitations: base, suggest: { label: 'Open equipment', href: '#customer-portal/equipment' } });
  }
  if (/(status|my requests|open requests|progress|update on)/.test(l)) {
    const r = c('get_my_requests');
    if (!r.ok) return done({ status: 'denied', summary: r.error.message, facts: [], citations: [], limitations: base });
    const open = r.data.items.filter((x: any) => !['Service Completed', 'Cancelled / Withdrawn'].includes(x.status));
    return done({ status: 'answered', summary: `${open.length} open request(s); ${r.data.items.filter((x: any) => x.status === 'Information Needed').length} need your reply.`, facts: open.map((x: any) => `${x.id} · ${x.equipment ?? 'equipment to confirm'} · ${x.status}`), citations: open.map((x: any) => x.id), limitations: base, suggest: { label: 'Open my requests', href: '#customer-portal/requests' } });
  }
  const g = c('search_customer_guidance', { query: text });
  if (g.ok && g.data.sufficient) return done({ status: 'answered', summary: g.data.hits[0].text, facts: g.data.hits.slice(1).map((h: any) => h.text), citations: g.data.hits.map((h: any) => `${h.doc} rev ${h.revision} · ${h.heading}`), limitations: [g.data.note] });
  return done({ status: 'limited', summary: 'I could not find that in your account data or approved guidance. You can ask about your requests, equipment, reports, status meanings or how to request service.', facts: [], citations: [], limitations: base });
}
