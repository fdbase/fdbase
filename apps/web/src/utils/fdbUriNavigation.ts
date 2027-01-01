import type {
  ApprovalId,
  CalendarEventId,
  ConversationId,
  DocumentId,
  MeetingId,
  RecordId,
  TableId,
} from '../api/types';
import { parseFdbTableUri } from '../hooks/tables/tableContract';
import type { NavSection } from '../shell/NavRail';

export interface FdbUriNavigationTarget {
  spaceSegment: string;
  section: NavSection;
  documentId?: DocumentId;
  tableId?: TableId;
  recordId?: RecordId;
  conversationId?: ConversationId;
  approvalId?: ApprovalId;
  meetingId?: MeetingId;
  calendarEventId?: CalendarEventId;
}

function hasUnsafeUriChars(value: string): boolean {
  if (/[\\<>"';`]/.test(value)) return true;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x20 || (code >= 0x7f && code <= 0x9f)) {
      return true;
    }
  }
  return false;
}

export function resolveFdbUriNavigation(
  rawUri: string,
): FdbUriNavigationTarget | null {
  const trimmed = rawUri.trim();
  if (!trimmed.startsWith('fdb://')) return null;
  if (hasUnsafeUriChars(trimmed)) return null;
  const lower = trimmed.toLowerCase();
  if (
    lower.includes('%2e') ||
    lower.includes('%2f') ||
    lower.includes('%5c') ||
    lower.includes('..')
  ) {
    return null;
  }

  const tableTarget = parseFdbTableUri(trimmed);
  if (tableTarget) {
    return {
      spaceSegment: tableTarget.spaceSegment,
      section: 'tables',
      tableId: tableTarget.tableId as TableId,
      recordId: tableTarget.recordId as RecordId | undefined,
    };
  }

  const [pathPart] = trimmed.slice('fdb://'.length).split('#', 2);
  const segs = pathPart.split('/').filter(Boolean);
  if (segs.length < 3) return null;

  const spaceSegment = segs[0];
  const provider = segs[1].toLowerCase();
  const kind = (segs.length >= 4 ? segs[2] : segs[1]).toLowerCase();
  const rawId = (segs.length >= 4 ? segs.slice(3) : segs.slice(2)).join('/');
  const cleanId = rawId.replace(/^\/+|\/+$/g, '');
  if (!cleanId) return null;
  if (provider === 'manual' || kind === 'manual') return null;

  if (
    provider === 'workspace' ||
    provider === 'kb' ||
    provider === 'doc' ||
    provider === 'docs' ||
    provider === 'page' ||
    provider === 'pages' ||
    provider === 'file' ||
    provider === 'files' ||
    kind === 'workspace' ||
    kind === 'kb' ||
    kind === 'doc' ||
    kind === 'page' ||
    kind === 'document' ||
    kind === 'file'
  ) {
    return {
      spaceSegment,
      section: 'kb',
      documentId: cleanId as DocumentId,
    };
  }
  if (
    provider === 'chat' ||
    provider === 'conversation' ||
    provider === 'conversations' ||
    provider === 'agent' ||
    kind === 'chat' ||
    kind === 'conversation'
  ) {
    return {
      spaceSegment,
      section: 'chat',
      conversationId: cleanId as ConversationId,
    };
  }
  if (
    provider === 'meeting' ||
    provider === 'meetings' ||
    kind === 'meeting' ||
    kind === 'meetings'
  ) {
    return {
      spaceSegment,
      section: 'meetings',
      meetingId: cleanId.split('/')[0] as MeetingId,
    };
  }
  if (provider === 'calendar' || kind === 'calendar') {
    const isEventTarget =
      kind === 'event' || kind === 'events' || segs.length === 3;
    const calendarEventId = isEventTarget
      ? (cleanId.split('/')[0] as CalendarEventId)
      : undefined;
    return {
      spaceSegment,
      section: 'calendar',
      calendarEventId: calendarEventId || undefined,
    };
  }
  if (provider === 'bot' || provider === 'bots' || kind === 'bot') {
    return { spaceSegment, section: 'bots' };
  }
  if (
    provider === 'workflow' ||
    provider === 'workflows' ||
    kind === 'workflow'
  ) {
    return { spaceSegment, section: 'workflows' };
  }
  if (
    provider === 'approval' ||
    provider === 'approvals' ||
    kind === 'approval'
  ) {
    return {
      spaceSegment,
      section: 'approvals',
      approvalId: cleanId as ApprovalId,
    };
  }
  return null;
}
