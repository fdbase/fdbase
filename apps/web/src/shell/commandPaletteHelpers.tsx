import type { ReactNode } from 'react';
import { CalendarDays, FileText, MessageSquare, Table2 } from 'lucide-react';
import type {
  CalendarEventId,
  ConversationId,
  ConversationSummary,
  DocumentId,
  GlobalSearchHit,
  SpaceId,
  TableId,
} from '../api/types';
import type { NavSection } from './NavRail';

export type PaletteGroup =
  | 'actions'
  | 'plugins'
  | 'conversations'
  | 'documents'
  | 'tables'
  | 'calendar'
  | 'spaces';

export interface PaletteEntry {
  id: string;
  group: PaletteGroup;
  title: string;
  subtitle?: string;
  badge?: string;
  gradeBadge?: string;
  uriBadge?: string;
  hasAttention?: boolean;
  icon: ReactNode;
  onSelect: () => void;
}

export const PALETTE_GROUP_LABELS: Record<PaletteGroup, string> = {
  actions: '快捷操作',
  plugins: '插件动作',
  conversations: '对话',
  documents: '知识工作区',
  tables: '多维表格',
  calendar: '日程日历',
  spaces: '空间',
};

export function classifySearchHit(
  hit: GlobalSearchHit,
): 'conversations' | 'documents' | 'tables' | 'calendar' {
  if (hit.kind === 'conversation' || hit.module_id === 'chat') {
    return 'conversations';
  }
  if (hit.kind === 'table' || hit.module_id === 'tables') {
    return 'tables';
  }
  if (
    hit.kind === 'calendar_event' ||
    hit.kind === 'event' ||
    hit.module_id === 'calendar' ||
    hit.module_id === 'core.calendar' ||
    hit.uri.includes('/calendar/')
  ) {
    return 'calendar';
  }
  return 'documents';
}

export interface SearchHitEntryContext {
  searchHits: readonly GlobalSearchHit[];
  spaceNameMap: ReadonlyMap<SpaceId, string>;
  conversationById: ReadonlyMap<ConversationId, ConversationSummary>;
  onSelectConversation?: (conversation: ConversationSummary) => void;
  onSelectConversationId?: (conversationId: ConversationId) => void;
  onSelectTable?: (tableId: TableId) => void;
  onSelectCalendarEvent?: (eventId: CalendarEventId) => void;
  onSelectDocument?: (documentId: DocumentId) => void;
  onNavigate?: (section: NavSection) => void;
}

export function buildSearchHitEntries(
  ctx: SearchHitEntryContext,
): PaletteEntry[] {
  const out: PaletteEntry[] = [];
  for (const hit of ctx.searchHits) {
    const group = classifySearchHit(hit);
    const spaceName = ctx.spaceNameMap.get(hit.space_id);
    const subtitle = hit.snippet || spaceName || hit.uri;

    if (group === 'conversations') {
      const existingConv = ctx.conversationById.get(hit.id);
      out.push({
        id: `hit-conv-${hit.id}`,
        group: 'conversations',
        title: hit.title || '未命名对话',
        subtitle,
        uriBadge: hit.uri,
        hasAttention: Boolean(
          existingConv && existingConv.pending_approval_count > 0,
        ),
        icon: <MessageSquare size={15} strokeWidth={1.75} />,
        onSelect: () => {
          if (existingConv && ctx.onSelectConversation) {
            ctx.onSelectConversation(existingConv);
          } else {
            ctx.onSelectConversationId?.(hit.id);
          }
          ctx.onNavigate?.('chat');
        },
      });
    } else if (group === 'tables') {
      out.push({
        id: `hit-table-${hit.id}`,
        group: 'tables',
        title: hit.title,
        subtitle,
        uriBadge: hit.uri,
        icon: <Table2 size={15} strokeWidth={1.75} />,
        onSelect: () => {
          ctx.onSelectTable?.(hit.id);
          ctx.onNavigate?.('tables');
        },
      });
    } else if (group === 'calendar') {
      out.push({
        id: `hit-cal-${hit.id}`,
        group: 'calendar',
        title: hit.title,
        subtitle,
        uriBadge: hit.uri,
        icon: <CalendarDays size={15} strokeWidth={1.75} />,
        onSelect: () => {
          ctx.onSelectCalendarEvent?.(hit.id as CalendarEventId);
          ctx.onNavigate?.('calendar');
        },
      });
    } else {
      out.push({
        id: `hit-doc-${hit.id}`,
        group: 'documents',
        title: hit.title,
        subtitle,
        uriBadge: hit.uri,
        icon: <FileText size={15} strokeWidth={1.75} />,
        onSelect: () => {
          ctx.onSelectDocument?.(hit.id);
          ctx.onNavigate?.('kb');
        },
      });
    }
  }
  return out;
}

export function groupPaletteEntries(
  entries: readonly PaletteEntry[],
  hasQuery: boolean,
): Array<{
  group: PaletteGroup;
  label: string;
  items: Array<{ entry: PaletteEntry; flatIndex: number }>;
}> {
  const order: PaletteGroup[] = hasQuery
    ? [
        'conversations',
        'documents',
        'tables',
        'calendar',
        'plugins',
        'actions',
        'spaces',
      ]
    : [
        'actions',
        'plugins',
        'conversations',
        'documents',
        'tables',
        'calendar',
        'spaces',
      ];
  const sections: Array<{
    group: PaletteGroup;
    label: string;
    items: Array<{ entry: PaletteEntry; flatIndex: number }>;
  }> = [];

  for (const group of order) {
    const items: Array<{ entry: PaletteEntry; flatIndex: number }> = [];
    entries.forEach((entry, idx) => {
      if (entry.group === group) {
        items.push({ entry, flatIndex: idx });
      }
    });
    if (items.length > 0) {
      sections.push({
        group,
        label: PALETTE_GROUP_LABELS[group],
        items,
      });
    }
  }
  return sections;
}
