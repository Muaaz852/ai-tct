/**
 * M18 screens: administration overview, users and accounts, roles and permission matrix, site scope,
 * delegated authority and approvals, settings history, security activity, unified audit explorer, AI
 * governance, integration health, retention and backup, and the demo environment console. Every
 * figure comes from the store; grants take effect only after a second person approves them.
 */
import { Activity, Bot, Database, FileSearch, Gauge, KeyRound, LayoutDashboard, MapPinned, RotateCcw, Settings2, ShieldAlert, Users } from 'lucide-react';
import { useMemo, useState } from 'react';
import { toolCatalog } from '../../../ai/mcp';
import { fmtDateTime } from '../../../domain/clock';
import { freshness } from '../../../domain/integrations';
import { can, GRANTABLE, PERM_LIST, ROLES, type Permission } from '../../../domain/rbac';
import type { AccessKind, RoleId } from '../../../domain/types';
import { closeSecurityFlag, configValue, decideAccess, demoReset, draftAccess, effectiveAccess, exportAudit, revokeAuthority, revokeScopeGrant, rollbackRoleChange, scanSecurity, securityEvents, setAccountStatus, snapshotAndVerify, verifyAuditChain } from '../../../services/admin';
import { toActionError } from '../../../services/errors';
import { useApp, useDb } from '../../app-state';
import { DemoBadge, PageTitle, TabsNav } from '../equipment/common';
import { kpi } from '../inventory/common';

const I = { size: 14, strokeWidth: 1.6 };
const TABS = [
  { route: 'administration', label: 'Overview', icon: <LayoutDashboard {...I} /> },
  { route: 'administration/audit', label: 'Audit explorer', icon: <FileSearch {...I} /> },
  { route: 'administration/users', label: 'Users', icon: <Users {...I} /> },
  { route: 'administration/approvals', label: 'Access approvals', icon: <KeyRound {...I} /> },
  { route: 'administration/security', label: 'Security activity', icon: <ShieldAlert {...I} /> },
  { route: 'administration/roles', label: 'Roles & permissions', icon: <KeyRound {...I} /> },
  { route: 'administration/scope', label: 'Site scope', icon: <MapPinned {...I} /> },
  { route: 'administration/settings', label: 'Settings history', icon: <Settings2 {...I} /> },
  { route: 'administration/ai', label: 'AI governance', icon: <Bot {...I} /> },
  { route: 'administration/health', label: 'Health', icon: <Gauge {...I} /> },
  { route: 'administration/backup', label: 'Retention & backup', icon: <Database {...I} /> },
  { route: 'administration/demo', label: 'Demo console', icon: <RotateCcw {...I} /> },
];
const ADMIN_ONLY = ['administration/users', 'administration/approvals', 'administration/roles', 'administration/scope', 'administration/demo'];
const Tabs = ({ current, counts }: { current: string; counts?: Record<string, number> }) => {
  const { user } = useApp();
  const items = !can(user.role, 'admin.view') ? TABS.filter((t) => t.route === 'administration/approvals') : TABS.filter((t) => user.role !== 'auditor' || !ADMIN_ONLY.includes(t.route));
  return <TabsNav label="Administration sections" current={current} items={items.map((t) => ({ ...t, count: counts?.[t.route] || undefined }))} primary={5} />;
};
const Strip = () => <DemoBadge note="Administration demo: synthetic local accounts and role switching, not a production identity provider. No SSO, MFA, encryption at rest, certification or production backup is claimed. Grants take effect only after a second, eligible person approves them." />;
const St = ({ s }: { s: string }) => <span className={`badge ${['Active', 'Approved', 'Passed', 'Succeeded', 'Closed', 'verified', 'Fresh'].includes(s) ? 'st-Available' : ['Superseded', 'Rolled back', 'Revoked', 'Expired', 'Rejected', 'Not configured', 'Not connected'].includes(s) ? 'tel-na' : ['Pending', 'Open', 'Suspended', 'Not yet effective', 'Stale', 'Low'].includes(s) ? 'sev-Medium' : 'sev-High'}`}>{s}</span>;
const useErr = () => { const { toast } = useApp(); return (fn: () => unknown, ok?: string) => { try { fn(); if (ok) toast('ok', ok); } catch (e) { toast('err', toActionError(e).message); } }; };
const who = (db: ReturnType<typeof useDb>, id?: string) => db.users.find((u) => u.id === id)?.name ?? id ?? '—';

