import {
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
} from 'react';
import { ExternalLink, MessageSquare, Send } from 'lucide-react';
import { humanizeApiError, streamChatMessage } from '../../api/client';
import { createConversation, listMessages } from '../../api/endpoints';
import type { ConversationId } from '../../api/types';
import { createImeCompositionGuard } from '../../lib/ime';
import { useAppActions } from '../../state/app-store';
import { MarkdownText } from '../../views/chat/MarkdownText';
import { useSidePane } from './sidePaneStore';
import type { SidePaneTab } from './sidePaneTypes';

interface SideChatMessage {
  readonly id: string;
  readonly role: 'user' | 'assistant';
  readonly content: string;
}

type ChatPhase = 'idle' | 'loading' | 'streaming';

export interface SidePaneAgentChatTabProps {
  readonly tab: SidePaneTab;
}

export function SidePaneAgentChatTab({ tab }: SidePaneAgentChatTabProps) {
  const { activeSpaceId, navigation } = useSidePane();
  const { refreshConversations } = useAppActions();

  const [conversationId, setConversationId] = useState<ConversationId | null>(
    tab.payload?.conversationId ?? null,
  );
  const [messages, setMessages] = useState<readonly SideChatMessage[]>([]);
  const [draft, setDraft] = useState('');
  const [phase, setPhase] = useState<ChatPhase>('idle');
  const [error, setError] = useState<string | null>(null);

  const imeGuardRef = useRef(createImeCompositionGuard());
  const abortRef = useRef<AbortController | null>(null);
  const listEndRef = useRef<HTMLDivElement | null>(null);
  const skipHistoryLoadIdRef = useRef<ConversationId | null>(null);

  useEffect(() => {
    if (tab.payload?.conversationId) {
      setConversationId(tab.payload.conversationId);
    }
  }, [tab.payload?.conversationId]);

  useEffect(() => {
    if (!conversationId) {
      setMessages([]);
      return;
    }
    if (skipHistoryLoadIdRef.current === conversationId) {
      skipHistoryLoadIdRef.current = null;
      return;
    }
    const controller = new AbortController();
    setPhase('loading');
    setError(null);
    listMessages(conversationId, { limit: 40 }, controller.signal)
      .then((rows) => {
        if (controller.signal.aborted) return;
        setMessages(
          rows
            .filter((m) => m.role === 'user' || m.role === 'assistant')
            .map((m) => ({
              id: m.id,
              role: m.role === 'user' ? 'user' : 'assistant',
              content: m.content,
            })),
        );
      })
      .catch((err) => {
        if (!controller.signal.aborted) {
          setError(humanizeApiError(err));
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setPhase('idle');
      });
    return () => controller.abort();
  }, [conversationId]);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    listEndRef.current?.scrollIntoView?.({ block: 'end' });
  }, [messages.length]);

  const handleSend = async () => {
    const content = draft.trim();
    if (!content || phase === 'streaming') return;
    setError(null);
    setDraft('');

    const userMsgId = `local-u-${Date.now()}`;
    const assistantMsgId = `local-a-${Date.now()}`;
    setMessages((prev) => [
      ...prev,
      { id: userMsgId, role: 'user', content },
      { id: assistantMsgId, role: 'assistant', content: '' },
    ]);

    setPhase('streaming');
    const controller = new AbortController();
    abortRef.current = controller;

    try {
      let targetConvId = conversationId;
      if (!targetConvId) {
        if (!activeSpaceId) {
          throw new Error('请先选择工作空间');
        }
        const created = await createConversation(
          {
            space_id: activeSpaceId,
            title: content.slice(0, 32),
          },
          controller.signal,
        );
        targetConvId = created.id;
        skipHistoryLoadIdRef.current = created.id;
        setConversationId(created.id);
        void refreshConversations();
      }

      await streamChatMessage(
        targetConvId,
        { content },
        (ev) => {
          if (ev.type === 'delta' && ev.text) {
            setMessages((prev) =>
              prev.map((m) =>
                m.id === assistantMsgId
                  ? { ...m, content: m.content + ev.text }
                  : m,
              ),
            );
          } else if (ev.type === 'error' && 'message' in ev && typeof ev.message === 'string') {
            setError(ev.message);
          }
        },
        controller.signal,
      );
    } catch (err) {
      if (!controller.signal.aborted) {
        setError(humanizeApiError(err));
        setMessages((prev) =>
          prev.filter((m) => !(m.id === assistantMsgId && !m.content.trim())),
        );
      }
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
      }
      setPhase('idle');
    }
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (imeGuardRef.current.shouldBlockKeyEvent(event)) return;
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      void handleSend();
    }
  };

  return (
    <div className="side-pane-chat-wrap" data-testid="sidepane-agent-chat">
      <div className="side-pane-content-header">
        <div className="side-pane-content-head-meta">
          <h3 className="side-pane-content-title truncate">{tab.title}</h3>
          <span className="side-pane-content-sub truncate">
            {tab.payload?.isWorker
              ? '后台同构子对话 · 可直接插话'
              : '侧栏支线对话 · 不打断主舞台'}
          </span>
        </div>
        {conversationId && navigation.openConversationInWorkspace ? (
          <button
            type="button"
            className="side-pane-action-btn"
            onClick={() =>
              navigation.openConversationInWorkspace?.(
                conversationId,
                activeSpaceId ?? undefined,
              )
            }
          >
            <ExternalLink size={12} strokeWidth={1.75} aria-hidden="true" />
            <span>主舞台打开</span>
          </button>
        ) : null}
      </div>

      <div className="side-pane-chat-messages selectable">
        {phase === 'loading' ? (
          <div className="side-pane-empty">正在加载对话记录…</div>
        ) : messages.length === 0 ? (
          <div className="side-pane-empty">
            <span className="side-pane-empty-icon" aria-hidden="true">
              <MessageSquare size={18} strokeWidth={1.75} />
            </span>
            <p className="side-pane-empty-title">发起一条支线提问</p>
            <p className="side-pane-empty-desc">
              围绕当前主舞台的文档、表格或日程快速提问，上下文保留在当前空间。
            </p>
          </div>
        ) : (
          messages.map((msg) => (
            <div
              key={msg.id}
              className={`side-pane-chat-bubble ${
                msg.role === 'user' ? 'is-user' : 'is-assistant'
              }`}
            >
              {msg.role === 'assistant' ? (
                msg.content ? (
                  <MarkdownText content={msg.content} />
                ) : (
                  <span>思考中…</span>
                )
              ) : (
                msg.content
              )}
            </div>
          ))
        )}
        <div ref={listEndRef} />
      </div>

      <div className="side-pane-chat-composer">
        {error ? (
          <div className="side-pane-error-note" role="alert">
            {error}
          </div>
        ) : null}
        <div className="side-pane-chat-input-box">
          <textarea
            className="side-pane-chat-textarea"
            rows={2}
            placeholder="输入支线问题，Enter 发送…"
            aria-label="侧栏对话输入框"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onCompositionStart={() => imeGuardRef.current.onCompositionStart()}
            onCompositionEnd={() => imeGuardRef.current.onCompositionEnd()}
            onKeyDown={handleKeyDown}
          />
          <button
            type="button"
            className="side-pane-chat-send-btn"
            aria-label="发送消息"
            disabled={!draft.trim() || phase === 'streaming'}
            onClick={() => void handleSend()}
          >
            <Send size={13} strokeWidth={1.85} />
          </button>
        </div>
      </div>
    </div>
  );
}
