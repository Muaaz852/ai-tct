/**
 * Shared data store (prototype adapter). One normalized DB object, persisted to
 * browser localStorage so edits survive refresh. All writes go through
 * `transact`, which appends audit entries atomically with the change.
 * Production: replace with the application API (see contracts.ts).
 */
import { nowISO, setClock } from '../domain/clock';
import type { AuditEntry, DB, User } from '../domain/types';
import { buildSeed, SCHEMA_VERSION } from './seed';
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
import { syncSignals } from '../domain/intelligence';
import { deriveEvents } from '../domain/automation';
import { syncCommitments } from '../domain/customers';
import { extendWithM18 } from './seed-admin';
import { fingerprint } from '../domain/knowledge';
import { activeAccount, setRoleOverrides } from '../domain/rbac';
import { ActionError } from '../services/errors';

/** M18 append-only chain: each entry carries the previous entry's hash, so edits or deletions are detectable. */
function chain(d: DB, entries: AuditEntry[]) {
  let prev = d.audit.at(-1)?.hash ?? 'genesis';
  for (const e of entries) { e.prevHash = prev; e.hash = fingerprint(JSON.stringify({ ...e, hash: undefined })); prev = e.hash; }
}

const KEY = 'tct-gse-demo:db';
type Listener = () => void;

let db: DB = load();
setRoleOverrides(db.roleChanges);
let version = 0;
const listeners = new Set<Listener>();

function load(): DB {
  try {
    const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(KEY) : null;
    if (raw) {
      const parsed = JSON.parse(raw) as DB;
      // M05 install keeps the user's M01–M04 demo changes: v14 data gains the M05 extension in place.
      if (parsed.schemaVersion === 14) { extendWithM05(parsed); parsed.schemaVersion = 15; }
      if (parsed.schemaVersion === 15) { setClock(parsed.clockMs); extendWithM06(parsed); parsed.schemaVersion = 16; }
      if (parsed.schemaVersion === 16) { setClock(parsed.clockMs); extendWithM07(parsed); parsed.schemaVersion = 17; }
      if (parsed.schemaVersion === 17) { setClock(parsed.clockMs); extendWithM08(parsed); parsed.schemaVersion = 18; }
      if (parsed.schemaVersion === 18) { setClock(parsed.clockMs); extendWithM09(parsed); parsed.schemaVersion = 19; }
      if (parsed.schemaVersion === 19) { setClock(parsed.clockMs); extendWithM10(parsed); parsed.schemaVersion = 20; }
      if (parsed.schemaVersion === 20) { setClock(parsed.clockMs); extendWithM11(parsed); parsed.schemaVersion = 21; }
      if (parsed.schemaVersion === 21) { setClock(parsed.clockMs); extendWithM12(parsed); parsed.schemaVersion = 22; }
      if (parsed.schemaVersion === 22) { setClock(parsed.clockMs); extendWithM13(parsed); parsed.schemaVersion = 23; }
      if (parsed.schemaVersion === 23) { setClock(parsed.clockMs); extendWithM14(parsed); parsed.schemaVersion = 24; }
      if (parsed.schemaVersion === 24) { setClock(parsed.clockMs); extendWithM15(parsed); parsed.schemaVersion = 25; }
      if (parsed.schemaVersion === 25) { setClock(parsed.clockMs); extendWithM16(parsed); parsed.schemaVersion = 26; }
      if (parsed.schemaVersion === 26) { setClock(parsed.clockMs); extendWithM17(parsed); parsed.schemaVersion = 27; }
      if (parsed.schemaVersion === 27) { setClock(parsed.clockMs); extendWithM18(parsed); parsed.schemaVersion = SCHEMA_VERSION; }
      if (parsed.schemaVersion === SCHEMA_VERSION) {
        setClock(parsed.clockMs);
        return parsed;
      }
    }
  } catch {
    /* corrupted or unavailable storage → reseed */
  }
  const fresh = buildSeed(Date.now());
  setClock(fresh.clockMs);
  return fresh;
}

function persist() {
  try {
    localStorage.setItem(KEY, JSON.stringify(db));
  } catch {
    /* storage unavailable: state remains in memory for this session */
  }
}