function Overview() {
  const db = useDb();
  const chain = useMemo(() => verifyAuditChain(db), [db]);
  const pending = db.accessRequests.filter((r) => r.status === 'Pending');
  const at = db.clockMs;
  const expiring = db.authorities.filter((a) => !a.revokedAt && Date.parse(a.expiresAt) > at && Date.parse(a.expiresAt) - at < 30 * 86400000);
  return (
    <div className="page eq bd">
      <PageTitle icon={<LayoutDashboard size={20} strokeWidth={1.5} />} title="Administration overview" sub={`Environment: ${db.environment === 'demo-synthetic' ? 'Demo (synthetic data)' : 'Production'} · ${db.users.length} demo accounts · ${Object.keys(ROLES).length} roles`} />
      <Tabs current="administration" counts={{ 'administration/approvals': pending.length, 'administration/security': db.securityFlags.filter((f) => f.status === 'Open').length }} />
      <Strip />
      <section className="kpis eq-kpis" aria-label="Governance status">
        {kpi('Active accounts', db.users.filter((u) => (u.status ?? 'Active') === 'Active').length, `${db.users.filter((u) => u.status === 'Suspended').length} suspended · ${db.users.filter((u) => u.status === 'Revoked').length} revoked`, '#administration/users')}
        {kpi('Pending access requests', pending.length, 'Need a second approver', '#administration/approvals')}
        {kpi('Temporary scope grants', db.scopeGrants.filter((g) => g.status === 'Active').length, 'Effective-dated', '#administration/scope')}
        {kpi('Authorities expiring ≤30 d', expiring.length, `${db.authorities.filter((a) => !a.revokedAt).length} active release/inspection authorities`, '#administration/approvals')}
        {kpi('Denied attempts', securityEvents(db).length, `${db.securityFlags.filter((f) => f.status === 'Open').length} open advisory flags`, '#administration/security')}
        {kpi('Audit chain', chain.ok ? 'Verified' : 'Broken', chain.note, '#administration/audit')}
      </section>
      <div className="rp-grid">
        <section className="card"><h2 className="card-title">Modes (actual)</h2><ul className="rp-list">
          <li>AI: {db.aiConfig?.mode ?? 'Deterministic demo'} · no external model provider configured</li>
          <li>Fleet connection: mock adapter ({freshness(db.integrations.find((i) => i.id === 'INT-FLEET')!).state}) · {db.integrations.filter((c) => c.mode === 'Not connected').length} integrations not connected</li>
          <li>Production backup: <St s="Not configured" /> · last local snapshot check: {db.backupRuns.at(-1) ? <St s={db.backupRuns.at(-1)!.restoreCheck} /> : 'none'}</li>
          <li>Identity: demo local accounts; SSO/MFA not configured</li></ul></section>
        <section className="card"><h2 className="card-title">Active policy versions</h2><ul className="rp-list">
          {db.configVersions.filter((c) => c.state === 'Active').map((c) => <li key={c.id}>{c.key} = <b>{String(c.value)}</b> · v{c.version} · owner {ROLES[c.owner].label}</li>)}
          <li>{db.roleChanges.filter((c) => c.status === 'Active').length} approved role change(s) in effect</li></ul></section>
      </div>
    </div>
  );
}

function UsersPage() {
  const db = useDb(); const { user } = useApp(); const err = useErr();
  const [reason, setReason] = useState('');
  const [sel, setSel] = useState('U-TEC');
  const eff = useMemo(() => effectiveAccess(db, sel), [db, sel]);
  const admin = can(user.role, 'admin.manage');
  return (
    <div className="page eq bd">
      <PageTitle icon={<Users size={20} strokeWidth={1.5} />} title="Users and accounts" sub="Demo local accounts. No passwords are stored or shown. Customer contacts are not accounts; portal access comes from verified M11 memberships." />
      <Tabs current="administration/users" />
      <Strip />
      {admin && <input className="input" style={{ marginBottom: 8 }} aria-label="Reason" placeholder="Reason (required to suspend, revoke or restore)" value={reason} onChange={(e) => setReason(e.target.value)} />}
      <div className="tbl-wrap"><table className="tbl"><thead><tr><th>Account</th><th>Role</th><th>Sites</th><th>Status</th><th>Source</th><th /></tr></thead>
        <tbody>{db.users.map((u) => { const st = u.status ?? 'Active';
          return <tr key={u.id} style={{ background: sel === u.id ? 'var(--surface-2, #f6efe3)' : undefined }}><td><button className="link" onClick={() => setSel(u.id)}>{u.name}</button><div className="faint" style={{ fontSize: 11 }}>{u.id} · {u.title}</div></td><td>{ROLES[u.role].label}</td><td>{u.siteScope === 'all' ? 'All' : u.siteScope.join(', ')}{u.customerScope ? ` · ${u.customerScope}` : ''}</td><td><St s={st} /></td><td style={{ fontSize: 12 }}>{u.authSource}</td>
            <td>{admin && u.id !== user.id && st !== 'Revoked' && <div style={{ display: 'flex', gap: 4 }}>
              {st === 'Active' ? <button className="btn sm" disabled={reason.trim().length < 5} onClick={() => err(() => setAccountStatus(user, u.id, 'Suspended', reason), `${u.name} suspended; open previews cancelled.`)}>Suspend</button> : <button className="btn sm" disabled={reason.trim().length < 5} onClick={() => err(() => setAccountStatus(user, u.id, 'Active', reason), `${u.name} restored.`)}>Restore</button>}
              <button className="btn sm danger" disabled={reason.trim().length < 5} onClick={() => { if (confirm(`Revoke ${u.name}? This cannot be undone; records and audit are kept.`)) err(() => setAccountStatus(user, u.id, 'Revoked', reason), `${u.name} revoked.`); }}>Revoke…</button></div>}</td></tr>; })}</tbody></table></div>
      <section className="card" style={{ marginTop: 10 }} aria-label="Effective access">
        <h2 className="card-title">Effective access: {eff.name} <St s={eff.status} /></h2>
        <p style={{ fontSize: 13 }}>{eff.role} · sites {eff.sites.join(', ') || 'none'} · {eff.permissions.length} permissions · computed by the same backend checks the services use.</p>
        <p style={{ fontSize: 12 }} className="faint">{eff.permissions.join(', ') || 'No permissions (inactive account).'}</p>
        {eff.authorities.length > 0 && <ul className="rp-list">{eff.authorities.map((a) => <li key={a.id}>{a.id} {a.kind} at {a.sites.join(', ')} <St s={a.state} /></li>)}</ul>}
      </section>
    </div>
  );
}

