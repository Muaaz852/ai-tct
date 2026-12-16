import { Bot, Database, Plug, Workflow } from 'lucide-react';
import { toolCatalog } from '../../ai/mcp';
import type { ModuleDef } from '../../modules/registry';
import { useApp, useDb } from '../app-state';
import { moduleIcon } from '../shell/Shell';
import { PageTitle } from './equipment/common';

const AGENT_NAMES: Record<string, string> = {
  operations: 'Operations Agent', maintenance: 'Maintenance Agent', planning: 'Planning Agent', technician: 'Technician Assistant', inventory: 'Inventory Agent',
  quality: 'Quality Agent', customer: 'Customer Agent', reporting: 'Reporting Agent', equipment_intel: 'Equipment Intelligence Agent', automation: 'Automation Coordinator',
};

/** Honest placeholder: shows the module's planned scope and the shared data it already has, with no fake actions. */
export default function PendingModule({ m }: { m: ModuleDef }) {
  const db = useDb();
  const { openDrawer } = useApp();
  const live = new Set(toolCatalog().map((t) => t.name));
  const rules = db.automationRules.filter((r) => r.module === m.id);
  return (
    <div className="page" style={{ maxWidth: 1100 }}>
      <PageTitle icon={moduleIcon(m.id)} title={m.title} sub={<>{m.id} · {m.group} · not yet implemented. {m.summary}</>} />
      <div className="card pending-hero">
        <div className="card-h">{moduleIcon(m.id)}<h2>This module is pending</h2><span className="sp chip pending">Planned, not built</span></div>
        <p className="muted" style={{ margin: 0 }}>
          The prototype is being delivered module by module. Screens and actions for {m.id} are deliberately not shown yet, so nothing here pretends to work.
          {m.feedsM01 ? ' The shared records below already exist and appear in the Operations Command Center drill-downs.' : ''}
        </p>
        <div className="card-h"><a className="btn primary" href="#operations">Go to the Operations Command Center</a>
          {m.id === 'M14' && <button className="btn" onClick={() => openDrawer({ type: 'copilot' }, true)}><Bot size={14} />Open the global Copilot (operations scope)</button>}</div>
      </div>
      <div className="grid">
        <div className="card span-6">
          <div className="card-h"><Database size={16} /><h3>Shared data already in place</h3></div>
          <p className="muted" style={{ margin: 0 }}>{m.feedsM01 ?? 'Uses the shared domain model; module-specific records will be added when the module is built.'}</p>
        </div>
        <div className="card span-6">
          <div className="card-h"><Bot size={16} /><h3>Agents</h3></div>
          <p className="muted" style={{ margin: 0 }}>{m.agents.length ? m.agents.map((a) => AGENT_NAMES[a]).join(', ') : 'No agent; administrative controls only.'}</p>
        </div>
        <div className="card span-6">
          <div className="card-h"><Plug size={16} /><h3>MCP tools planned</h3></div>
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
            {m.mcpTools.length ? m.mcpTools.map((t) => <span key={t} className={`chip ${live.has(t) ? 'on' : 'pending'}`} title={live.has(t) ? 'Available now (used by M01)' : 'Contract defined; implemented with this module'}>{t}</span>) : <span className="muted">None</span>}
          </div>
          <div className="faint" style={{ fontSize: 12 }}>Solid chips already exist in the shared MCP layer. Dashed chips arrive with this module.</div>
        </div>
        <div className="card span-6">
          <div className="card-h"><Workflow size={16} /><h3>Automation rules</h3></div>
          {rules.length ? rules.map((r) => <div key={r.id} className="muted" style={{ fontSize: 13 }}><b className="mono" style={{ color: 'var(--text-1)' }}>{r.id}</b> {r.name}: {r.trigger}; approver: {r.approver}.</div>) : <span className="muted">Defined when the module is built.</span>}
        </div>
      </div>
    </div>
  );
}
