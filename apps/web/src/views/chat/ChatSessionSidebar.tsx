import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { MessageSquare, Plus, Search, Sparkles, X } from 'lucide-react';
import { listConversations } from '../../api/endpoints';
import type { ConversationId, ConversationSummary, SpaceId } from '../../api/types';
import { stripMarkdownPreview } from './approvalCopy';

export interface ChatSessionSidebarProps {
  readonly open: boolean;
  readonly spaceId: SpaceId | null;
  readonly conversations: readonly ConversationSummary[];
  readonly activeConversationId: ConversationId | null;
  readonly onSelectConversation?: (id: ConversationId) => void;
  readonly onCreateConversation?: () => void;
  readonly onClose: () => void;
}

export function ChatSessionSidebar({
  open,
  spaceId,
  conversations,
  activeConversationId,
  onSelectConversation,
  onCreateConversation,
  onClose,
}: ChatSessionSidebarProps) {
  const [query, setQuery] = useState('');
  const [effectiveQuery, setEffectiveQuery] = useState('');
  const [remoteMatches, setRemoteMatches] = useState<readonly ConversationSummary[] | null>(
    null,
  );
  const composingRef = useRef(false);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!open) return;
    requestAnimationFrame(() => inputRef.current?.focus());
  }, [open]);

  useEffect(() => {
    const trimmed = effectiveQuery.trim();
    if (!open || !trimmed) {
      setRemoteMatches(null);
      return;
    }
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      listConversations(
        { space_id: spaceId ?? undefined, q: trimmed },
        controller.signal,
      )
        .then((res) => {
          if (!controller.signal.aborted) {
            setRemoteMatches(res);
          }
        })
        .catch(() => {
          if (!controller.signal.aborted) {
            setRemoteMatches(null);
          }
        });
    }, 220);

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [effectiveQuery, open, spaceId]);

  const filtered = useMemo(() => {
    const q = effectiveQuery.trim().toLowerCase();
    const base = remoteMatches ?? conversations;
    if (!q) return base;
    if (remoteMatches) return remoteMatches;
    return base.filter((c) => {
      const text = `${c.title} ${c.last_message_preview} ${c.agent_name}`.toLowerCase();
      return text.includes(q);
    });
  }, [conversations, effectiveQuery, remoteMatches]);

  if (!open) return null;

  const handleKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      onClose();
    }
  };

  return (
    <aside className="chat-session-sidebar" aria-label="会话全文检索">
      <div className="chat-session-sidebar-head">
        <span className="chat-session-sidebar-title">
          <Search size={13} strokeWidth={1.75} aria-hidden="true" />
          <span>会话检索</span>
        </span>
        <div className="chat-session-sidebar-actions">
          {onCreateConversation ? (
            <button
              type="button"
              className="chat-split-pane-icon-btn"
              onClick={onCreateConversation}
              aria-label="新建对话"
              title="新建对话"
            >
              <Plus size={13} strokeWidth={1.85} />
            </button>
          ) : null}
          <button
            type="button"
            className="chat-split-pane-icon-btn"
            onClick={onClose}
            aria-label="关闭会话检索"
            title="关闭 (Esc)"
          >
            <X size={13} strokeWidth={1.75} />
          </button>
        </div>
      </div>

      <div className="chat-session-search-box">
        <input
          ref={inputRef}
          type="search"
          className="chat-session-search-input"
          value={query}
          placeholder="全文检索会话标题与内容…"
          aria-label="全文检索会话"
          onChange={(e) => {
            const val = e.target.value;
            setQuery(val);
            if (!composingRef.current) {
              setEffectiveQuery(val);
            }
          }}
          onCompositionStart={() => {
            composingRef.current = true;
          }}
          onCompositionEnd={(e) => {
            composingRef.current = false;
            setEffectiveQuery(e.currentTarget.value);
          }}
          onKeyDown={handleKeyDown}
        />
      </div>

      <div className="chat-session-list">
        {filtered.length === 0 ? (
          <div className="chat-session-empty">没有匹配的会话记录</div>
        ) : (
          filtered.map((conv) => {
            const active = conv.id === activeConversationId;
            return (
              <button
                key={conv.id}
                type="button"
                className={`chat-session-row${active ? ' is-active' : ''}`}
                onClick={() => onSelectConversation?.(conv.id)}
              >
                <span className="chat-session-row-head">
                  <MessageSquare size={12} strokeWidth={1.75} aria-hidden="true" />
                  <span className="chat-session-row-title truncate">
                    {conv.title || '未命名对话'}
                  </span>
                </span>
                <span className="chat-session-row-preview truncate">
                  {stripMarkdownPreview(conv.last_message_preview) || '暂无消息摘要'}
                </span>
              </button>
            );
          })
        )}
      </div>

      <div className="chat-session-sidebar-foot">
        <Sparkles size={11} strokeWidth={1.75} aria-hidden="true" />
        <span>首条消息自动生成会话标题</span>
      </div>
    </aside>
  );
}