function Approvals() {
  const db = useDb(); const { user } = useApp(); const err = useErr();
  const [note, setNote] = useState<Record<string, string>>({});
  const [kind, setKind] = useState<AccessKind>('scope_grant');
  const [f, setF] = useState<Record<string, string>>({ userId: 'U-SUP-B', siteId: 'S-C', days: '7', kind: 'Release', evidence: '', role: 'technician', perm: 'report.view', op: 'add', key: 'fleet.staleThresholdHours', value: '' });
  const [reason, setReason] = useState('');
  const [revokeReason, setRevokeReason] = useState('');
  const payload = () => kind === 'scope_grant' ? { userId: f.userId, siteId: f.siteId, days: Number(f.days) } : kind === 'authority_grant' ? { userId: f.userId, kind: f.kind, siteIds: [f.siteId], days: Number(f.days), evidence: f.evidence } : kind === 'role_change' ? { role: f.role, perm: f.perm, op: f.op } : { key: f.key, value: f.value };
  const set = (k: string) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });
  const rows = [...db.accessRequests].reverse();
  return (
    <div className="page eq bd">
      <PageTitle icon={<KeyRound size={20} strokeWidth={1.5} />} title="Access approvals and delegated authority" sub="Security admins draft; an eligible approver who did not draft it decides. Approval rechecks the current base version. Release authority only for verified quality reviewers." />
      <Tabs current="administration/approvals" />
      <Strip />
      {can(user.role, 'admin.manage') && <section className="card" style={{ marginBottom: 8 }} aria-label="Draft request">
        <h2 className="card-title">Draft a request</h2>
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'end' }}>
          <label>Type <select className="input" value={kind} onChange={(e) => setKind(e.target.value as AccessKind)}><option value="scope_grant">Temporary site scope</option><option value="authority_grant">Release / inspection authority</option><option value="role_change">Role permission change</option><option value="config_change">Configuration change</option></select></label>
          {(kind === 'scope_grant' || kind === 'authority_grant') && <><label>Account <select className="input" value={f.userId} onChange={set('userId')}>{db.users.filter((u) => u.role !== 'customer' && u.id !== user.id).map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}</select></label>
            <label>Site <select className="input" value={f.siteId} onChange={set('siteId')}>{db.sites.map((s) => <option key={s.id} value={s.id}>{s.id}</option>)}</select></label>
            <label>Days <input className="input" style={{ width: 70 }} type="number" value={f.days} onChange={set('days')} /></label></>}
          {kind === 'authority_grant' && <><label>Authority <select className="input" value={f.kind} onChange={set('kind')}><option>Release</option><option>Inspector</option></select></label><label>Qualification ref <input className="input" value={f.evidence} onChange={set('evidence')} placeholder="QUAL-DEMO-…" /></label></>}
          {kind === 'role_change' && <><label>Role <select className="input" value={f.role} onChange={set('role')}>{(Object.keys(ROLES) as RoleId[]).filter((r) => r !== 'customer').map((r) => <option key={r} value={r}>{ROLES[r].label}</option>)}</select></label>
            <label>Change <select className="input" value={f.op} onChange={set('op')}><option value="add">Add</option><option value="remove">Remove</option></select></label>
            <label>Permission <select className="input" value={f.perm} onChange={set('perm')}>{(f.op === 'add' ? GRANTABLE : PERM_LIST()).map((p) => <option key={p}>{p}</option>)}</select></label></>}
          {kind === 'config_change' && <><label>Key <select className="input" value={f.key} onChange={set('key')}>{db.configVersions.filter((c) => c.state === 'Active').map((c) => <option key={c.key}>{c.key}</option>)}</select></label><label>New value (now {String(configValue(db, f.key))}) <input className="input" value={f.value} onChange={set('value')} /></label></>}
          <label style={{ flex: 1, minWidth: 180 }}>Reason <input className="input" value={reason} onChange={(e) => setReason(e.target.value)} /></label>
          <button className="btn primary sm" onClick={() => err(() => draftAccess(user, kind, payload(), reason), 'Request drafted. It does nothing until approved by someone else.')}>Submit for approval</button>
        </div>
      </section>}
      {rows.map((r) => { const eligible = r.status === 'Pending' && r.requiredRole.includes(user.role) && r.draftedBy !== user.id;
        return <section key={r.id} className="card" style={{ marginBottom: 6 }}>
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}><b>{r.id}</b> <St s={r.status} /> {r.summary}</div>
          <p className="faint" style={{ fontSize: 12, margin: '4px 0' }}>Drafted by {who(db, r.draftedBy)} {fmtDateTime(r.createdAt)} · approver: {r.requiredRole.map((x) => ROLES[x].label).join(' or ')} · reason: {r.reason}{r.decidedBy ? ` · decided by ${who(db, r.decidedBy)}${r.decision ? `: ${r.decision}` : ''}` : ''}{r.receipt ? ` · receipt ${r.receipt}` : ''}</p>
          {eligible ? <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}><input className="input" style={{ flex: 1, minWidth: 160 }} aria-label={`Note for ${r.id}`} placeholder="Decision note" value={note[r.id] ?? ''} onChange={(e) => setNote({ ...note, [r.id]: e.target.value })} />
            <button className="btn sm primary" onClick={() => err(() => decideAccess(user, r.id, 'approve', note[r.id] ?? ''), 'Approved and applied.')}>Approve</button>
            <button className="btn sm danger" onClick={() => err(() => decideAccess(user, r.id, 'reject', note[r.id] ?? ''), 'Rejected. Nothing changed.')}>Reject</button></div>
            : r.status === 'Pending' && <p className="faint" style={{ fontSize: 12 }}>{r.draftedBy === user.id ? 'You drafted this; someone else must decide.' : 'Your role cannot decide this request.'}</p>}
        </section>; })}
      <h2 className="card-title" style={{ marginTop: 12 }}>Release and inspection authorities (M08)</h2>
      {can(user.role, 'admin.manage') && <input className="input" style={{ marginBottom: 6 }} aria-label="Revoke reason" placeholder="Reason to revoke" value={revokeReason} onChange={(e) => setRevokeReason(e.target.value)} />}
      <div className="tbl-wrap"><table className="tbl"><thead><tr><th>ID</th><th>Holder</th><th>Type</th><th>Sites</th><th>Valid</th><th>State</th><th /></tr></thead>
        <tbody>{db.authorities.map((a) => { const st = a.revokedAt ? 'Revoked' : Date.parse(a.expiresAt) < db.clockMs ? 'Expired' : 'Active';
          return <tr key={a.id}><td>{a.id}</td><td>{who(db, a.userId)}</td><td>{a.kind}</td><td>{a.siteIds.join(', ')}</td><td style={{ fontSize: 12 }}>{fmtDateTime(a.validFrom)} → {fmtDateTime(a.expiresAt)}</td><td><St s={st} /></td><td>{st === 'Active' && can(user.role, 'admin.manage') && <button className="btn sm danger" disabled={revokeReason.trim().length < 5} onClick={() => err(() => revokeAuthority(user, a.id, revokeReason), 'Authority revoked.')}>Revoke</button>}</td></tr>; })}</tbody></table></div>
      <p className="faint" style={{ fontSize: 12 }}>A role, title or admin rights never grant release. Release itself happens only in Quality (M08) when every gate passes.</p>
    </div>
  );
}

