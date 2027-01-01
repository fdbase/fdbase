import {
  Activity,
  Blocks,
  CalendarDays,
  FileCode2,
  FileText,
  GitBranch,
  GitCompareArrows,
  MessageSquare,
  Mic,
  Plus,
  Table2,
  Terminal,
  Workflow,
} from 'lucide-react';
import type { SidePaneTabKind } from './sidePaneTypes';

export interface SidePaneTabIconProps {
  readonly kind: SidePaneTabKind;
  readonly size?: number;
}

export function SidePaneTabIcon({ kind, size = 14 }: SidePaneTabIconProps) {
  switch (kind) {
    case 'new_tab':
      return <Plus size={size} strokeWidth={1.75} aria-hidden="true" />;
    case 'workspace_doc':
      return <FileText size={size} strokeWidth={1.75} aria-hidden="true" />;
    case 'workspace_table':
      return <Table2 size={size} strokeWidth={1.75} aria-hidden="true" />;
    case 'meeting':
      return <Mic size={size} strokeWidth={1.75} aria-hidden="true" />;
    case 'calendar_event':
      return <CalendarDays size={size} strokeWidth={1.75} aria-hidden="true" />;
    case 'agent_chat':
      return <MessageSquare size={size} strokeWidth={1.75} aria-hidden="true" />;
    case 'agent_inspect':
      return <Activity size={size} strokeWidth={1.75} aria-hidden="true" />;
    case 'workflow_run':
      return <Workflow size={size} strokeWidth={1.75} aria-hidden="true" />;
    case 'local_file':
      return <FileCode2 size={size} strokeWidth={1.75} aria-hidden="true" />;
    case 'git_diff':
      return <GitCompareArrows size={size} strokeWidth={1.75} aria-hidden="true" />;
    case 'terminal':
      return <Terminal size={size} strokeWidth={1.75} aria-hidden="true" />;
    case 'worktrees':
      return <GitBranch size={size} strokeWidth={1.75} aria-hidden="true" />;
    case 'plugin_view':
      return <Blocks size={size} strokeWidth={1.75} aria-hidden="true" />;
  }
}
