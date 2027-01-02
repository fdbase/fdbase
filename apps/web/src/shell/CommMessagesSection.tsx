import { useMemo, useState, type MouseEvent } from 'react';
import {
  Archive, ArchiveRestore, ChevronDown, ChevronRight, Folder, Laptop,
  MoreHorizontal, Pencil, Pin, PinOff, Trash2, Users,
} from 'lucide-react';
import { normalizeAgentDot } from '../api/agentHub';
import type { AttentionDot, ConversationId, ConversationSummary } from '../api/types';
import type { GroupedSpaceConversations, SplitCardPopoverState } from '../hooks/useSplitCard';
import { Popover } from '../primitives';
import { stripMarkdownPreview } from '../views/chat/approvalCopy';
import { CommAvatar, type CommAvatarKind } from './CommAvatar';

function formatTime(iso: string | null | undefined): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const n = new Date();
  const same = d.getFullYear() === n.getFullYear() && d.getMonth() === n.getMonth() && d.getDate() === n.getDate();
  return same ? `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}` : `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function resolveDot(c: ConversationSummary, dot?: AttentionDot): 'needs-you' | 'failed' | 'unread' | null {
  const s = normalizeAgentDot(c.attention_dot);
  if (s === 'needs_you' || c.pending_approval_count > 0 || dot === 'pending_approval') return 'needs-you';
  return s === 'failed' || dot === 'failed' ? 'failed' : s === 'unread' || dot === 'unread' ? 'unread' : null;
}

function resolveKind(c: ConversationSummary): CommAvatarKind {
  if (c.space_kind === 'topic' || c.space_kind === 'group') return c.space_kind;
  return c.bot_id || c.conversation_kind === 'supervisor' || c.conversation_kind === 'worker' || c.conversation_kind === 'automation' || c.agent_name?.trim() ? 'agent' : 'human';
}

export interface CommMessagesSectionProps {
  readonly groupedSpaces: readonly GroupedSpaceConversations[];
  readonly totalRegularCount: number;
  readonly isLocalWorkspace: boolean;
  readonly selectedConversationId: ConversationId | null;
  readonly attentionDots?: Readonly<Record<string, AttentionDot>>;
  readonly popover: SplitCardPopoverState;
  readonly onSetRowMenuOpen: (id: ConversationId, open: boolean) => void;
  readonly onSelectConversation?: (id: ConversationId) => void;
  readonly onTogglePinned: (conv: ConversationSummary) => void;
  readonly onToggleFolded: (conv: ConversationSummary) => void;
  readonly onManageParticipants: (conv: ConversationSummary) => void;
  readonly onRenameConversation: (conv: ConversationSummary) => void;
  readonly onDeleteConversation: (conv: ConversationSummary) => void;
}

export function CommMessagesSection(props: CommMessagesSectionProps) {
  const [foldedExpanded, setFoldedExpanded] = useState(false);

  const { pinnedItems, activeGroups, foldedItems } = useMemo(() => {
    const pinned: ConversationSummary[] = [];
    const folded: ConversationSummary[] = [];
    const groups: GroupedSpaceConversations[] = [];
    for (const g of props.groupedSpaces) {
      const normal: ConversationSummary[] = [];
      for (const c of g.items) {
        if (c.muted_folded) folded.push(c);
        else if (c.pinned) pinned.push(c);
        else normal.push(c);
      }
      if (normal.length > 0) groups.push({ ...g, items: normal });
    }
    return { pinnedItems: pinned, activeGroups: groups, foldedItems: folded };
  }, [props.groupedSpaces]);

  const renderRow = (conv: ConversationSummary) => {
    const selected = conv.id === props.selectedConversationId;
    const timeLabel = formatTime(conv.last_message_at ?? conv.updated_at);
    const rowDot = resolveDot(conv, props.attentionDots?.[conv.id]);
    const menuOpen = props.popover.kind === 'row_menu' && props.popover.conversationId === conv.id;
    const isMulti = conv.space_kind === 'group' || conv.space_kind === 'topic';
    const onCtx = (e: MouseEvent<HTMLDivElement>) => { e.preventDefault(); props.onSetRowMenuOpen(conv.id, true); };

    return (
      <div
        key={conv.id} className={`roster-item-wrap${selected ? ' is-selected' : ''}`}
        data-comm-conv-id={conv.id} data-comm-pinned={conv.pinned ? 'true' : undefined}
        data-comm-folded={conv.muted_folded ? 'true' : undefined} onContextMenu={onCtx}
      >
        <button type="button" className="roster-item" onClick={() => props.onSelectConversation?.(conv.id)} aria-current={selected ? 'true' : undefined}>
          <CommAvatar kind={resolveKind(conv)} seed={conv.agent_name || conv.title || conv.id} label={conv.title || conv.agent_name || '会话'} size="md" thinking={conv.worker_status === 'running'} />
          <span className="roster-item-body">
            <span className="roster-item-top">
              <span className="roster-item-title">{conv.title || '未命名会话'}</span>
              <span className="comm-row-meta-right">
                {conv.pinned ? <Pin size={10} strokeWidth={1.85} className="comm-pin-mark" aria-hidden="true" /> : null}
                {timeLabel ? <span className="roster-item-time tabular-nums">{timeLabel}</span> : null}
              </span>
            </span>
            <span className="roster-item-summary">{stripMarkdownPreview(conv.last_message_preview) || '等待输入消息…'}</span>
          </span>
          {rowDot ? <span className="roster-item-trail" aria-hidden="true"><span className={`notification-dot ${rowDot}`} /></span> : null}
        </button>

        <Popover.Root open={menuOpen} onOpenChange={(open) => props.onSetRowMenuOpen(conv.id, open)}>
          <Popover.Trigger className="roster-item-more-btn" aria-label={`${conv.title || '会话'} 更多操作`} onClick={(e) => e.stopPropagation()}>
            <MoreHorizontal size={14} strokeWidth={1.75} />
          </Popover.Trigger>
          <Popover.Portal>
            <Popover.Positioner side="bottom" align="end" sideOffset={4}>
              <Popover.Popup className="roster-row-menu">
                <button type="button" className="roster-row-menu-item" onClick={() => { props.onSetRowMenuOpen(conv.id, false); props.onTogglePinned(conv); }}>
                  {conv.pinned ? <PinOff size={13} strokeWidth={1.75} /> : <Pin size={13} strokeWidth={1.75} />}<span>{conv.pinned ? '取消置顶' : '置顶会话'}</span>
                </button>
                <button type="button" className="roster-row-menu-item" onClick={() => { props.onSetRowMenuOpen(conv.id, false); props.onToggleFolded(conv); }}>
                  {conv.muted_folded ? <ArchiveRestore size={13} strokeWidth={1.75} /> : <Archive size={13} strokeWidth={1.75} />}<span>{conv.muted_folded ? '移出折叠' : '折叠低频会话'}</span>
                </button>
                {isMulti ? <button type="button" className="roster-row-menu-item" onClick={() => { props.onSetRowMenuOpen(conv.id, false); props.onManageParticipants(conv); }}><Users size={13} strokeWidth={1.75} /><span>成员管理</span></button> : null}
                <button type="button" className="roster-row-menu-item" onClick={() => props.onRenameConversation(conv)}><Pencil size={13} strokeWidth={1.75} /><span>重命名</span></button>
                <button type="button" className="roster-row-menu-item is-danger" onClick={() => props.onDeleteConversation(conv)}><Trash2 size={13} strokeWidth={1.75} /><span>删除会话</span></button>
              </Popover.Popup>
            </Popover.Positioner>
          </Popover.Portal>
        </Popover.Root>
      </div>
    );
  };

  if (pinnedItems.length === 0 && activeGroups.length === 0 && foldedItems.length === 0) {
    return <div className="roster-empty">{props.totalRegularCount === 0 ? '暂无消息，点击右上角 + 发起沟通' : '没有匹配的会话'}</div>;
  }

  return (
    <>
      {pinnedItems.length > 0 ? (
        <section className="roster-group" aria-label="置顶消息">
          <div className="comm-section-head"><span>置顶</span></div>
          {pinnedItems.map(renderRow)}
        </section>
      ) : null}
      {activeGroups.map((g) => (
        <section key={g.id} className="roster-group">
          <div className="roster-group-header">
            <span className="roster-group-label">
              {props.isLocalWorkspace ? <Laptop size={13} strokeWidth={1.75} className="roster-group-icon" aria-hidden="true" /> : <Folder size={13} strokeWidth={1.75} className="roster-group-icon" aria-hidden="true" />}
              <span className="roster-group-name">{g.name}</span>
            </span>
          </div>
          {g.items.map(renderRow)}
        </section>
      ))}
      {foldedItems.length > 0 ? (
        <section className="roster-group" aria-label="折叠的沟通">
          <button type="button" className="comm-folded-toggle" aria-expanded={foldedExpanded} data-comm-folded-toggle="" onClick={() => setFoldedExpanded((v) => !v)}>
            <span className="comm-folded-toggle-left"><Archive size={14} strokeWidth={1.75} aria-hidden="true" /><span>折叠的沟通</span></span>
            {foldedExpanded ? <ChevronDown size={14} strokeWidth={1.75} aria-hidden="true" /> : <ChevronRight size={14} strokeWidth={1.75} aria-hidden="true" />}
          </button>
          {foldedExpanded ? foldedItems.map(renderRow) : null}
        </section>
      ) : null}
    </>
  );
}