function Roles() {
  const db = useDb(); const { user } = useApp(); const err = useErr();
  const [reason, setReason] = useState('');
  const roles = (Object.keys(ROLES) as RoleId[]);
  const perms = PERM_LIST();
  return (
    <div className="page eq bd">
      <PageTitle icon={<KeyRound size={20} strokeWidth={1.5} />} title="Roles and permission matrix" sub={`${perms.length} server-checked permissions × ${roles.length} roles. Only ${GRANTABLE.length} read-level permissions can be added by an approved change; technical, commercial and admin authority cannot.`} />
      <Tabs current="administration/roles" />
      <Strip />
      <h2 className="card-title">Approved role changes</h2>
      {can(user.role, 'admin.manage') && <input className="input" style={{ marginBottom: 6 }} aria-label="Rollback reason" placeholder="Reason to roll back" value={reason} onChange={(e) => setReason(e.target.value)} />}
      <ul className="rp-list">{db.roleChanges.map((c) => <li key={c.id}>{c.id} v{c.version}: {c.op} <b>{c.perm}</b> {c.op === 'add' ? 'to' : 'from'} {ROLES[c.role].label} <St s={c.status} /> · drafted {who(db, c.draftedBy)}, approved {who(db, c.approvedBy)} {c.status === 'Active' && can(user.role, 'admin.manage') && <button className="btn sm" disabled={reason.trim().length < 5} onClick={() => err(() => rollbackRoleChange(user, c.id, reason), 'Rolled back.')}>Roll back</button>}</li>)}{!db.roleChanges.length && <li className="faint">None. The matrix below is the shipped baseline.</li>}</ul>
      <div className="tbl-wrap" style={{ marginTop: 8 }}><table className="tbl" style={{ fontSize: 11 }}><thead><tr><th>Permission</th>{roles.map((r) => <th key={r} title={ROLES[r].label}>{r}</th>)}</tr></thead>
        <tbody>{perms.map((p) => <tr key={p}><td className="mono">{p}{(GRANTABLE as string[]).includes(p) ? '' : ' 🔒'}</td>{roles.map((r) => <td key={r} style={{ textAlign: 'center' }}>{can(r, p as Permission) ? '●' : ''}</td>)}</tr>)}</tbody></table></div>
      <p className="faint" style={{ fontSize: 12 }}>🔒 protected: cannot be added through a role change.</p>
    </div>
  );
}

