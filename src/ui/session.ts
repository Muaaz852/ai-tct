/**
 * Demo sign-in session: which seeded account is signed in, for 8 real hours, kept across refreshes.
 * Not authentication: there are no passwords, and every service still re-checks role, scope and account status.
 */
const KEY = 'tct-gse-demo:session';
export const SESSION_HOURS = 8;
export type SessionState = { state: 'valid'; userId: string } | { state: 'none' | 'expired' };

export function readSession(now = Date.now()): SessionState {
  try {
    const s = JSON.parse(localStorage.getItem(KEY) ?? 'null') as { userId?: string; expiresAt?: number; expired?: boolean } | null;
    if (!s) return { state: 'none' };
    if (s.expired || !s.userId || !(Number(s.expiresAt) > now)) return { state: 'expired' };
    return { state: 'valid', userId: s.userId };
  } catch { return { state: 'none' }; }
}
const notify = () => window.dispatchEvent(new Event('tct-session'));
export function startSession(userId: string, now = Date.now()) { localStorage.setItem(KEY, JSON.stringify({ userId, expiresAt: now + SESSION_HOURS * 3600_000 })); notify(); }
export function endSession() { localStorage.removeItem(KEY); notify(); }
