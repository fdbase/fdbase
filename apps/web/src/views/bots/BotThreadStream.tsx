import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDown, Check, Copy, Loader2, MessageSquarePlus, Reply, Sparkles,
} from 'lucide-react';
import type { BotSummary, BotThreadMessage, BotThreadSummary } from '../../api/bots';
import { CodyncAvatar } from '../../components/codync-avatar';
import {
  buildQuoteExcerpt, extractMentions, formatMessageTime,
  parseBotMessageTrace, type QuotedBotMessage,
} from '../../hooks/botsWorkbenchHelpers';
import type { BotStreamingDraft } from '../../hooks/useBotsRealtime';
import { useSmartScrollAnchor } from '../../hooks/useSmartScrollAnchor';
import { MarkdownText } from '../chat/MarkdownText';
import { ReasoningBlock } from '../chat/ReasoningBlock';
import { ToolGroupBlock } from '../chat/ToolGroupBlock';
import { BotInlineApprovalCard } from './BotInlineApprovalCard';
import { BotDiffPatchList, BotHarnessStatusList } from './BotRichBlocks';
import { copyRichText } from './botRichBlocksParser';

export interface BotThreadStreamProps {
  readonly activeThread: BotThreadSummary | null;
  readonly activeBot: BotSummary | null;
  readonly bots: readonly BotSummary[];
  readonly messages: readonly BotThreadMessage[];
  readonly streamingDrafts: readonly BotStreamingDraft[];
  readonly sending: boolean;
  readonly onStartDirectChat: (botId: string) => void;
  readonly onOpenCreateRoom: () => void;
  readonly onOpenCreateBot: () => void;
  readonly onQuoteMessage: (quoted: QuotedBotMessage) => void;
  readonly onApprovalResolved?: () => void;
}

function isQuietPassBotMessage(msg: BotThreadMessage): boolean {
  if (msg.sender_kind !== 'bot' && msg.sender_kind !== 'system') return false;
  const trimmed = msg.content.trim();
  if (trimmed === '' || trimmed.toLowerCase() === '(pass)') return true;
  const lastLine = trimmed.split('\n').map((l) => l.trim()).filter(Boolean).pop() ?? '';
  if (/^(?:[-*+]\s|\d+[.)]\s)/.test(lastLine)) return false;
  const lower = lastLine.toLowerCase();
  return lower === '(pass)' || lower.endsWith(' (pass)') || lower.endsWith('。(pass)');
}

type StreamEntry =
  | { readonly kind: 'message'; readonly msg: BotThreadMessage }
  | { readonly kind: 'collapsed_pass'; readonly key: string; readonly count: number; readonly latestAt: string };

