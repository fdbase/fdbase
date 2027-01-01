import type { ConversationId, SpaceId } from '../../api/types';
import type { DesktopInspectorTab } from '../../components/DesktopInspectorDrawer';
import type { SplitPaneArtifact } from '../../views/chat/types';
import type { SidePaneTabDescriptor } from './sidePaneTypes';

export function buildSidePaneDescriptorForArtifact(
  artifact: SplitPaneArtifact,
  ctx: {
    readonly activeSpaceId: SpaceId | null;
    readonly activeConversationId: ConversationId | null;
  },
): SidePaneTabDescriptor {
  if (artifact.kind === 'document') {
    return {
      kind: 'workspace_doc',
      title: artifact.title,
      uri:
        artifact.uri ??
        `fdb://${artifact.spaceId ?? ctx.activeSpaceId ?? 'space'}/kb/${artifact.documentId ?? artifact.title}`,
      payload: {
        documentId: artifact.documentId,
        fallbackContent: artifact.fallbackContent,
      },
    };
  }
  if (artifact.kind === 'table') {
    return {
      kind: 'workspace_table',
      title: artifact.title,
      uri:
        artifact.uri ??
        `fdb://${artifact.spaceId ?? ctx.activeSpaceId ?? 'space'}/tables/${artifact.tableId}`,
      payload: { tableId: artifact.tableId },
    };
  }
  if (artifact.kind === 'diff') {
    return {
      kind: 'git_diff',
      title: artifact.path,
      uri: `sidepane://diff/${artifact.id}`,
      scope: 'session',
      sessionId: ctx.activeConversationId,
      payload: {
        diffId: artifact.id,
        diffEntries: [
          {
            id: artifact.id,
            path: artifact.path,
            diff: artifact.diff,
            worktreeId: artifact.worktreeId,
            language: artifact.language,
            source: 'agent',
          },
        ],
      },
    };
  }
  return {
    kind: 'local_file',
    title: artifact.title,
    uri: artifact.uri ?? `sidepane://code/${artifact.title}`,
    payload: {
      code: artifact.code,
      language: artifact.language,
    },
  };
}

export function buildSidePaneDescriptorForInspectorTab(
  tab: DesktopInspectorTab,
): SidePaneTabDescriptor {
  switch (tab) {
    case 'worktree':
      return {
        kind: 'git_diff',
        title: '变更',
        uri: 'sidepane://harness/git-diff',
        scope: 'session',
      };
    case 'terminal':
      return {
        kind: 'terminal',
        title: '终端',
        uri: 'sidepane://harness/terminal',
        scope: 'workspace',
      };
    case 'limits':
      return {
        kind: 'agent_inspect',
        title: '运行态与诊断',
        uri: 'sidepane://agent/inspect',
        scope: 'session',
      };
    case 'bots':
      return {
        kind: 'agent_chat',
        title: '侧栏对话',
        uri: 'sidepane://chat/companion',
        scope: 'workspace',
      };
  }
}
