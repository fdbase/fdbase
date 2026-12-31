import {
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type KeyboardEvent,
} from 'react';
import { ArrowUp, CornerDownRight, Square, X } from 'lucide-react';
import type { BotSummary } from '../../api/bots';
import { CodyncAvatar } from '../../components/codync-avatar';
import {
  applyMentionCandidate,
  buildMentionCandidates,
  getActiveMentionQuery,
  isImeComposing,
  type MentionRange,
  type QuotedBotMessage,
} from '../../hooks/botsWorkbenchHelpers';

export interface BotComposerProps {
  readonly bots: readonly BotSummary[];
  readonly disabled: boolean;
  readonly sending: boolean;
  readonly placeholder: string;
  readonly quotedMessage: QuotedBotMessage | null;
  readonly onClearQuote: () => void;
  readonly onSend: (content: string) => Promise<boolean>;
  readonly onStop?: () => void;
}

const MAX_TEXTAREA_HEIGHT_PX = 160;

export function BotComposer({
  bots,
  disabled,
  sending,
  placeholder,
  quotedMessage,
  onClearQuote,
  onSend,
  onStop,
}: BotComposerProps) {
  const [text, setText] = useState('');
  const [mentionRange, setMentionRange] = useState<MentionRange | null>(null);
  const [highlightIndex, setHighlightIndex] = useState(0);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  const enabledBots = useMemo(() => bots.filter((b) => b.enabled), [bots]);

  const mentionCandidates = useMemo(() => {
    if (!mentionRange) return [];
    return buildMentionCandidates(enabledBots, mentionRange.query);
  }, [enabledBots, mentionRange]);

  const activeHighlight =
    mentionCandidates.length > 0
      ? Math.min(highlightIndex, mentionCandidates.length - 1)
      : 0;

  useLayoutEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, MAX_TEXTAREA_HEIGHT_PX)}px`;
  }, [text]);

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
    if (disabled || sending || !text.trim()) return;
    const payload = text.trim();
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
        return;
      }
    }

    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      void submit();
    }
  };

  return (
    <div className="bots-composer-wrap">
      {mentionRange && mentionCandidates.length > 0 ? (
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
      ) : null}

      <div className="bots-composer">
        {quotedMessage ? (
          <div className="bots-composer-quote" role="status">
            <CornerDownRight size={13} strokeWidth={1.75} className="bots-quote-icon" aria-hidden="true" />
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

        <textarea
          ref={textareaRef}
          className="bots-textarea"
          rows={1}
          value={text}
          onChange={handleChange}
          onKeyDown={handleKeyDown}
          placeholder={placeholder}
          aria-label="协作消息输入框"
          disabled={disabled || sending}
        />

        <div className="bots-composer-toolbar">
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

          <div className="bots-composer-slot">
            {sending && onStop ? (
              <button
                type="button"
                className="bots-stop-btn"
                aria-label="停止发送"
                onClick={onStop}
              >
                <Square size={12} strokeWidth={2.2} />
              </button>
            ) : (
              <button
                type="button"
                className="bots-send-btn"
                aria-label="发送协作消息"
                disabled={disabled || sending || !text.trim()}
                onClick={() => void submit()}
              >
                <ArrowUp size={16} strokeWidth={2.1} />
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
