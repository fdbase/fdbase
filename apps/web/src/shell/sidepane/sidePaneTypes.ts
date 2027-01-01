import type {
  CalendarEventId,
  ConversationId,
  DocumentId,
  MeetingId,
  RecordId,
  SpaceId,
  TableId,
} from '../../api/types';
import type { WorkflowId, WorkflowRunId } from '../../api/workflows';
import type { NavSection } from '../NavRail';

export type SidePaneTabKind =
  | 'new_tab'
  | 'workspace_doc'
  | 'workspace_table'
  | 'meeting'
  | 'calendar_event'
  | 'agent_chat'
  | 'agent_inspect'
  | 'workflow_run'
  | 'local_file'
  | 'git_diff'
  | 'terminal'
  | 'worktrees'
  | 'plugin_view';

export type SidePaneTabScope = 'workspace' | 'session';

export interface SidePaneDiffEntry {
  readonly id: string;
  readonly path: string;
  readonly diff: string;
  readonly worktreeId?: string;
  readonly language?: string;
  readonly additions?: number;
  readonly deletions?: number;
  readonly source?: 'agent' | 'unstaged' | 'staged';
}

export interface SidePaneTabPayload {
  readonly documentId?: DocumentId;
  readonly tableId?: TableId;
  readonly recordId?: RecordId;
  readonly meetingId?: MeetingId;
  readonly eventId?: CalendarEventId;
  readonly workflowRunId?: WorkflowRunId;
  readonly workflowId?: WorkflowId;
  readonly conversationId?: ConversationId;
  readonly isWorker?: boolean;
  readonly anchorContext?: string;
  readonly filePath?: string;
  readonly code?: string;
  readonly language?: string;
  readonly diffId?: string;
  readonly diffEntries?: readonly SidePaneDiffEntry[];
  readonly repoRoot?: string;
  readonly worktreeId?: string;
  readonly extensionId?: string;
  readonly extensionName?: string;
  readonly extensionDescription?: string;
  readonly extensionSlot?: 'side_pane' | 'detail_inspector' | 'inspector';
  readonly url?: string;
  readonly fallbackContent?: string;
}

export interface SidePaneTabDescriptor {
  readonly id?: string;
  readonly kind: SidePaneTabKind;
  readonly title: string;
  readonly uri: string;
  readonly scope?: SidePaneTabScope;
  readonly pinned?: boolean;
  readonly sessionId?: ConversationId | null;
  readonly pluginId?: string;
  readonly payload?: SidePaneTabPayload;
  readonly replaceActiveNewTab?: boolean;
}

export interface SidePaneTab {
  readonly id: string;
  readonly kind: SidePaneTabKind;
  readonly title: string;
  readonly uri: string;
  readonly scope: SidePaneTabScope;
  readonly pinned: boolean;
  readonly sessionId: ConversationId | null;
  readonly pluginId?: string;
  readonly payload?: SidePaneTabPayload;
  readonly createdAt: number;
  readonly lastActivatedAt: number;
}

export interface ClosedSidePaneTab {
  readonly tab: SidePaneTab;
  readonly closedAt: number;
}

export interface SidePaneSpaceState {
  readonly open: boolean;
  readonly fullscreen: boolean;
  readonly width: number;
  readonly tabs: readonly SidePaneTab[];
  readonly activeTabId: string | null;
  readonly recentClosed: readonly ClosedSidePaneTab[];
}

export interface SidePaneNavigationBridge {
  readonly openDocumentInWorkspace?: (documentId: DocumentId) => void;
  readonly openTableInWorkspace?: (tableId: TableId, recordId?: RecordId) => void;
  readonly openMeetingInWorkspace?: (meetingId: MeetingId) => void;
  readonly openCalendarEventInWorkspace?: (eventId: CalendarEventId) => void;
  readonly openConversationInWorkspace?: (
    conversationId: ConversationId,
    spaceId?: SpaceId,
  ) => void;
  readonly openWorkflowInWorkspace?: () => void;
  readonly navigateFdbUri?: (uri: string) => void;
}

export const SIDE_PANE_MIN_WIDTH = 280;
export const SIDE_PANE_DEFAULT_WIDTH = 420;
export const SIDE_PANE_MAX_WIDTH = 960;
export const SIDE_PANE_MAX_CLOSED = 20;

export const SIDE_PANE_SUSPENDED_SECTIONS: ReadonlySet<NavSection> = new Set([
  'settings',
  'approvals',
  'extensions',
]);

export function inferDefaultTabScope(
  kind: SidePaneTabKind,
  payload?: SidePaneTabPayload,
): SidePaneTabScope {
  if (kind === 'git_diff' || kind === 'agent_inspect') {
    return 'session';
  }
  if (kind === 'agent_chat' && payload?.isWorker) {
    return 'session';
  }
  return 'workspace';
}

export function createEmptySpaceSidePaneState(): SidePaneSpaceState {
  return {
    open: false,
    fullscreen: false,
    width: SIDE_PANE_DEFAULT_WIDTH,
    tabs: [],
    activeTabId: null,
    recentClosed: [],
  };
}
