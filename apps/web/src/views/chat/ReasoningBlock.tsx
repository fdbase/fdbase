import { useEffect, useRef, useState } from 'react';
import { Brain, ChevronDown, ChevronRight } from 'lucide-react';
import {
  advanceQueuedSummary,
  createInitialReasoningState,
  createQueuedSummaryState,
  enqueueSummaryLine,
  extractReasoningPreviewLine,
  formatReasoningDuration,
  QUEUED_SUMMARY_STEP_MS,
  REASONING_COLLAPSE_UNMOUNT_MS,
  REASONING_TIMER_INTERVAL_MS,
  reconcileReasoningElapsed,
  shouldTickReasoningTimer,
  toggleReasoningPanel,
  transitionReasoningStreaming,
  type QueuedSummaryState,
  type ReasoningPanelState,
} from './reasoningState';
import './zcode-chat.css';

export interface ReasoningBlockProps {
  readonly content: string;
  readonly isStreaming?: boolean;
  readonly elapsedMs?: number;
  readonly className?: string;
}

function readDocumentHidden(): boolean {
  return typeof document !== 'undefined' && Boolean(document.hidden);
}

/**
 * ZCode-grade streaming thinking/reasoning disclosure capsule:
 * - Compact single-line capsule (<= 32px) by default during streaming with
 *   Shimmer title, bounded queued tail excerpt (`maxPending=2`, >250ms drift
 *   jump), and `tabular-nums` elapsed timer.
 * - Smooth CSS Grid expand/collapse (`0fr -> 1fr`) with 300ms delayed content
 *   unmount so collapsing never snaps.
 * - Strict manual toggle lock + 250ms timer that pauses when collapsed or when
 *   `document.hidden` (`visibilitychange`), losslessly reconciling wall time.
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
  const [bodyPhase, setBodyPhase] = useState<'mounted' | 'unmounted'>('unmounted');
  const [docHidden, setDocHidden] = useState<boolean>(readDocumentHidden);
  const [summaryQueue, setSummaryQueue] = useState<QueuedSummaryState>(() =>
    createQueuedSummaryState(extractReasoningPreviewLine(content)),
  );
  const bodyRef = useRef<HTMLDivElement | null>(null);

  const trimmed = content.trim();
  const latestPreview = extractReasoningPreviewLine(trimmed);

  // Track streaming lifecycle transitions & elapsedMs prop reconciliation
  useEffect(() => {
    setPanel((prev) =>
      transitionReasoningStreaming(prev, isStreaming, Date.now(), elapsedMs),
    );
  }, [isStreaming, elapsedMs]);

  // Listen to document visibilitychange to pause timer when hidden and reconcile on wake
  useEffect(() => {
    if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') {
      return;
    }
    const handleVisibility = () => {
      const hidden = readDocumentHidden();
      setDocHidden(hidden);
      if (!hidden) {
        setPanel((prev) => reconcileReasoningElapsed(prev, Date.now(), elapsedMs));
      }
    };
    document.addEventListener('visibilitychange', handleVisibility);
    return () => {
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, [elapsedMs]);

  // 250ms timer: runs ONLY while streaming, expanded, and document visible
  const shouldTick = shouldTickReasoningTimer({
    isStreaming,
    isOpen: panel.isOpen,
    isDocumentHidden: docHidden,
  });

  useEffect(() => {
    if (!shouldTick) return;
    setPanel((prev) => reconcileReasoningElapsed(prev, Date.now(), elapsedMs));
    const timer = window.setInterval(() => {
      setPanel((prev) => reconcileReasoningElapsed(prev, Date.now(), elapsedMs));
    }, REASONING_TIMER_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [shouldTick, elapsedMs]);

  // 300ms delayed unmount on collapse so CSS Grid transition never snaps
  useEffect(() => {
    if (panel.isOpen) {
      setBodyPhase('mounted');
      return;
    }
    if (bodyPhase !== 'mounted') return;
    const timer = window.setTimeout(() => {
      setBodyPhase('unmounted');
    }, REASONING_COLLAPSE_UNMOUNT_MS);
    return () => window.clearTimeout(timer);
  }, [panel.isOpen, bodyPhase]);

  // Bounded live queued tail excerpt while streaming & collapsed
  useEffect(() => {
    if (!latestPreview) return;
    setSummaryQueue((prev) => enqueueSummaryLine(prev, latestPreview, Date.now()));
  }, [latestPreview]);

  useEffect(() => {
    if (summaryQueue.pending.length === 0) return;
    const delay =
      summaryQueue.scheduledAtMs !== null
        ? Math.max(0, summaryQueue.scheduledAtMs - Date.now())
        : QUEUED_SUMMARY_STEP_MS;
    const timer = window.setTimeout(() => {
      setSummaryQueue((prev) => advanceQueuedSummary(prev, Date.now()));
    }, delay);
    return () => window.clearTimeout(timer);
  }, [summaryQueue]);

  // Keep expanded streaming reasoning scrolled to bottom
  useEffect(() => {
    if (!isStreaming || !panel.isOpen || bodyPhase !== 'mounted') return;
    const el = bodyRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
  }, [content, isStreaming, panel.isOpen, bodyPhase]);

  if (!trimmed && !isStreaming) {
    return null;
  }

  const durationText =
    panel.elapsedMs > 0 ? formatReasoningDuration(panel.elapsedMs) : '';
  const previewLine =
    !panel.isOpen && isStreaming
      ? summaryQueue.current || latestPreview
      : '';
  const rootClass = [
    'zcode-reasoning',
    isStreaming ? 'is-streaming' : '',
    panel.isOpen ? 'is-open' : '',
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
        aria-label={
          isStreaming
            ? '展开或收起思考过程'
            : `查看思考过程${durationText ? `（${durationText}）` : ''}`
        }
        onClick={() =>
          setPanel((prev) => toggleReasoningPanel(prev, Date.now(), elapsedMs))
        }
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
          {previewLine ? (
            <span
              key={summaryQueue.transitionSeq}
              className="zcode-reasoning-preview"
            >
              {previewLine}
            </span>
          ) : null}
          {durationText ? (
            <span className="zcode-reasoning-timer tabular-nums">
              {durationText}
            </span>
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

      <div
        className={`zcode-collapse-grid${panel.isOpen ? ' is-open' : ''}`}
        data-open={panel.isOpen ? 'true' : 'false'}
      >
        <div className="zcode-collapse-inner">
          {bodyPhase === 'mounted' && trimmed ? (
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
      </div>
    </div>
  );
}