function Scope() {
  const db = useDb(); const { user } = useApp(); const err = useErr();
  const [reason, setReason] = useState('');
  const internal = db.users.filter((u) => u.role !== 'customer');
  return (
    <div className="page eq bd">
      <PageTitle icon={<MapPinned size={20} strokeWidth={1.5} />} title="Site, customer and asset scope" sub="Membership scope plus effective-dated grants. Customers at a shared site stay isolated by verified M11 membership; QR codes, GPS or typed IDs never grant access." />
      <Tabs current="administration/scope" />
      <Strip />
      <div className="tbl-wrap"><table className="tbl"><thead><tr><th>Account</th>{db.sites.map((s) => <th key={s.id}>{s.id}</th>)}</tr></thead>
        <tbody>{internal.map((u) => { const eff = effectiveAccess(db, u.id).sites; const base = u.siteScope === 'all' ? db.sites.map((s) => s.id) : u.siteScope;
          return <tr key={u.id}><td>{u.name} <span className="faint">({ROLES[u.role].label})</span></td>{db.sites.map((s) => <td key={s.id} style={{ textAlign: 'center' }}>{eff.includes(s.id) ? (base.includes(s.id) ? '●' : '◐ grant') : ''}</td>)}</tr>; })}</tbody></table></div>
      <h2 className="card-title" style={{ marginTop: 12 }}>Customer accounts (M11 memberships)</h2>
      <ul className="rp-list">{db.users.filter((u) => u.role === 'customer').map((u) => <li key={u.id}>{u.name}: customer {u.customerScope} at {(u.siteScope as string[]).join(', ')} · own records only</li>)}</ul>
      <h2 className="card-title" style={{ marginTop: 12 }}>Temporary grants</h2>
      {can(user.role, 'admin.manage') && <input className="input" style={{ marginBottom: 6 }} aria-label="Revoke reason" placeholder="Reason to revoke" value={reason} onChange={(e) => setReason(e.target.value)} />}
      <ul className="rp-list">{db.scopeGrants.map((g) => <li key={g.id}>{g.id} {who(db, g.userId)} → {g.siteId} until {g.to ? fmtDateTime(g.to) : 'open'} <St s={g.status === 'Active' && g.to && Date.parse(g.to) < db.clockMs ? 'Expired' : g.status} /> · issued {who(db, g.issuedBy)}, approved {who(db, g.approvedBy)} {g.status === 'Active' && can(user.role, 'admin.manage') && <button className="btn sm danger" disabled={reason.trim().length < 5} onClick={() => err(() => revokeScopeGrant(user, g.id, reason), 'Grant revoked; open previews cancelled.')}>Revoke</button>}</li>)}{!db.scopeGrants.length && <li className="faint">None. Draft one in Access approvals.</li>}</ul>
    </div>
  );
}

function SettingsPage() {
  const db = useDb();
  const keys = [...new Set(db.configVersions.map((c) => c.key))];
  return (
    <div className="page eq bd">
      <PageTitle icon={<Settings2 size={20} strokeWidth={1.5} />} title="System settings and configuration history" sub="Typed, owned settings. Changes are drafted in Access approvals and approved by the owner; each approval creates a new version. Canonical domain states, PM intervals and release criteria are not settings." />
      <Tabs current="administration/settings" />
      <Strip />
      {keys.map((k) => <section key={k} className="card" style={{ marginBottom: 6 }}><h2 className="card-title">{k}</h2>
        <ul className="rp-list">{db.configVersions.filter((c) => c.key === k).reverse().map((c) => <li key={c.id}>v{c.version} = <b>{String(c.value)}</b> <St s={c.state} /> · owner {ROLES[c.owner].label} · {who(db, c.draftedBy)} → {who(db, c.approvedBy)} · {fmtDateTime(c.at)} · {c.reason}</li>)}</ul></section>)}
      <section className="card"><h2 className="card-title">Implemented vs simulated</h2><ul className="rp-list">
        <li>Implemented in the demo: role/scope checks in services and tools, effective-dated grants, two-person approval, hash-chained audit, account suspension.</li>
        <li>Simulated: identities (local demo accounts), fleet source (mock adapter), AI (deterministic).</li>
        <li>Not configured: SSO/MFA, encryption at rest, production backup, external messaging, any vendor API.</li></ul></section>
    </div>
  );
}

