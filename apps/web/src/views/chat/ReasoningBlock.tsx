import { useEffect, useRef, useState } from 'react';
import { Brain, ChevronDown, ChevronRight } from 'lucide-react';
import {
  createInitialReasoningState,
  extractReasoningPreviewLine,
  formatReasoningDuration,
  toggleReasoningPanel,
  transitionReasoningStreaming,
  type ReasoningPanelState,
} from './reasoningState';
import './zcode-chat.css';

export interface ReasoningBlockProps {
  readonly content: string;
  readonly isStreaming?: boolean;
  readonly elapsedMs?: number;
  readonly className?: string;
}

/**
 * ZCode-style streaming thinking/reasoning disclosure block.
 * - Auto-expanded while streaming with a live tabular-nums elapsed timer.
 * - Auto-collapses into a concise one-line summary once thinking finishes,
 *   unless the user explicitly toggled it.
 */
export function ReasoningBlock({
  content,
  isStreaming = false,
  elapsedMs,
  className,
}: ReasoningBlockProps) {
  const [panel, setPanel] = useState<ReasoningPanelState>(() =>
    createInitialReasoningState(isStreaming, Date.now(), elapsedMs ?? 0),
  );
  const bodyRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setPanel((prev) =>
      transitionReasoningStreaming(prev, isStreaming, Date.now(), elapsedMs),
    );
  }, [isStreaming, elapsedMs]);

  useEffect(() => {
    if (!isStreaming) return;
    const timer = window.setInterval(() => {
      setPanel((prev) =>
        transitionReasoningStreaming(prev, true, Date.now(), elapsedMs),
      );
    }, 100);
    return () => window.clearInterval(timer);
  }, [isStreaming, elapsedMs]);

  useEffect(() => {
    if (!isStreaming || !panel.isOpen) return;
    const el = bodyRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
  }, [content, isStreaming, panel.isOpen]);

  const trimmed = content.trim();
  if (!trimmed && !isStreaming) {
    return null;
  }

  const durationText =
    panel.elapsedMs > 0 ? formatReasoningDuration(panel.elapsedMs) : '';
  const previewLine = !panel.isOpen && isStreaming ? extractReasoningPreviewLine(trimmed) : '';
  const rootClass = [
    'zcode-reasoning',
    isStreaming ? 'is-streaming' : '',
    className ?? '',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <div className={rootClass}>
      <button
        type="button"
        className="zcode-reasoning-trigger tone-focus"
        aria-expanded={panel.isOpen}
        aria-label={isStreaming ? '展开或收起思考过程' : `查看思考过程${durationText ? `（${durationText}）` : ''}`}
        onClick={() => setPanel((prev) => toggleReasoningPanel(prev))}
      >
        <span className="zcode-reasoning-icon" aria-hidden="true">
          <Brain size={13} strokeWidth={1.9} />
        </span>

        <span className="zcode-reasoning-label">
          <span
            className={
              isStreaming
                ? 'zcode-reasoning-title zcode-shimmer-text'
                : 'zcode-reasoning-title'
            }
          >
            {isStreaming ? '正在思考' : '已思考'}
          </span>
          {durationText ? (
            <span className="zcode-reasoning-timer tabular-nums">
              {durationText}
            </span>
          ) : null}
          {previewLine ? (
            <span className="zcode-reasoning-preview">{previewLine}</span>
          ) : null}
        </span>

        <span className="zcode-reasoning-chevron" aria-hidden="true">
          {panel.isOpen ? (
            <ChevronDown size={13} strokeWidth={1.75} />
          ) : (
            <ChevronRight size={13} strokeWidth={1.75} />
          )}
        </span>
      </button>

      {panel.isOpen && trimmed ? (
        <div
          ref={bodyRef}
          className="zcode-reasoning-body selectable"
          role="region"
          aria-label="模型思考内容"
        >
          {trimmed}
        </div>
      ) : null}
    </div>
  );
}
