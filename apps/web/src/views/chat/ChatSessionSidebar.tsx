import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { MessageSquare, Plus, Search, Sparkles, X } from 'lucide-react';
import { searchChatMessages } from '../../api/endpoints';
import type {
  ChatMessageSearchHit,
  ConversationId,
  ConversationSummary,
  SpaceId,
} from '../../api/types';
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

type SearchState =
  | { readonly kind: 'idle' }
  | { readonly kind: 'loading' }
  | { readonly kind: 'ready'; readonly hits: readonly ChatMessageSearchHit[]; readonly total: number }
  | { readonly kind: 'error'; readonly message: string };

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
  const [searchState, setSearchState] = useState<SearchState>({ kind: 'idle' });
  const composingRef = useRef(false);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!open) return;
    requestAnimationFrame(() => inputRef.current?.focus());
  }, [open]);

  useEffect(() => {
    const trimmed = effectiveQuery.trim();
    if (!open || !trimmed || !spaceId) {
      setSearchState({ kind: 'idle' });
      return;
    }
    const controller = new AbortController();
    setSearchState({ kind: 'loading' });
    const timer = window.setTimeout(() => {
      searchChatMessages(spaceId, trimmed, 20, controller.signal)
        .then((res) => {
          if (!controller.signal.aborted) {
            setSearchState({
              kind: 'ready',
              hits: res.hits ?? [],
              total: res.total ?? 0,
            });
          }
        })
        .catch((err) => {
          if (!controller.signal.aborted) {
            console.warn('[ChatSessionSidebar] Failed to search chat messages:', err);
            setSearchState({
              kind: 'error',
              message: '服务端全文检索暂不可用，已切换本地会话筛选。',
            });
          }
        });
    }, 220);

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [effectiveQuery, open, spaceId]);

  const filteredConversations = useMemo(() => {
    const q = effectiveQuery.trim().toLowerCase();
    if (!q) return conversations;
    return conversations.filter((c) => {
      const text = `${c.title} ${c.last_message_preview} ${c.agent_name}`.toLowerCase();
      return text.includes(q);
    });
  }, [conversations, effectiveQuery]);

  if (!open) return null;

  const handleKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      onClose();
    }
  };

  const hasQuery = effectiveQuery.trim().length > 0;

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
          placeholder="全文检索会话标题与消息内容…"
          aria-label="全文检索会话与消息"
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
        {hasQuery && searchState.kind === 'loading' ? (
          <div className="chat-session-empty" role="status">
            正在全文检索历史消息…
          </div>
        ) : hasQuery && searchState.kind === 'ready' ? (
          searchState.hits.length === 0 ? (
            <div className="chat-session-empty">没有匹配的历史消息记录</div>
          ) : (
            searchState.hits.map((hit) => {
              const active = hit.conversation_id === activeConversationId;
              const roleLabel =
                hit.role === 'user'
                  ? '用户'
                  : hit.role === 'assistant'
                    ? '助手'
                    : '系统';
              return (
                <button
                  key={`${hit.conversation_id}-${hit.message_id}`}
                  type="button"
                  className={`chat-session-row${active ? ' is-active' : ''}`}
                  onClick={() => onSelectConversation?.(hit.conversation_id)}
                >
                  <span className="chat-session-row-head">
                    <MessageSquare size={12} strokeWidth={1.75} aria-hidden="true" />
                    <span className="chat-session-row-title truncate">
                      {hit.conversation_title || '未命名对话'}
                    </span>
                  </span>
                  <span className="chat-session-row-preview truncate">
                    {roleLabel}：{stripMarkdownPreview(hit.snippet) || '命中消息内容'}
                  </span>
                </button>
              );
            })
          )
        ) : filteredConversations.length === 0 ? (
          <div className="chat-session-empty">
            {searchState.kind === 'error'
              ? searchState.message
              : '没有匹配的会话记录'}
          </div>
        ) : (
          filteredConversations.map((conv) => {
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

      {hasQuery && searchState.kind === 'ready' ? (
        <div className="chat-session-sidebar-foot">
          <Sparkles size={11} strokeWidth={1.75} aria-hidden="true" />
          <span className="tabular-nums">
            {`共命中 ${searchState.total} 条历史消息`}
          </span>
        </div>
      ) : null}
    </aside>
  );
}
