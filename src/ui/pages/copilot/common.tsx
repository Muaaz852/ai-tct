import { Activity, Gauge, LibraryBig, Sparkles, Upload } from 'lucide-react';
import type { ReactNode } from 'react';
import { DemoBadge, TabsNav } from '../equipment/common';

const I = { size: 14, strokeWidth: 1.6 };
export const CP_TABS: { route: string; label: string; icon: ReactNode }[] = [
  { route: 'copilot', label: 'Copilot', icon: <Sparkles {...I} /> },
  { route: 'copilot/library', label: 'Knowledge library', icon: <LibraryBig {...I} /> },
  { route: 'copilot/upload', label: 'Upload source', icon: <Upload {...I} /> },
  { route: 'copilot/activity', label: 'Feedback & activity', icon: <Activity {...I} /> },
  { route: 'copilot/health', label: 'AI health', icon: <Gauge {...I} /> },
];
export const CpTabs = ({ current, counts }: { current: string; counts?: Partial<Record<string, number>> }) =>
  <TabsNav label="Copilot sections" current={current} items={CP_TABS.map((t) => ({ ...t, count: counts?.[t.route] || undefined }))} primary={5} />;
export const CpStrip = () => <DemoBadge note="Copilot demo: provider mode is deterministic (rule-based over MCP tool results; no external model). Knowledge sources are fictional and approved for demo use only, not OEM or TCT documents. Retrieval is keyword-based (demo); no embedding or OCR provider is configured." />;
export const docHref = (key: string) => `#copilot/source/${encodeURIComponent(key)}`;
export const StateBadge = ({ s }: { s: string }) => <span className={`badge ${s === 'Approved (demo)' || s === 'Current' || s === 'Indexed' ? 'st-Available' : s === 'Pending review' || s === 'Draft' ? 'sev-Medium' : s === 'Revoked' || s === 'Rejected' || s === 'Failed' ? 'sev-High' : 'tel-na'}`}>{s === 'Approved (demo)' ? 'Approved (demo)' : s === 'Obsolete' ? 'Superseded' : s}</span>;