function Security() {
  const db = useDb(); const { user } = useApp(); const err = useErr();
  const [disp, setDisp] = useState<Record<string, string>>({});
  const ev = securityEvents(db).slice(0, 60);
  return (
    <div className="page eq bd">
      <PageTitle icon={<ShieldAlert size={20} strokeWidth={1.5} />} title="Security and access activity" sub="Denied and refused attempts from the audit log and the MCP gateway, minimized. Flags are deterministic, advisory patterns; nothing locks an account automatically." />
      <Tabs current="administration/security" />
      <Strip />
      {can(user.role, 'admin.manage') && <button className="btn sm" style={{ marginBottom: 8 }} onClick={() => err(() => { const m = scanSecurity(user); return m; }, 'Pattern scan recorded.')}>Run pattern scan (≥3 denials per actor)</button>}
      <h2 className="card-title">Advisory flags</h2>
      <ul className="rp-list">{db.securityFlags.map((f) => <li key={f.id}><b>{f.id}</b> <St s={f.status} /> <St s={f.severity} /> {who(db, f.actorUserId)}: {f.pattern}<div className="faint" style={{ fontSize: 12 }}>{f.evidence.join(' · ')}</div>
        {f.status === 'Open' && can(user.role, 'admin.manage') ? <div style={{ display: 'flex', gap: 4 }}><input className="input" style={{ flex: 1 }} aria-label={`Disposition for ${f.id}`} placeholder="Disposition" value={disp[f.id] ?? ''} onChange={(e) => setDisp({ ...disp, [f.id]: e.target.value })} /><button className="btn sm" onClick={() => err(() => closeSecurityFlag(user, f.id, disp[f.id] ?? ''), 'Flag closed.')}>Close</button></div> : f.disposition && <div className="faint">Disposition: {f.disposition}</div>}</li>)}{!db.securityFlags.length && <li className="faint">No flags.</li>}</ul>
      <h2 className="card-title" style={{ marginTop: 10 }}>Denied and refused attempts</h2>
      <div className="tbl-wrap"><table className="tbl"><thead><tr><th>Time</th><th>Actor</th><th>Source</th><th>What</th></tr></thead>
        <tbody>{ev.map((e, i) => <tr key={i}><td>{fmtDateTime(e.at)}</td><td>{who(db, e.actor)}</td><td>{e.source}</td><td style={{ fontSize: 12 }}>{e.what}</td></tr>)}{!ev.length && <tr><td colSpan={4} className="faint">None recorded.</td></tr>}</tbody></table></div>
    </div>
  );
}

function Audit() {
  const db = useDb(); const { user, toast } = useApp();
  const [q, setQ] = useState(''); const [actor, setActor] = useState(''); const [entity, setEntity] = useState('');
  const chain = useMemo(() => verifyAuditChain(db), [db]);
  const rows = db.audit.filter((e) => (!actor || e.actorUserId === actor) && (!entity || e.entity === entity) && (!q || `${e.id} ${e.action} ${e.detail} ${e.entityId}`.toLowerCase().includes(q.toLowerCase()))).slice(-150).reverse();
  const entities = [...new Set(db.audit.map((e) => e.entity))].sort();
  const download = () => { try { const r = exportAudit(user, { text: q || undefined, actor: actor || undefined, entity: entity || undefined }); const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([r.csv], { type: 'text/csv' })); a.download = `audit-export-demo.csv`; a.click(); toast('ok', `${r.rows} rows exported with query trace (audited).`); } catch (e) { toast('err', toActionError(e).message); } };
  return (
    <div className="page eq bd">
      <PageTitle icon={<FileSearch size={20} strokeWidth={1.5} />} title="Unified audit explorer" sub={<>All modules write to one append-only log. Chain: <St s={chain.ok ? 'verified' : 'Broken'} /> {chain.note}</>} />
      <Tabs current="administration/audit" />
      <Strip />
      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 8 }}>
        <input className="input" style={{ flex: 1, minWidth: 180 }} aria-label="Search audit" placeholder="Search action, detail or record id" value={q} onChange={(e) => setQ(e.target.value)} />
        <select className="input" style={{ width: 'auto' }} aria-label="Actor" value={actor} onChange={(e) => setActor(e.target.value)}><option value="">All actors</option>{[...new Set(db.audit.map((e) => e.actorUserId))].map((a) => <option key={a} value={a}>{who(db, a)}</option>)}</select>
        <select className="input" style={{ width: 'auto' }} aria-label="Record type" value={entity} onChange={(e) => setEntity(e.target.value)}><option value="">All record types</option>{entities.map((x) => <option key={x}>{x}</option>)}</select>
        {can(user.role, 'audit.export') && <button className="btn sm" onClick={download}>Export CSV</button>}
      </div>
      <div className="tbl-wrap"><table className="tbl"><thead><tr><th>Entry</th><th>Time</th><th>Actor</th><th>Via</th><th>Action</th><th>Record</th><th>Outcome</th><th>Detail</th></tr></thead>
        <tbody>{rows.map((e) => <tr key={e.id}><td className="mono" style={{ fontSize: 11 }}>{e.id}{e.hash ? <div className="faint">{e.hash.slice(-8)}</div> : null}</td><td style={{ fontSize: 12 }}>{fmtDateTime(e.at)}</td><td>{who(db, e.actorUserId)}<div className="faint" style={{ fontSize: 11 }}>{e.actorRole}</div></td><td>{e.via}</td><td>{e.action}</td><td style={{ fontSize: 12 }}>{e.entity} {e.entityId}</td><td><St s={e.outcome === 'success' || !e.outcome ? 'Succeeded' : e.outcome} /></td><td style={{ fontSize: 12, maxWidth: 320 }}>{e.detail.replace(/(password|secret|token|api[_-]?key)\s*[:=]\s*\S+/gi, '$1=[redacted]')}{e.before || e.after ? <div className="faint">{e.before} → {e.after}</div> : null}</td></tr>)}</tbody></table></div>
      <p className="faint" style={{ fontSize: 12 }}>There is no edit or delete for audit entries. The hash chain detects changes in this local store; it is not a certified tamper-proof ledger.</p>
    </div>
  );
}

