import { FileCode2, GitBranch, Terminal } from 'lucide-react';
import { SidePaneAgentChatTab } from './SidePaneAgentChatTab';
import {
  SidePaneCalendarEventTab,
  SidePaneMeetingTab,
} from './SidePaneCalendarMeetingTabs';
import { SidePaneGitDiffTab } from './SidePaneGitDiffTab';
import { SidePaneNewTabLauncher } from './SidePaneNewTabLauncher';
import {
  SidePaneAgentInspectTab,
  SidePanePluginViewTab,
  SidePaneWorkflowRunTab,
} from './SidePaneWorkflowPluginTabs';
import {
  SidePaneWorkspaceDocTab,
  SidePaneWorkspaceTableTab,
} from './SidePaneWorkspaceRenderers';
import type { SidePaneTab } from './sidePaneTypes';

function SidePaneLocalCodeTab({ tab }: { readonly tab: SidePaneTab }) {
  if (tab.payload?.code) {
    return (
      <div className="side-pane-panel">
        <div className="side-pane-content-header">
          <div className="side-pane-content-head-meta">
            <h3 className="side-pane-content-title truncate">{tab.title}</h3>
            {tab.payload.language ? (
              <span className="side-pane-content-sub">
                {tab.payload.language}
              </span>
            ) : null}
          </div>
        </div>
        <div className="side-pane-content-scroll selectable">
          <pre className="side-pane-code-well">
            <code>{tab.payload.code}</code>
          </pre>
        </div>
      </div>
    );
  }

  return (
    <div className="side-pane-empty">
      <span className="side-pane-empty-icon" aria-hidden="true">
        <FileCode2 size={18} strokeWidth={1.75} />
      </span>
      <p className="side-pane-empty-title">本地源码预览</p>
      <p className="side-pane-empty-desc">
        {tab.payload?.filePath || '在桌面本地模式下支持直接浏览工作目录文件。'}
      </p>
    </div>
  );
}

function SidePaneHarnessNoticeTab({
  kind,
}: {
  readonly kind: 'terminal' | 'worktrees';
}) {
  return (
    <div className="side-pane-empty">
      <span className="side-pane-empty-icon" aria-hidden="true">
        {kind === 'terminal' ? (
          <Terminal size={18} strokeWidth={1.75} />
        ) : (
          <GitBranch size={18} strokeWidth={1.75} />
        )}
      </span>
      <p className="side-pane-empty-title">
        {kind === 'terminal' ? '本机 PTY 终端' : 'Git Worktree 工作树'}
      </p>
      <p className="side-pane-empty-desc">
        {kind === 'terminal'
          ? '已接入桌面本机算力节点，可在原生桌面端连接零 IPC 终端会话。'
          : '已接入桌面本机算力节点，可在原生桌面端管理隔离 Git Worktree。'}
      </p>
    </div>
  );
}

export interface SidePaneContentRendererProps {
  readonly tab: SidePaneTab;
}

export function SidePaneContentRenderer({ tab }: SidePaneContentRendererProps) {
  switch (tab.kind) {
    case 'new_tab':
      return <SidePaneNewTabLauncher />;
    case 'workspace_doc':
      return <SidePaneWorkspaceDocTab tab={tab} />;
    case 'workspace_table':
      return <SidePaneWorkspaceTableTab tab={tab} />;
    case 'calendar_event':
      return <SidePaneCalendarEventTab tab={tab} />;
    case 'meeting':
      return <SidePaneMeetingTab tab={tab} />;
    case 'workflow_run':
      return <SidePaneWorkflowRunTab tab={tab} />;
    case 'agent_chat':
      return <SidePaneAgentChatTab tab={tab} />;
    case 'agent_inspect':
      return <SidePaneAgentInspectTab />;
    case 'git_diff':
      return <SidePaneGitDiffTab tab={tab} />;
    case 'local_file':
      return <SidePaneLocalCodeTab tab={tab} />;
    case 'terminal':
      return <SidePaneHarnessNoticeTab kind="terminal" />;
    case 'worktrees':
      return <SidePaneHarnessNoticeTab kind="worktrees" />;
    case 'plugin_view':
      return <SidePanePluginViewTab tab={tab} />;
  }
}