export function BotThreadStream({
  activeThread, activeBot, bots, messages, streamingDrafts, sending,
  onStartDirectChat, onOpenCreateRoom, onOpenCreateBot, onQuoteMessage, onApprovalResolved,
}: BotThreadStreamProps) {
  const copyTimerRef = useRef<number | null>(null);
  const [copiedMsgId, setCopiedMsgId] = useState<string | null>(null);

  const streamEntries = useMemo<StreamEntry[]>(() => {
    const out: StreamEntry[] = [];
    let idx = 0;
    while (idx < messages.length) {
      if (isQuietPassBotMessage(messages[idx])) {
        const start = idx;
        while (idx < messages.length && isQuietPassBotMessage(messages[idx])) idx += 1;
        const count = idx - start;
        if (count >= 2) {
          out.push({
            kind: 'collapsed_pass',
            key: `quiet-pass-${messages[start].id}-${count}`,
            count,
            latestAt: messages[idx - 1].created_at,
          });
        } else {
          out.push({ kind: 'message', msg: messages[start] });
        }
      } else {
        out.push({ kind: 'message', msg: messages[idx] });
        idx += 1;
      }
    }
    return out;
  }, [messages]);

  const botNameById = useMemo(() => new Map(bots.map((b) => [b.id, b.display_name])), [bots]);
  const contentSignature = useMemo(() => {
    const draftsSig = streamingDrafts
      .map((d) => `${d.key}:${d.content.length}:${d.thinking?.length ?? 0}:${d.steps.length}`)
      .join('|');
    return `${messages.length}:${draftsSig}:${sending ? 1 : 0}`;
  }, [messages.length, streamingDrafts, sending]);

  const {
    containerRef: scrollRef,
    showScrollBottom,
    handleScroll,
    scrollToBottom,
  } = useSmartScrollAnchor({
    resetKey: activeThread?.id ?? null,
    contentSignature,
    thresholdPx: 84,
  });

  useEffect(() => () => {
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
  }, []);

  const handleCopyMessage = useCallback(async (msgId: string, text: string) => {
    try {
      await copyRichText(text);
      setCopiedMsgId(msgId);
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => {
        setCopiedMsgId(null);
        copyTimerRef.current = null;
      }, 1500);
    } catch {
      // Ignore clipboard errors silently.
    }
  }, []);

  if (!activeThread && !activeBot) {
    return (
      <div className="bots-stream-empty">
        <CodyncAvatar seed="fdbase-team" size="lg" variant="room" />
        <h2 className="bots-empty-title">组建你的 AI 同事</h2>
        <div className="bots-empty-actions">
          <button type="button" className="bots-primary-btn" onClick={onOpenCreateBot}>
            <Sparkles size={14} strokeWidth={1.75} />
            <span>新建 AI 同事</span>
          </button>
          {bots.length > 0 ? (
            <button type="button" className="bots-ghost-btn" onClick={onOpenCreateRoom}>
              <MessageSquarePlus size={14} strokeWidth={1.75} />
              <span>新建协作房间</span>
            </button>
          ) : null}
        </div>
      </div>
    );
  }

  if (!activeThread && activeBot) {
    return (
      <div className="bots-stream-empty">
        <CodyncAvatar seed={activeBot.handle || activeBot.id} size="lg" variant="bot" />
        <h2 className="bots-empty-title">{activeBot.display_name}</h2>
        <p className="bots-empty-meta">
          @{activeBot.handle}{activeBot.model_hint ? ` · ${activeBot.model_hint}` : ''}
        </p>
        {activeBot.description ? (
          <p className="bots-empty-desc">{activeBot.description}</p>
        ) : null}
        <div className="bots-empty-actions">
          <button type="button" className="bots-primary-btn" onClick={() => onStartDirectChat(activeBot.id)}>
            发起直聊
          </button>
        </div>
      </div>
    );
  }

  const isDirectThread = Boolean(
    activeThread && activeThread.participant_bot_ids.length === 1,
  );

  return (
    <div className="bots-stream-shell">
      <div ref={scrollRef} className="bots-messages-scroll" aria-live="polite" onScroll={handleScroll}>
        <div className="bots-messages-inner">
          {messages.length === 0 && streamingDrafts.length === 0 ? (
            <div className="bots-empty-note">
              {isDirectThread ? (
                '暂无消息'
              ) : (
                <>
                  输入 <code>@all</code> 或 <code>@标识</code> 发起协作
                </>
              )}
            </div>
          ) : null}

          {streamEntries.map((entry) => {
            if (entry.kind === 'collapsed_pass') {
              return (
                <div key={entry.key} className="bots-system-notice">
                  <span>值班巡检（{entry.count} 次无异常）</span>
                  <span className="bots-message-time tabular-nums">{formatMessageTime(entry.latestAt)}</span>
                </div>
              );
            }
            const msg = entry.msg;
            const isUser = msg.sender_kind === 'user';
            if (msg.sender_kind === 'system') {
              return (
                <div key={msg.id} className="bots-system-notice">
                  <span>{msg.content}</span>
                  <span className="bots-message-time tabular-nums">{formatMessageTime(msg.created_at)}</span>
                </div>
              );
            }
            const parsed = isUser
              ? { cleanContent: msg.content, steps: [], harnessStatuses: [], diffPatches: [] }
              : parseBotMessageTrace(msg.content);
            const mentions = msg.mentions && msg.mentions.length > 0 ? msg.mentions : extractMentions(msg.content);
            const senderLabel = isUser ? '我' : (botNameById.get(msg.sender_id) ?? msg.sender_name);
            const copyPayload = parsed.cleanContent || msg.content;
            const hasRichBlocks =
              parsed.harnessStatuses.length > 0 || parsed.diffPatches.length > 0;
            const showBubble =
              mentions.length > 0 || Boolean(parsed.cleanContent) || !hasRichBlocks;

            return (
              <article key={msg.id} className={`bots-message-row${isUser ? ' is-user' : ' is-agent'}`}>
                <div className="bots-message-head">
                  {!isUser ? (
                    <CodyncAvatar
                      seed={botNameById.get(msg.sender_id) ?? (msg.sender_name || msg.sender_id)}
                      size="sm"
                      variant="bot"
                    />
                  ) : null}
                  <span className="bots-message-sender">{senderLabel}</span>
                  <span className="bots-message-time tabular-nums">{formatMessageTime(msg.created_at)}</span>
                </div>

                {!isUser && parsed.thinking ? (
                  <div className="bots-trace-wrap">
                    <ReasoningBlock content={parsed.thinking} isStreaming={false} />
                  </div>
                ) : null}

                {parsed.steps.length > 0 ? (
                  <div className="bots-trace-wrap">
                    <ToolGroupBlock
                      steps={parsed.steps}
                      renderInlineApproval={(step, idx) =>
                        step.approval_id ? (
                          <BotInlineApprovalCard
                            key={`${msg.id}-approval-${step.approval_id}-${idx}`}
                            approvalId={step.approval_id}
                            toolName={step.tool_name}
                            summary={step.summary}
                            onDecided={() => onApprovalResolved?.()}
                          />
                        ) : null
                      }
                    />
                  </div>
                ) : null}

                {!isUser ? <BotHarnessStatusList blocks={parsed.harnessStatuses} keyPrefix={msg.id} /> : null}

                {showBubble ? (
                  <div className={`bots-message-bubble${isUser ? ' is-user' : ' is-agent'}`}>
                    {mentions.length > 0 ? (
                      <div className="bots-message-mentions">
                        {mentions.map((handle) => <span key={handle} className="bots-mention-tag">@{handle}</span>)}
                      </div>
                    ) : null}
                    {parsed.cleanContent ? (
                      <MarkdownText content={parsed.cleanContent} className="bots-markdown selectable" />
                    ) : null}
                  </div>
                ) : null}

                {!isUser ? <BotDiffPatchList blocks={parsed.diffPatches} keyPrefix={msg.id} /> : null}

                <div className="bots-message-actions" role="toolbar" aria-label="消息快捷操作">
                  <button
                    type="button"
                    className={`bots-msg-action-btn${copiedMsgId === msg.id ? ' is-copied' : ''}`}
                    aria-label={copiedMsgId === msg.id ? '已复制正文' : '复制正文'}
                    onClick={() => void handleCopyMessage(msg.id, copyPayload)}
                  >
                    {copiedMsgId === msg.id ? (
                      <><Check size={12} strokeWidth={2} aria-hidden="true" /><span>已复制</span></>
                    ) : (
                      <><Copy size={12} strokeWidth={1.75} aria-hidden="true" /><span>复制</span></>
                    )}
                  </button>
                  <button
                    type="button"
                    className="bots-msg-action-btn"
                    aria-label="引用回复"
                    onClick={() =>
                      onQuoteMessage({
                        id: msg.id,
                        senderName: senderLabel,
                        excerpt: buildQuoteExcerpt(copyPayload),
                      })
                    }
                  >
                    <Reply size={12} strokeWidth={1.75} aria-hidden="true" />
                    <span>引用回复</span>
                  </button>
                </div>
              </article>
            );
          })}

          {streamingDrafts.map((draft) => {
            const displayName = botNameById.get(draft.botId) ?? draft.botName;
            const parsedDraft = draft.content ? parseBotMessageTrace(draft.content) : null;
            const draftMarkdown = parsedDraft ? parsedDraft.cleanContent : '';
            const hasDraftRich = Boolean(
              parsedDraft &&
                (parsedDraft.harnessStatuses.length > 0 || parsedDraft.diffPatches.length > 0),
            );
            return (
              <article key={draft.key} className="bots-message-row is-agent">
                <div className="bots-message-head">
                  <CodyncAvatar seed={draft.botSlug || draft.botId} size="sm" variant="bot" />
                  <span className="bots-message-sender">{displayName}</span>
                  <span className="bots-message-time">回复中…</span>
                </div>

                {draft.thinking || draft.isThinking ? (
                  <div className="bots-trace-wrap">
                    <ReasoningBlock
                      content={draft.thinking ?? ''}
                      isStreaming={Boolean(draft.isThinking)}
                      elapsedMs={draft.thinkingElapsedMs}
                    />
                  </div>
                ) : null}

                {draft.steps.length > 0 ? (
                  <div className="bots-trace-wrap">
                    <ToolGroupBlock
                      steps={draft.steps}
                      isStreaming
                      renderInlineApproval={(step, idx) =>
                        step.approval_id ? (
                          <BotInlineApprovalCard
                            key={`${draft.key}-approval-${step.approval_id}-${idx}`}
                            approvalId={step.approval_id}
                            toolName={step.tool_name}
                            summary={step.summary}
                            onDecided={() => onApprovalResolved?.()}
                          />
                        ) : null
                      }
                    />
                  </div>
                ) : null}

                {parsedDraft ? <BotHarnessStatusList blocks={parsedDraft.harnessStatuses} keyPrefix={draft.key} /> : null}

                {draftMarkdown || (!hasDraftRich && !draft.thinking && !draft.isThinking) ? (
                  <div className="bots-message-bubble is-agent">
                    {draftMarkdown ? (
                      <MarkdownText content={draftMarkdown} isStreaming className="bots-markdown selectable" />
                    ) : (
                      <div className="chat-streaming-indicator" aria-label="正在生成回复">
                        <span className="chat-streaming-dot" />
                        <span className="chat-streaming-dot" />
                        <span className="chat-streaming-dot" />
                      </div>
                    )}
                  </div>
                ) : null}

                {parsedDraft ? <BotDiffPatchList blocks={parsedDraft.diffPatches} keyPrefix={draft.key} /> : null}
              </article>
            );
          })}

          {sending && streamingDrafts.length === 0 ? (
            <div className="bots-sending-row" role="status">
              <Loader2 size={14} strokeWidth={2} className="bots-spin" />
              <span>同事正在协作处理中…</span>
            </div>
          ) : null}
        </div>
      </div>

      {showScrollBottom ? (
        <div className="bots-scroll-bottom-wrap">
          <button
            type="button"
            className="bots-scroll-bottom-btn tone-focus"
            onClick={() => scrollToBottom('smooth')}
            aria-label="回到底部"
          >
            <ArrowDown size={13} strokeWidth={2} aria-hidden="true" />
            <span>回到底部</span>
          </button>
        </div>
      ) : null}
    </div>
  );
}
