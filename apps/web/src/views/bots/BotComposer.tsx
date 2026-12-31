import {
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type KeyboardEvent,
  type RefObject,
} from 'react';
import { CornerDownRight, X } from 'lucide-react';
import type { BotSummary } from '../../api/bots';
import type { GatewayModelEntry, ReasoningEffort } from '../../api/types';
import { CodyncAvatar } from '../../components/codync-avatar';
import {
  applyMentionCandidate,
  buildMentionCandidates,
  getActiveMentionQuery,
  isImeComposing,
  type MentionRange,
  type QuotedBotMessage,
} from '../../hooks/botsWorkbenchHelpers';
import type { QueuedComposerMessage } from '../../hooks/streamCoalescer';
import { ZCodeComposer } from '../chat/ZCodeComposer';

export interface BotComposerProps {
  readonly bots: readonly BotSummary[];
  readonly isDirectMode?: boolean;
  readonly textareaRef?: RefObject<HTMLTextAreaElement | null>;
  readonly disabled: boolean;
  readonly sending: boolean;
  readonly placeholder: string;
  readonly quotedMessage: QuotedBotMessage | null;
  readonly onClearQuote: () => void;
  readonly onSend: (content: string) => Promise<boolean>;
  readonly onStop?: () => void;
  readonly models?: readonly GatewayModelEntry[];
  readonly selectedModelKey?: string;
  readonly recentModelKeys?: readonly string[];
  readonly onModelChange?: (key: string) => void;
  readonly reasoningEffort?: ReasoningEffort;
  readonly supportedEffortLevels?: readonly ReasoningEffort[];
  readonly onReasoningEffortChange?: (effort: ReasoningEffort) => void;
  readonly contextWindow?: number | null;
  readonly queuedMessages?: readonly QueuedComposerMessage[];
  readonly onQueueMessage?: (content: string) => void;
  readonly onRemoveQueued?: (id: string) => void;
  readonly onClearQueued?: () => void;
}

