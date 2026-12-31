import { useEffect, useMemo, useRef } from 'react';
import { Loader2, MessageSquarePlus, Sparkles } from 'lucide-react';
import type {
  BotSummary,
  BotThreadMessage,
  BotThreadSummary,
} from '../../api/bots';
import { CodyncAvatar } from '../../components/codync-avatar';
import {
  extractMentions,
  formatMessageTime,
  parseBotMessageTrace,
} from '../../hooks/botsWorkbenchHelpers';
import { MarkdownText } from '../chat/MarkdownText';
import { ThinkingRow } from '../chat/ThinkingRow';

export interface BotThreadStreamProps {
  readonly activeThread: BotThreadSummary | null;
  readonly activeBot: BotSummary | null;
  readonly bots: readonly BotSummary[];
  readonly messages: readonly BotThreadMessage[];
  readonly sending: boolean;
  readonly onStartDirectChat: (botId: string) => void;
  readonly onOpenCreateRoom: () => void;
  readonly onOpenCreateBot: () => void;
}

export function BotThreadStream({
  activeThread,
  activeBot,
  bots,
  messages,
  sending,
  onStartDirectChat,
  onOpenCreateRoom,
  onOpenCreateBot,
}: BotThreadStreamProps) {
  const bottomRef = useRef<HTMLDivElement | null>(null);
  const botNameById = useMemo(
    () => new Map(bots.map((b) => [b.id, b.display_name])),
    [bots],
  );

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [messages.length, sending, activeThread?.id]);

  // Case 1: Empty workspace — no rooms and no bots yet
  if (!activeThread && !activeBot) {
    return (
      <div className="bots-stream-empty">
        <CodyncAvatar seed="fdbase-team" size="lg" variant="room" />
        <h2 className="bots-empty-title">组建你的 AI 同事与协作群</h2>
        <p className="bots-empty-desc">
          为不同岗位创建具名 AI 同事，或在协作房间里用 @ 提及多位同事分工配合。
        </p>
        <div className="bots-empty-actions">
          <button
            type="button"
            className="bots-primary-btn"
            onClick={onOpenCreateBot}
          >
            <Sparkles size={14} strokeWidth={1.75} />
            <span>新建 AI 同事</span>
          </button>
          {bots.length > 0 ? (
            <button
              type="button"
              className="bots-ghost-btn"
              onClick={onOpenCreateRoom}
            >
              <MessageSquarePlus size={14} strokeWidth={1.75} />
              <span>新建协作房间</span>
            </button>
          ) : null}
        </div>
      </div>
    );
  }

  // Case 2: A bot is selected and has no 1:1 direct thread yet
  if (!activeThread && activeBot) {
    return (
      <div className="bots-stream-empty">
        <CodyncAvatar
          seed={activeBot.handle || activeBot.id}
          size="lg"
          variant="bot"
        />
        <h2 className="bots-empty-title">{activeBot.display_name}</h2>
        <p className="bots-empty-meta">
          @{activeBot.handle}
          {activeBot.model_hint ? ` · ${activeBot.model_hint}` : ''}
        </p>
        <p className="bots-empty-desc">
          {activeBot.description ||
            '在下方直接输入消息，或点击按钮开启与这位同事的专属直聊。'}
        </p>
        <div className="bots-empty-actions">
          <button
            type="button"
            className="bots-primary-btn"
            onClick={() => onStartDirectChat(activeBot.id)}
          >
            发起直聊
          </button>
        </div>
      </div>
    );
  }

  // Case 3: Active thread transcript
  return (
    <div className="bots-messages-scroll" aria-live="polite">
      {messages.length === 0 ? (
        <div className="bots-empty-note">
          房间已就绪，输入 <code>@all</code> 或 <code>@同事标识</code>{' '}
          发起协作讨论。
        </div>
      ) : (
        messages.map((msg) => {
          const isUser = msg.sender_kind === 'user';
          const isSystem = msg.sender_kind === 'system';
          const parsed = isUser
            ? { cleanContent: msg.content, steps: [] }
            : parseBotMessageTrace(msg.content);
          const mentions =
            msg.mentions && msg.mentions.length > 0
              ? msg.mentions
              : extractMentions(msg.content);

          if (isSystem) {
            return (
              <div key={msg.id} className="bots-system-notice">
                <span>{msg.content}</span>
                <span className="bots-message-time tabular-nums">
                  {formatMessageTime(msg.created_at)}
                </span>
              </div>
            );
          }

          return (
            <article
              key={msg.id}
              className={`bots-message-row${isUser ? ' is-user' : ' is-agent'}`}
            >
              <div className="bots-message-head">
                {!isUser ? (
                  <CodyncAvatar
                    seed={botNameById.get(msg.sender_id) ?? (msg.sender_name || msg.sender_id)}
                    size="sm"
                    variant="bot"
                  />
                ) : null}
                <span className="bots-message-sender">
                  {isUser ? '我' : (botNameById.get(msg.sender_id) ?? msg.sender_name)}
                </span>
                <span className="bots-message-time tabular-nums">
                  {formatMessageTime(msg.created_at)}
                </span>
              </div>

              {parsed.steps.length > 0 ? (
                <div className="bots-trace-wrap">
                  <ThinkingRow steps={parsed.steps} />
                </div>
              ) : null}

              <div
                className={`bots-message-bubble${isUser ? ' is-user' : ' is-agent'}`}
              >
                {mentions.length > 0 ? (
                  <div className="bots-message-mentions">
                    {mentions.map((handle) => (
                      <span key={handle} className="bots-mention-tag">
                        @{handle}
                      </span>
                    ))}
                  </div>
                ) : null}
                {parsed.cleanContent ? (
                  <MarkdownText
                    content={parsed.cleanContent}
                    className="bots-markdown selectable"
                  />
                ) : null}
              </div>
            </article>
          );
        })
      )}

      {sending ? (
        <div className="bots-sending-row" role="status">
          <Loader2 size={14} strokeWidth={2} className="bots-spin" />
          <span>同事正在协作处理中…</span>
        </div>
      ) : null}
      <div ref={bottomRef} />
    </div>
  );
}