function AiGov() {
  const db = useDb();
  const all = toolCatalog();
  const roles = (Object.keys(ROLES) as RoleId[]);
  const evals = (db as unknown as { evalRuns?: { id: string; at?: string; passed?: number; total?: number }[] }).evalRuns ?? [];
  return (
    <div className="page eq bd">
      <PageTitle icon={<Bot size={20} strokeWidth={1.5} />} title="AI governance and tool policies" sub="Deterministic demo assistant, no external model provider, no fallback provider and no data transfer. Tools are typed and permission-checked; commit actions always need a person." />
      <Tabs current="administration/ai" />
      <Strip />
      <div className="rp-grid">
        <section className="card"><h2 className="card-title">Provider and kill switch</h2><ul className="rp-list">
          <li>Mode: <b>{db.aiConfig?.mode ?? 'Deterministic demo'}</b> (v{db.aiConfig?.version ?? 1}) · retrieval {db.aiConfig?.retrieval}</li>
          <li>Credential: none (no provider configured)</li>
          <li>Kill switch and AI health: <a href="#copilot/health">AI Copilot › AI health</a>. With AI disabled, records and workflows keep working.</li>
          <li>Disabled tools: {db.disabledTools.join(', ') || 'none'} (<a href="#integrations/tools">MCP tool registry</a>)</li>
          <li>Evaluation runs recorded: {evals.length}</li></ul></section>
        <section className="card"><h2 className="card-title">Linked governance</h2><ul className="rp-list">
          <li><a href="#copilot/library">Knowledge approvals (M14)</a></li><li><a href="#intelligence/models">Model governance (M15)</a></li>
          <li><a href="#automation/rules">Automation rule versions (M16)</a></li><li><a href="#integrations/tools">Integration tools (M17)</a></li></ul></section>
      </div>
      <h2 className="card-title" style={{ marginTop: 10 }}>Eligible tools per role</h2>
      <div className="tbl-wrap"><table className="tbl"><thead><tr><th>Role</th><th>Read</th><th>Draft / preview</th><th>Total</th></tr></thead>
        <tbody>{roles.map((r) => { const t = all.filter((x) => can(r, x.permission) && !db.disabledTools.includes(x.name)); return <tr key={r}><td>{ROLES[r].label}</td><td>{t.filter((x) => x.mode === 'read').length}</td><td>{t.filter((x) => x.mode !== 'read').length}</td><td>{t.length}</td></tr>; })}</tbody></table></div>
      <p className="faint" style={{ fontSize: 12 }}>No administrator setting can let an agent approve, release, grant access or send externally.</p>
    </div>
  );
}

function Health() {
  const db = useDb();
  const conns = db.integrations;
  return (
    <div className="page eq bd">
      <PageTitle icon={<Activity size={20} strokeWidth={1.5} />} title="Integration, monitoring and health" sub="Actual values from M16 and M17. No uptime, SLA or production performance is claimed." />
      <Tabs current="administration/health" />
      <Strip />
      <section className="kpis eq-kpis">
        {kpi('Automation queue', db.triggerEvents.filter((e) => e.status === 'Queued').length, `${db.triggerEvents.filter((e) => e.status === 'Quarantined').length} quarantined`, '#automation')}
        {kpi('Automation exceptions', db.autoExceptions.filter((x) => x.state !== 'Resolved').length, 'Open or dead-letter', '#automation/exceptions')}
        {kpi('Source failures', db.sourceEvents.filter((e) => ['Unmapped', 'Quarantined', 'Rejected', 'Held for review'].includes(e.status)).length, `${db.reconCases.filter((r) => r.status === 'Open').length} open reconciliation`, '#integrations/failed')}
        {kpi('MCP calls logged', db.mcpLog.length, `${db.mcpLog.filter((m) => m.outcome === 'denied').length} denied · ${db.mcpLog.filter((m) => m.outcome === 'error').length} errors`)}
      </section>
      <div className="tbl-wrap"><table className="tbl"><thead><tr><th>Connection</th><th>Mode</th><th>Freshness</th><th>Note</th></tr></thead>
        <tbody>{conns.map((c) => { const f = freshness(c); return <tr key={c.id}><td>{c.name}</td><td>{c.mode === 'Simulated' ? 'Mock adapter' : 'Not connected'}</td><td><St s={f.state} /></td><td style={{ fontSize: 12 }}>{f.note}</td></tr>; })}</tbody></table></div>
    </div>
  );
}