export const store = {
  get: (): DB => db,
  version: () => version,
  subscribe(fn: Listener) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  },
  /** Run a mutation and record audit entries in the same commit. */
  transact<T>(actor: Pick<User, 'id' | 'role'>, via: AuditEntry['via'], fn: (d: DB, audit: (a: Omit<AuditEntry, 'id' | 'at' | 'actorUserId' | 'actorRole' | 'via'>) => void) => T): T {
    if (db.users.some((u) => u.id === actor.id) && !activeAccount(db, actor.id)) throw new ActionError('unauthorized', 'This account is suspended or revoked. No change was made.');
    const draft = structuredClone(db);
    const entries: AuditEntry[] = [];
    const result = fn(draft, (a) =>
      entries.push({ ...a, id: nextId(draft, 'AUD', 6), at: nowISO(), actorUserId: actor.id, actorRole: actor.role, via }),
    );
    syncCommitments(draft, draft.clockMs); // M10 projection: commitments follow every committed change
    syncSignals(draft, draft.clockMs); // M15: advisory signals re-evaluated on every committed change (idempotent)
    deriveEvents(draft); // M16 outbox: new domain facts become queued trigger events in the same commit
    chain(draft, entries);
    draft.audit.push(...entries);
    draft.dataVersion++;
    setClock(draft.clockMs);
    db = draft;
    setRoleOverrides(db.roleChanges);
    version++;
    persist();
    listeners.forEach((l) => l());
    afterCommit.forEach((h) => h());
    return result;
  },
  /** M16: run after each operational commit (the automation engine drains its queue here). */
  onCommit(fn: () => void) { afterCommit.add(fn); return () => afterCommit.delete(fn); },
  /**
   * Record-keeping writes that do not change operational data (action previews,
   * MCP trace, briefings, read flags, rejected-attempt audit). They do not bump
   * dataVersion, so previewing and cancelling never changes any total (AC11).
   */
  meta<T>(actor: Pick<User, 'id' | 'role'>, via: AuditEntry['via'], fn: (d: DB, audit: (a: Omit<AuditEntry, 'id' | 'at' | 'actorUserId' | 'actorRole' | 'via'>) => void) => T): T {
    if (via !== 'System' && db.users.some((u) => u.id === actor.id) && !activeAccount(db, actor.id)) throw new ActionError('unauthorized', 'This account is suspended or revoked. No change was made.');
    const draft = structuredClone(db);
    const entries: AuditEntry[] = [];
    const result = fn(draft, (a) =>
      entries.push({ ...a, id: nextId(draft, 'AUD', 6), at: nowISO(), actorUserId: actor.id, actorRole: actor.role, via }),
    );
    chain(draft, entries);
    draft.audit.push(...entries);
    db = draft;
    setRoleOverrides(db.roleChanges);
    version++;
    persist();
    listeners.forEach((l) => l());
    return result;
  },
  reset() {
    db = buildSeed(Date.now());
    setRoleOverrides(db.roleChanges);
    setClock(db.clockMs);
    version++;
    persist();
    listeners.forEach((l) => l());
  },
  /** Test helper: replace state without persistence side effects. */
  _replace(next: DB) {
    db = next;
    setRoleOverrides(db.roleChanges);
    setClock(next.clockMs);
    version++;
  },
  /** Recompute views from the store without changing data (Refresh). */
  touch() {
    version++;
    listeners.forEach((l) => l());
  },
};

const afterCommit = new Set<() => void>();
const PAD: Record<string, number> = { WO: 3, F: 3, N: 3, AUD: 6, MCP: 5, FU: 3, AP: 3, PV: 4, BRF: 3, RUN: 4, DT: 4, TE: 4, MO: 5, MAP: 4, ASG: 4, TR: 3, OBS: 3, IMP: 3, DQ: 3, RPT: 4, IO: 4, TRG: 3, ESC: 3, EV: 4, COR: 3, CU: 3, PI: 3, EN: 4, PSP: 4, PCM: 4, PXE: 4, PRN: 4, EVD: 4, LAB: 4, HLD: 3, SUB: 3, QV: 4, QF: 3, QD: 3, INS: 3, REL: 3, EH: 3, BK: 4, MV: 5, RSV: 4, ITR: 3, RCV: 3, CNT: 3, PRQ: 3, CMT: 4, CEV: 4, SVE: 4, CMD: 3, CUS: 2, PAU: 3, MSG: 4, PUB: 3, FB: 3, RD: 3, HO: 3, RNT: 4, IDX: 3, FBK: 3, SQ: 3, CNV: 4, EVR: 3, SIG: 3, IC: 3, EVT: 4, ARN: 4, APR: 3, AEX: 3, DLV: 4, SRC: 4, SYN: 3, RC: 3, XCMD: 3, ACR: 3, SG: 3, RCH: 3, CFG: 3, SEC: 3, BKP: 3 };
export function nextId(d: DB, prefix: string, pad?: number): string {
  d.counters[prefix] = (d.counters[prefix] ?? 0) + 1;
  return `${prefix}-${String(d.counters[prefix]).padStart(pad ?? PAD[prefix] ?? 4, '0')}`;
}
