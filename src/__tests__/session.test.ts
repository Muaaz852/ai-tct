import { expect, it, vi } from 'vitest';
import { endSession, readSession, SESSION_HOURS, startSession } from '../ui/session';

const mem = new Map<string, string>();
vi.stubGlobal('localStorage', { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => mem.set(k, v), removeItem: (k: string) => mem.delete(k), clear: () => mem.clear() });
vi.stubGlobal('window', { dispatchEvent: () => true });

it('demo session is valid for 8 hours, then reads as expired; sign-out clears it', () => {
  localStorage.clear();
  expect(readSession().state).toBe('none');
  const t = 1_000_000;
  startSession('U-QA', t);
  expect(readSession(t + 1000)).toEqual({ state: 'valid', userId: 'U-QA' });
  expect(readSession(t + SESSION_HOURS * 3600_000 + 1).state).toBe('expired');
  endSession();
  expect(readSession().state).toBe('none');
});
