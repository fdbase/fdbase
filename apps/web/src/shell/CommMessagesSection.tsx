import { useMemo, useState, type MouseEvent } from 'react';
import { Archive, ArchiveRestore, BellOff, ChevronDown, ChevronRight, MoreHorizontal, Pencil, Pin, PinOff, Trash2, Users } from 'lucide-react';
import { normalizeAgentDot } from '../api/agentHub';
import type { AttentionDot, ConversationId, ConversationSummary } from '../api/types';
import type { SplitCardPopoverState } from '../hooks/useSplitCard';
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

function sortTs(c: ConversationSummary): number {
  const ts = Date.parse(c.last_message_at ?? c.updated_at ?? c.created_at ?? '');
  return Number.isFinite(ts) ? ts : 0;
}

function isPinnedConv(c: ConversationSummary): boolean {
  return c.pinned === true || (c.pinned === undefined && c.conversation_kind === 'supervisor');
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

const resolveTitle = (c: ConversationSummary) => c.title?.trim() || (c.conversation_kind === 'supervisor' ? '总管' : c.agent_name?.trim() || '未命名会话');

export interface CommMessagesSectionProps {
  readonly conversations: readonly ConversationSummary[];
  readonly totalCount: number;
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

  const { pinnedItems, normalItems, foldedItems } = useMemo(() => {
    const pinned: ConversationSummary[] = [];
    const normal: ConversationSummary[] = [];
    const folded: ConversationSummary[] = [];
    for (const c of props.conversations) {
      if (c.muted_folded) folded.push(c);
      else if (isPinnedConv(c)) pinned.push(c);
      else normal.push(c);
    }
    const byLatest = (a: ConversationSummary, b: ConversationSummary) => sortTs(b) - sortTs(a);
    pinned.sort(byLatest); normal.sort(byLatest); folded.sort(byLatest);
    return { pinnedItems: pinned, normalItems: normal, foldedItems: folded };
  }, [props.conversations]);

  const renderRow = (conv: ConversationSummary) => {
    const selected = conv.id === props.selectedConversationId;
    const pinned = isPinnedConv(conv);
    const title = resolveTitle(conv);
    const timeLabel = formatTime(conv.last_message_at ?? conv.updated_at);
    const rowDot = resolveDot(conv, props.attentionDots?.[conv.id]);
    const menuOpen = props.popover.kind === 'row_menu' && props.popover.conversationId === conv.id;
    const isMulti = conv.space_kind === 'group' || conv.space_kind === 'topic';
    const onCtx = (e: MouseEvent<HTMLDivElement>) => { e.preventDefault(); props.onSetRowMenuOpen(conv.id, true); };

    return (
      <div
        key={conv.id} className={`wechat-msg-row${selected ? ' is-selected' : ''}`}
        data-comm-conv-id={conv.id} data-comm-pinned={pinned ? 'true' : undefined}
        data-comm-folded={conv.muted_folded ? 'true' : undefined} onContextMenu={onCtx}
      >
        <button type="button" className="wechat-msg-btn" onClick={() => props.onSelectConversation?.(conv.id)} aria-current={selected ? 'true' : undefined}>
          <CommAvatar kind={resolveKind(conv)} seed={conv.agent_name || title || conv.id} label={title} size="md" thinking={conv.worker_status === 'running'} />
          <span className="wechat-msg-body">
            <span className="wechat-msg-top">
              <span className="wechat-msg-title truncate">{title}</span>
              {timeLabel ? <span className="wechat-msg-time tabular-nums">{timeLabel}</span> : null}
            </span>
            <span className="wechat-msg-bottom">
              <span className="wechat-msg-preview truncate">{stripMarkdownPreview(conv.last_message_preview) || '暂无消息'}</span>
              <span className="wechat-msg-trail">
                {conv.muted_folded ? <BellOff size={12} strokeWidth={1.75} className="wechat-mute-icon" aria-label="已静音折叠" /> : null}
                {rowDot ? <span className={`notification-dot ${rowDot}`} aria-hidden="true" /> : null}
              </span>
            </span>
          </span>
        </button>

        <Popover.Root open={menuOpen} onOpenChange={(open) => props.onSetRowMenuOpen(conv.id, open)}>
          <Popover.Trigger className="wechat-row-more-btn" aria-label={`${title} 更多操作`} onClick={(e) => e.stopPropagation()}>
            <MoreHorizontal size={14} strokeWidth={1.75} />
          </Popover.Trigger>
          <Popover.Portal>
            <Popover.Positioner side="bottom" align="end" sideOffset={4}>
              <Popover.Popup className="roster-row-menu">
                <button type="button" className="roster-row-menu-item" onClick={() => { props.onSetRowMenuOpen(conv.id, false); props.onTogglePinned(conv); }}>
                  {pinned ? <PinOff size={13} strokeWidth={1.75} /> : <Pin size={13} strokeWidth={1.75} />}<span>{pinned ? '取消置顶' : '置顶会话'}</span>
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

  if (pinnedItems.length === 0 && normalItems.length === 0 && foldedItems.length === 0) {
    return <div className="roster-empty">{props.totalCount === 0 ? '暂无消息，点击右上角 + 发起沟通' : '没有匹配的会话'}</div>;
  }

  const foldedPreview = foldedItems.length === 0 ? '' : foldedItems.length === 1 ? resolveTitle(foldedItems[0]) : `${resolveTitle(foldedItems[0])} 等 ${foldedItems.length} 个会话`;

  return (
    <div className="wechat-msg-list" data-comm-messages-list="">
      {pinnedItems.length > 0 ? <section className="wechat-pinned-zone" aria-label="置顶消息" data-comm-pinned-zone="">{pinnedItems.map(renderRow)}</section> : null}
      {normalItems.length > 0 ? <section className="wechat-normal-zone" aria-label="消息列表">{normalItems.map(renderRow)}</section> : null}
      {foldedItems.length > 0 ? (
        <section className="wechat-folded-zone" aria-label="折叠的沟通">
          <button type="button" className="wechat-folded-row" aria-expanded={foldedExpanded} data-comm-folded-toggle="" onClick={() => setFoldedExpanded((v) => !v)}>
            <span className="wechat-folded-avatar" aria-hidden="true"><Archive size={18} strokeWidth={1.75} /></span>
            <span className="wechat-msg-body">
              <span className="wechat-msg-top">
                <span className="wechat-msg-title truncate">折叠的沟通</span>
                <span className="wechat-folded-chevron" aria-hidden="true">{foldedExpanded ? <ChevronDown size={14} strokeWidth={1.75} /> : <ChevronRight size={14} strokeWidth={1.75} />}</span>
              </span>
              <span className="wechat-msg-bottom"><span className="wechat-msg-preview truncate">{foldedPreview}</span></span>
            </span>
          </button>
          {foldedExpanded ? foldedItems.map(renderRow) : null}
        </section>
      ) : null}
    </div>
  );
}
