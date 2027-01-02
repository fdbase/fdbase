import { useEffect, useState } from 'react';
import { Hash, PanelRight, Search, Users } from 'lucide-react';
import { listConversationParticipants } from '../../api/comm';
import type { ConversationSummary } from '../../api/types';
import { ActionTooltip } from '../../primitives';

export interface ChatHeaderProps {
  readonly conversation: ConversationSummary;
  readonly sessionSearchOpen: boolean;
  readonly hasSidePane: boolean;
  readonly onToggleSessionSearch: () => void;
  readonly onOpenParticipants: () => void;
  readonly onOpenSidePane?: () => void;
}

export function ChatHeader({
  conversation, sessionSearchOpen, hasSidePane, onToggleSessionSearch, onOpenParticipants, onOpenSidePane,
}: ChatHeaderProps) {
  const isMulti = conversation.space_kind === 'group' || conversation.space_kind === 'topic';
  const [memberCount, setMemberCount] = useState<number | null>(null);

  useEffect(() => {
    if (!isMulti) { setMemberCount(null); return; }
    const c = new AbortController();
    listConversationParticipants(conversation.id, c.signal)
      .then((rows) => { if (!c.signal.aborted) setMemberCount(rows.length); })
      .catch(() => { if (!c.signal.aborted) setMemberCount(null); });
    return () => c.abort();
  }, [conversation.id, isMulti]);

  const title = conversation.title?.trim() || (conversation.conversation_kind === 'supervisor' ? '总管' : conversation.agent_name?.trim() || '未命名会话');

  return (
    <header className="chat-wechat-header" data-chat-wechat-header="">
      <div className="chat-wechat-header-title-row">
        {conversation.space_kind === 'topic' ? <Hash size={15} strokeWidth={1.9} className="chat-wechat-header-hash" aria-hidden="true" /> : null}
        <h2 className="chat-wechat-header-title truncate">{title}</h2>
        {isMulti && memberCount !== null && memberCount > 0 ? <span className="chat-wechat-header-count tabular-nums" data-chat-member-count={memberCount}>({memberCount})</span> : null}
      </div>
      <div className="chat-wechat-header-actions">
        <ActionTooltip label="搜索聊天记录" side="bottom">
          <button type="button" className={`chat-wechat-header-btn${sessionSearchOpen ? ' is-active' : ''}`} aria-label="搜索聊天记录" aria-pressed={sessionSearchOpen} onClick={onToggleSessionSearch}><Search size={15} strokeWidth={1.75} /></button>
        </ActionTooltip>
        <ActionTooltip label="会话成员" side="bottom">
          <button type="button" className="chat-wechat-header-btn" aria-label="会话成员" onClick={onOpenParticipants}><Users size={15} strokeWidth={1.75} /></button>
        </ActionTooltip>
        {hasSidePane && onOpenSidePane ? (
          <ActionTooltip label="打开副屏" side="bottom">
            <button type="button" className="chat-wechat-header-btn" aria-label="打开副屏" onClick={onOpenSidePane}><PanelRight size={15} strokeWidth={1.75} /></button>
          </ActionTooltip>
        ) : null}
      </div>
    </header>
  );
}