const RETENTION = [['Business records (assets, jobs, PM, quality)', 'Kept; deletion needs client-approved policy'], ['Files and evidence', 'Kept with the job; legal hold possible'], ['AI conversations and feedback', 'Client approval required'], ['Operational logs and MCP calls', 'Capped at 400 calls in the demo'], ['Raw telemetry and source events', 'Raw held by reference; client policy required'], ['Audit', 'Append-only; never deleted to hide decisions']];
function Backup() {
  const db = useDb(); const { user, toast } = useApp();
  const snap = () => { try { const r = snapshotAndVerify(user); const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([r.json], { type: 'application/json' })); a.download = `tct-demo-snapshot-${r.run.id}.json`; a.click(); toast(r.run.restoreCheck === 'Passed' ? 'ok' : 'err', `${r.run.id}: restore check ${r.run.restoreCheck.toLowerCase()}.`); } catch (e) { toast('err', toActionError(e).message); } };
  return (
    <div className="page eq bd">
      <PageTitle icon={<Database size={20} strokeWidth={1.5} />} title="Data retention, backup and recovery" sub="Production backup is not configured. The local snapshot exports synthetic demo data and verifies a restore into an isolated copy; it is not a recovery guarantee." />
      <Tabs current="administration/backup" />
      <Strip />
      <div className="rp-grid">
        <section className="card"><h2 className="card-title">Backup status</h2><ul className="rp-list"><li>Production backup: <St s="Not configured" /> (RPO/RTO to be agreed with the client)</li><li>Encryption at rest: not configured in the demo</li></ul>
          {can(user.role, 'admin.manage') && <button className="btn sm primary" onClick={snap}>Create local snapshot and verify restore</button>}
          <ul className="rp-list" style={{ marginTop: 6 }}>{[...db.backupRuns].reverse().map((b) => <li key={b.id}>{b.id} {fmtDateTime(b.at)} · {Math.round(b.sizeBytes / 1024)} KB · {b.hash} · <St s={b.restoreCheck} /><div className="faint" style={{ fontSize: 12 }}>{b.restoreDetail}</div></li>)}</ul></section>
        <section className="card"><h2 className="card-title">Retention policy (draft, needs client approval)</h2><ul className="rp-list">{RETENTION.map(([k, v]) => <li key={k}><b>{k}</b>: {v}</li>)}</ul></section>
      </div>
    </div>
  );
}

function Demo() {
  const db = useDb(); const { user, toast } = useApp();
  const [text, setText] = useState('');
  const go = () => { try { const r = demoReset(user, text); toast(r.ok ? 'ok' : 'err', r.ok ? 'Synthetic baseline restored and verified.' : 'Reset ran but the baseline check failed; see history.'); setText(''); } catch (e) { toast('err', toActionError(e).message); } };
  return (
    <div className="page eq bd">
      <PageTitle icon={<RotateCcw size={20} strokeWidth={1.5} />} title="Demo environment and test console" sub={`Environment: ${db.environment}. Reset replaces every module's data with the seeded synthetic baseline and then checks the counts.`} />
      <Tabs current="administration/demo" />
      <Strip />
      <section className="card" style={{ marginBottom: 8 }}>
        <h2 className="card-title">Reset to synthetic baseline</h2>
        <p style={{ fontSize: 13 }}>Destroys all demo changes (jobs, approvals, grants, audit, source events). Expected baseline: 40 active assets, 32 jobs (25 open), 3 active incidents. Disabled outside the synthetic environment.</p>
        {can(user.role, 'demo.reset' as Permission) ? <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}><input className="input" style={{ width: 200 }} aria-label="Type RESET DEMO" placeholder="Type RESET DEMO" value={text} onChange={(e) => setText(e.target.value)} /><button className="btn sm danger" disabled={text !== 'RESET DEMO'} onClick={go}>Reset demo data</button></div> : <p className="faint">Your role cannot reset the demo.</p>}
      </section>
      <h2 className="card-title">Reset history</h2>
      <ul className="rp-list">{[...db.resetRuns].reverse().map((r) => <li key={r.id}>{r.id} {fmtDateTime(r.at)} · {who(db, r.actorUserId)} <St s={r.status} /> {r.detail}{r.baseline ? <span className="faint"> {JSON.stringify(r.baseline)}</span> : null}</li>)}{!db.resetRuns.length && <li className="faint">No resets yet.</li>}</ul>
      <p className="faint" style={{ fontSize: 12, marginTop: 8 }}>Role switching for testing is in Demo controls (top bar). It is labelled demo-only; every screen and tool re-checks the switched account on the server-side services.</p>
    </div>
  );
}

/** M18 router. Auditors see read-only audit, security, settings, AI and health views. */
export function AdministrationPage({ sub }: { sub: string }) {
  const { user } = useApp();
  const [, a = ''] = sub.split('?')[0].split('/');
  if (!can(user.role, 'admin.view') && can(user.role, 'access.approve')) return <Approvals />;
  if (!can(user.role, 'admin.view')) return <div className="page eq bd"><div className="callout warn">Administration is restricted to administrators, executives and auditors.</div></div>;
  if (user.role === 'auditor' && ADMIN_ONLY.includes(`administration/${a}`)) return <Audit />;
  if (a === 'audit') return <Audit />;
  if (a === 'users') return <UsersPage />;
  if (a === 'approvals') return <Approvals />;
  if (a === 'security') return <Security />;
  if (a === 'roles') return <Roles />;
  if (a === 'scope') return <Scope />;
  if (a === 'settings') return <SettingsPage />;
  if (a === 'ai') return <AiGov />;
  if (a === 'health') return <Health />;
  if (a === 'backup') return <Backup />;
  if (a === 'demo') return <Demo />;
  return <Overview />;
}
