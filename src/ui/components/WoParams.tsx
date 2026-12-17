import { candidatesFor } from '../../domain/metrics';
import { ROLES } from '../../domain/rbac';
import type { DB } from '../../domain/types';
import { PRIORITY_LABEL, tasksOf, templatesFor } from '../../domain/workorders';
import { HOLD_REASONS } from '../../services/workorders';

type P = Record<string, unknown>;
const txt = (p: P, k: string) => String(p[k] ?? '');

/** Parameter forms for the governed M05 actions. Values feed the same preview and confirm flow as every other action. */
export function WoParams({ actionType, params, setParams, db, targetId }: { actionType: string; params: P; setParams: (p: P) => void; db: DB; targetId: string }) {
  const set = (k: string, v: unknown) => setParams({ ...params, [k]: v });
  const text = (k: string, label: string, ph = '') => (
    <label className="full">{label}<input className="input" placeholder={ph} value={txt(params, k)} onChange={(e) => set(k, e.target.value)} /></label>
  );
  const w = db.workOrders.find((x) => x.id === targetId);
  const asset = db.assets.find((a) => a.id === (w?.assetId ?? txt(params, 'assetId')));
  const priority = (
    <label>Priority<select className="select" value={txt(params, 'priority') || w?.priority || 'P3'} onChange={(e) => set('priority', e.target.value)}>
      {Object.entries(PRIORITY_LABEL).map(([k, v]) => <option key={k} value={k}>{k} · {v}</option>)}</select></label>
  );
  switch (actionType) {
    case 'wo_create_draft':
      return <div className="form-grid">
        {text('title', 'Title (required)')}
        {text('scope', 'Approved scope (required, 10+ characters)')}
        {priority}
        <label>Estimate (h)<input className="input" type="number" min={0.5} max={24} step={0.5} value={txt(params, 'estimatedHours') || '2'} onChange={(e) => set('estimatedHours', Number(e.target.value))} /></label>
        {params.source === 'Incident' && text('distinctScopeReason', 'Distinct scope reason (only if a job already covers this incident)', 'e.g. Separate hydraulic leak found during the electrical repair')}
      </div>;
    case 'wo_triage':
      return <div className="form-grid">
        <label className="full">Template<select className="select" value={txt(params, 'templateId') || w?.templateId || ''} onChange={(e) => set('templateId', e.target.value)}>
          <option value="">Choose…</option>
          {asset && w && templatesFor(db, asset.typeId, w.type).map((t) => <option key={t.id} value={t.id}>{t.id} · {t.name} · {t.tasks.length} tasks</option>)}</select></label>
        {priority}
      </div>;
    case 'wo_assign': {
      const cands = w ? candidatesFor(db, w) : [];
      return <div className="form-grid">
        <label className="full">Technician<select className="select" value={txt(params, 'technicianId')} onChange={(e) => set('technicianId', e.target.value)}>
          <option value="">Choose…</option>
          {cands.map((c) => <option key={c.tech.id} value={c.tech.id}>{c.eligible ? '✓' : '✕'} {c.tech.name} · {db.sites.find((s) => s.id === c.tech.siteId)?.name} · {c.eligible ? `${c.bookedMinutes}/${c.capacityMinutes} min${c.warnings.length ? ' · warning' : ''}` : c.reasons.join('; ')}</option>)}</select></label>
        {w?.status === 'Assigned' && text('reason', 'Reassignment reason (required)', 'e.g. Original technician called to a P1 breakdown')}
      </div>;
    }
    case 'wo_hold':
      return <div className="form-grid">
        <label>Reason<select className="select" value={txt(params, 'reason')} onChange={(e) => set('reason', e.target.value)}><option value="">Choose…</option>{HOLD_REASONS.map((r) => <option key={r}>{r}</option>)}</select></label>
        <label>Blocker owner<select className="select" value={txt(params, 'ownerUserId')} onChange={(e) => set('ownerUserId', e.target.value)}>
          <option value="">Choose…</option>{db.users.filter((u) => u.role !== 'customer').map((u) => <option key={u.id} value={u.id}>{u.name} · {ROLES[u.role].label}</option>)}</select></label>
        {text('note', 'Note (required)', 'e.g. Stand blocked by aircraft until 14:00')}
      </div>;
    case 'wo_resume':
      return <div className="form-grid">{text('resolution', 'How the blocker was resolved (not needed for parts holds)', 'e.g. Customer released the stand')}</div>;
    case 'wo_part_request':
      return <div className="form-grid">
        <label className="full">Catalog part<select className="select" value={txt(params, 'partId')} onChange={(e) => set('partId', e.target.value)}>
          <option value="">Choose…</option>
          {db.parts.map((p) => <option key={p.id} value={p.id}>{p.partNumber} · {p.name}{asset && !p.compatibleTypes.includes(asset.typeId) ? ' · not compatible' : ''}</option>)}</select></label>
        <label>Quantity<input className="input" type="number" min={1} max={10} value={txt(params, 'qty') || '1'} onChange={(e) => set('qty', Number(e.target.value))} /></label>
        {text('reason', 'Why it is needed')}
      </div>;
    case 'wo_fulfil_part': {
      const pr = db.partRequests.find((x) => x.id === targetId);
      return <div className="form-grid">
        <label>Stores decision<select className="select" value={txt(params, 'mode') || 'reserve'} onChange={(e) => set('mode', e.target.value)}>
          <option value="reserve">Reserve at job site</option><option value="transfer">Inter-site transfer, then reserve</option><option value="short">Confirm short</option></select></label>
        {params.mode === 'transfer' && <label>From site<select className="select" value={txt(params, 'fromSiteId')} onChange={(e) => set('fromSiteId', e.target.value)}>
          <option value="">Choose…</option>
          {db.sites.filter((s) => s.id !== pr?.siteId).map((s) => { const st = db.stock.find((x) => x.siteId === s.id && x.partId === pr?.partId); return <option key={s.id} value={s.id}>{s.name} · {st ? st.onHand - st.reserved : 0} available</option>; })}</select></label>}
      </div>;
    }
    case 'wo_request_correction': {
      const ids = Array.isArray(params.taskIds) ? params.taskIds.map(String) : [];
      return <div className="form-grid">
        {text('reason', 'What must be corrected (required, 10+ characters)', 'e.g. Functional check result is missing its measurement')}
        {text('itemRef', 'Checklist item or evidence reference (M08 finding)', 'e.g. Q-03')}
        <label>Finding type<select className="select" value={String(params.type ?? 'Evidence gap')} onChange={(e) => set('type', e.target.value)}><option>Evidence gap</option><option>Administrative gap</option><option>Deviation</option></select></label>
        <label>Severity (demo policy)<select className="select" value={String(params.severity ?? 'Minor')} onChange={(e) => set('severity', e.target.value)}><option>Minor</option><option>Major</option></select></label>
        <fieldset className="full" style={{ border: 0, padding: 0, margin: 0 }}><legend style={{ fontSize: 12 }}>Tasks to reopen</legend>
          {w && tasksOf(db, w.id).map((t) => <label key={t.id} style={{ display: 'flex', gap: 6, alignItems: 'center', fontWeight: 400 }}>
            <input type="checkbox" checked={ids.includes(t.id)} onChange={(e) => set('taskIds', e.target.checked ? [...ids, t.id] : ids.filter((x) => x !== t.id))} />{t.label} <span className="faint">({t.status})</span></label>)}
        </fieldset>
      </div>;
    }
    case 'wo_close':
      return <div className="form-grid">{text('note', 'Closure note (optional)')}</div>;
    case 'wo_cancel':
      return <div className="form-grid">{text('reason', 'Cancellation reason (required, 10+ characters)', 'e.g. Duplicate of the job raised by the night shift')}</div>;
    default:
      return null;
  }
}
