/**
 * Demo sign-in: pick a seeded account; each role opens its own permission-scoped workspace.
 * Suspended or revoked accounts (M18) are shown but cannot sign in.
 */
import { ArrowRight, Clock, ShieldCheck } from 'lucide-react';
import { useState } from 'react';
import { canAccessModule, ROLES } from '../../../domain/rbac';
import type { User } from '../../../domain/types';
import { MODULES } from '../../../modules/registry';
import { useApp, useDb } from '../../app-state';
import { SESSION_HOURS, startSession } from '../../session';

const initials = (n: string) => n.split(/\s+/).filter((w) => /^[A-Za-z]/.test(w)).map((w) => w[0]).slice(0, 2).join('').toUpperCase();
const portal = (u: User) => u.role === 'customer' ? 'Customer portal' : u.role === 'technician' ? 'Technician home (mobile-ready)' : u.role === 'auditor' ? 'Audit console (read-only)' : u.role === 'admin' ? 'Administration console' : 'Operations workspace';
export const landingRoute = (u: User) => u.role === 'customer' ? 'customer-portal' : u.role === 'admin' ? 'administration' : MODULES.find((m) => canAccessModule(u.role, m.id))!.route;

export function LoginPage({ expired }: { expired: boolean }) {
  const db = useDb();
  const { set } = useApp();
  const active = (u: User) => (u.status ?? 'Active') === 'Active';
  const [pick, setPick] = useState(db.users.find((u) => u.id === 'U-MM')?.id ?? db.users[0].id);
  const chosen = db.users.find((u) => u.id === pick)!;
  const signIn = () => { if (!active(chosen)) return; set({ userId: chosen.id }); location.hash = landingRoute(chosen); startSession(chosen.id); };
  return (
    <div className="login">
      <aside className="login-brand">
        <div className="login-logo"><div className="brand-mark" aria-hidden>TCT</div><div><b>TCT Operations</b><small>GSE maintenance, quality &amp; fleet operations</small></div></div>
        <div className="login-pitch">
          <h1>From breakdown to authorized release, in one connected workflow.</h1>
          <p>Fleet health, breakdowns, preventive maintenance, work orders, inspections, parts, rentals and customer service, with an AI copilot and governed automation built in for managers, technicians, reviewers and customers.</p>
        </div>
        <p className="login-note"><ShieldCheck size={14} />Prototype with synthetic data. No real credentials are used.</p>
      </aside>
      <main className="login-main">
        <form className="login-card" onSubmit={(e) => { e.preventDefault(); signIn(); }}>
          <h2>Demo sign-in</h2>
          <p className="faint">Choose a seeded user. Each role opens its own permission-scoped workspace.</p>
          {expired && <div className="login-expired" role="status"><Clock size={14} />Your session expired. Please sign in again.</div>}
          <div className="login-users" role="radiogroup" aria-label="Demo accounts">
            {db.users.map((u) => (
              <button type="button" key={u.id} role="radio" aria-label={`${u.name}, ${ROLES[u.role].label}`} aria-checked={pick === u.id} disabled={!active(u)} className="login-user" onClick={() => setPick(u.id)} onDoubleClick={() => { setPick(u.id); if (active(u)) { set({ userId: u.id }); location.hash = landingRoute(u); startSession(u.id); } }}>
                <span className="login-av" aria-hidden>{initials(u.name)}</span>
                <span className="login-who"><b>{u.name}</b><span>{ROLES[u.role].label}{u.customerScope ? ` · ${db.customers.find((c) => c.id === u.customerScope)?.name ?? u.customerScope}` : ''}</span><em>{active(u) ? portal(u) : `${u.status}: cannot sign in`}</em></span>
              </button>
            ))}
          </div>
          <button className="btn primary login-go" type="submit" disabled={!active(chosen)}>Sign in as {chosen.name}<ArrowRight size={15} /></button>
          <p className="faint login-foot">Sessions last {SESSION_HOURS} hours and survive a page refresh. Sign out clears the session.</p>
        </form>
      </main>
    </div>
  );
}