export function BotComposer({
  bots,
  isDirectMode = false,
  textareaRef: externalTextareaRef,
  disabled,
  sending,
  placeholder,
  quotedMessage,
  onClearQuote,
  onSend,
  onStop,
  models = [],
  selectedModelKey = '',
  recentModelKeys = [],
  onModelChange,
  reasoningEffort = 'off',
  supportedEffortLevels = [],
  onReasoningEffortChange,
  contextWindow,
  queuedMessages = [],
  onQueueMessage,
  onRemoveQueued,
  onClearQueued,
}: BotComposerProps) {
  const [text, setText] = useState('');
  const [mentionRange, setMentionRange] = useState<MentionRange | null>(null);
  const [highlightIndex, setHighlightIndex] = useState(0);
  const internalTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const textareaRef = externalTextareaRef ?? internalTextareaRef;

  const enabledBots = useMemo(() => bots.filter((b) => b.enabled), [bots]);

  const mentionCandidates = useMemo(() => {
    if (!mentionRange) return [];
    return buildMentionCandidates(enabledBots, mentionRange.query, {
      includeAll: !isDirectMode,
    });
  }, [enabledBots, isDirectMode, mentionRange]);

  const activeHighlight =
    mentionCandidates.length > 0
      ? Math.min(highlightIndex, mentionCandidates.length - 1)
      : 0;

  const handleChange = (event: ChangeEvent<HTMLTextAreaElement>) => {
    const nextValue = event.target.value;
    const cursor = event.target.selectionStart ?? nextValue.length;
    setText(nextValue);
    const activeQuery = getActiveMentionQuery(nextValue, cursor);
    setMentionRange(activeQuery);
    if (activeQuery) {
      setHighlightIndex(0);
    }
  };

  const selectCandidate = (handle: string) => {
    if (!mentionRange) return;
    const { nextText, nextCursor } = applyMentionCandidate(
      text,
      mentionRange,
      handle,
    );
    setText(nextText);
    setMentionRange(null);
    setHighlightIndex(0);
    window.requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(nextCursor, nextCursor);
      }
    });
  };

  const insertQuickMention = (handle: string) => {
    const prefix =
      text.trim().length > 0 && !text.endsWith(' ') ? `${text} ` : text;
    const nextText = `${prefix}@${handle} `;
    setText(nextText);
    setMentionRange(null);
    window.requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(nextText.length, nextText.length);
      }
    });
  };

  const submit = async () => {
    if (disabled || !text.trim()) return;
    const payload = text.trim();
    if (sending) {
      onQueueMessage?.(payload);
      setText('');
      setMentionRange(null);
      setHighlightIndex(0);
      return;
    }
    const ok = await onSend(payload);
    if (ok) {
      setText('');
      setMentionRange(null);
      setHighlightIndex(0);
    }
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (isImeComposing(event)) return;

    if (mentionRange && mentionCandidates.length > 0) {
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        setHighlightIndex((prev) => (prev + 1) % mentionCandidates.length);
        return;
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault();
        setHighlightIndex(
          (prev) =>
            (prev - 1 + mentionCandidates.length) % mentionCandidates.length,
        );
        return;
      }
      if (event.key === 'Enter' || event.key === 'Tab') {
        event.preventDefault();
        const chosen = mentionCandidates[activeHighlight];
        if (chosen) selectCandidate(chosen.handle);
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        setMentionRange(null);
      }
    }
  };

  const mentionPopover =
    mentionRange && mentionCandidates.length > 0 ? (
      <div
        className="bots-mention-popover"
        role="listbox"
        aria-label="提及同事补全"
      >
        {mentionCandidates.map((candidate, index) => (
          <button
            key={candidate.handle}
            type="button"
            role="option"
            aria-selected={index === activeHighlight}
            className={`bots-mention-option${index === activeHighlight ? ' is-highlighted' : ''}`}
            onMouseDown={(e) => {
              e.preventDefault();
              selectCandidate(candidate.handle);
            }}
          >
            <CodyncAvatar
              seed={candidate.seed}
              size="xs"
              variant={candidate.isAll ? 'room' : 'bot'}
            />
            <span className="bots-mention-option-body">
              <span className="bots-mention-option-title">
                {candidate.label}
                <span className="bots-mention-option-handle">
                  @{candidate.handle}
                </span>
              </span>
              <span className="bots-mention-option-sub truncate">
                {candidate.subtitle}
              </span>
            </span>
          </button>
        ))}
      </div>
    ) : null;

  const topSlot = (
    <>
      {quotedMessage ? (
        <div className="bots-composer-quote" role="status">
          <CornerDownRight
            size={13}
            strokeWidth={1.75}
            className="bots-quote-icon"
            aria-hidden="true"
          />
          <span className="bots-composer-quote-text truncate">
            回复 {quotedMessage.senderName}：{quotedMessage.excerpt}
          </span>
          <button
            type="button"
            className="bots-composer-quote-close"
            aria-label="取消引用"
            onClick={onClearQuote}
          >
            <X size={12} strokeWidth={2} />
          </button>
        </div>
      ) : null}

      {!isDirectMode ? (
        <div className="bots-mention-bar">
          <button
            type="button"
            className="bots-mention-chip"
            disabled={disabled}
            onClick={() => insertQuickMention('all')}
          >
            @all
          </button>
          {enabledBots.slice(0, 6).map((bot) => (
            <button
              key={bot.id}
              type="button"
              className="bots-mention-chip"
              disabled={disabled}
              onClick={() => insertQuickMention(bot.handle)}
            >
              @{bot.handle}
            </button>
          ))}
        </div>
      ) : null}
    </>
  );

  return (
    <ZCodeComposer
      className="bots-composer-wrap"
      textareaRef={textareaRef}
      value={text}
      placeholder={placeholder}
      ariaLabel="协作消息输入框"
      disabled={disabled}
      isStreaming={sending}
      popoverSlot={mentionPopover}
      topSlot={topSlot}
      models={models}
      selectedModelKey={selectedModelKey}
      recentModelKeys={recentModelKeys}
      onModelChange={onModelChange}
      reasoningEffort={reasoningEffort}
      supportedEffortLevels={supportedEffortLevels}
      onReasoningEffortChange={onReasoningEffortChange}
      contextWindow={contextWindow}
      queuedMessages={queuedMessages}
      onRemoveQueued={onRemoveQueued}
      onClearQueued={onClearQueued}
      onChange={handleChange}
      onKeyDown={handleKeyDown}
      onSubmit={() => void submit()}
      onQueueSubmit={onQueueMessage ? () => void submit() : undefined}
      onStop={onStop}
    />
  );
}
