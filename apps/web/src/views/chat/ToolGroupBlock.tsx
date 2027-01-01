import { useMemo, useState, type ReactNode } from 'react';
import {
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Loader2,
  Search,
} from 'lucide-react';
import { ReasoningBlock } from './ReasoningBlock';
import type { ToolTraceStep } from './ThinkingRow';
import { ToolStepRenderer } from './ToolStepRenderers';
import {
  computeTurnWorkDurationMs,
  formatReadGroupLabel,
  formatToolDuration,
  formatTurnWorkedLabel,
  getToolExpandState,
  groupToolTraceSteps,
  setToolExpandState,
  shouldWrapTurnProcessRollup,
  syncToolExpandConversation,
} from './toolGrouping';
import './zcode-chat.css';

export interface ToolGroupBlockProps {
  readonly steps: readonly ToolTraceStep[];
  readonly isStreaming?: boolean;
  readonly conversationId?: string;
  readonly scopeKey?: string;
  readonly onInspectFile?: (path: string) => void;
  readonly onPreviewDiff?: (payload: {
    path: string;
    diff: string;
    language?: string;
  }) => void;
  readonly renderInlineApproval?: (step: ToolTraceStep, index: number) => ReactNode;
}

interface ReadSearchGroupRowProps {
  readonly steps: readonly ToolTraceStep[];
  readonly expandKey: string;
  readonly isRunning: boolean;
  readonly totalDurationMs: number | undefined;
  readonly onInspectFile?: (path: string) => void;
  readonly onPreviewDiff?: (payload: { path: string; diff: string; language?: string }) => void;
}

function ReadSearchGroupRow({
  steps,
  expandKey,
  isRunning,
  totalDurationMs,
  onInspectFile,
  onPreviewDiff,
}: ReadSearchGroupRowProps) {
  const [expanded, setExpanded] = useState<boolean>(
    () => getToolExpandState(expandKey) ?? false,
  );
  const label = formatReadGroupLabel(steps, isRunning);
  const durationLabel = !isRunning ? formatToolDuration(totalDurationMs) : '';

  const handleToggle = () => {
    setExpanded((prev) => {
      const next = !prev;
      setToolExpandState(expandKey, next);
      return next;
    });
  };

  return (
    <div className="zcode-tool-group">
      <button
        type="button"
        className="zcode-tool-group-trigger tone-focus"
        aria-expanded={expanded}
        onClick={handleToggle}
      >
        <span className="zcode-tool-status-icon" aria-hidden="true">
          {isRunning ? (
            <Loader2 size={13} strokeWidth={2} className="thinking-row-spin" />
          ) : (
            <Search size={12} strokeWidth={2} />
          )}
        </span>

        <span className={isRunning ? 'zcode-tool-summary zcode-shimmer-text' : 'zcode-tool-summary'}>
          {label}
        </span>

        {durationLabel ? (
          <span className="zcode-tool-duration tabular-nums">{durationLabel}</span>
        ) : null}

        <span className="thinking-row-chevron" aria-hidden="true">
          {expanded ? <ChevronDown size={13} strokeWidth={1.75} /> : <ChevronRight size={13} strokeWidth={1.75} />}
        </span>
      </button>

      {expanded ? (
        <div className="zcode-tool-group-body">
          {steps.map((step, idx) => {
            const itemKey = step.id ?? `${expandKey}-step-${idx}`;
            return (
              <ToolStepRenderer
                key={itemKey}
                step={step}
                expandKey={itemKey}
                nested
                onInspectFile={onInspectFile}
                onPreviewDiff={onPreviewDiff}
              />
            );
          })}
        </div>
      ) : null}
    </div>
  );
}

/**
 * ZCode-style tool execution stack:
 * - Merges consecutive read/search tool calls into collapsible summary groups.
 * - Renders each step with its specialized 6-category renderer (Read, Edit,
 *   Search, Execute, MCP, Subagent) and bounded per-conversation LRU state.
 */
export function ToolGroupBlock({
  steps,
  isStreaming = false,
  conversationId,
  scopeKey = 'tools',
  onInspectFile,
  onPreviewDiff,
  renderInlineApproval,
}: ToolGroupBlockProps) {
  if (conversationId !== undefined) {
    syncToolExpandConversation(conversationId);
  }

  const entries = useMemo(() => groupToolTraceSteps(steps), [steps]);
  if (entries.length === 0) return null;

  return (
    <div className="zcode-tool-stack" data-streaming={isStreaming ? 'true' : undefined}>
      {entries.map((entry, idx) => {
        const entryKey = `${scopeKey}:${entry.id}`;
        if (entry.kind === 'read_group') {
          return (
            <ReadSearchGroupRow
              key={entryKey}
              expandKey={entryKey}
              steps={entry.steps}
              isRunning={entry.isRunning}
              totalDurationMs={entry.totalDurationMs}
              onInspectFile={onInspectFile}
              onPreviewDiff={onPreviewDiff}
            />
          );
        }
        const approvalNode = renderInlineApproval ? renderInlineApproval(entry.step, idx) : null;
        return (
          <div key={entryKey} className="zcode-tool-stack">
            <ToolStepRenderer
              step={entry.step}
              expandKey={entryKey}
              defaultExpanded={entry.step.status === 'failed'}
              onInspectFile={onInspectFile}
              onPreviewDiff={onPreviewDiff}
            />
            {approvalNode}
          </div>
        );
      })}
    </div>
  );
}

export interface TurnProcessRollupProps {
  readonly turnKey: string;
  readonly conversationId?: string;
  readonly totalDurationMs?: number;
  readonly hasReasoning: boolean;
  readonly toolCount: number;
  readonly hasFailedStep?: boolean;
  readonly children: ReactNode;
}

export function TurnProcessRollup({
  turnKey,
  conversationId,
  totalDurationMs,
  hasReasoning,
  toolCount,
  hasFailedStep = false,
  children,
}: TurnProcessRollupProps) {
  if (conversationId !== undefined) {
    syncToolExpandConversation(conversationId);
  }

  const expandKey = `turn:${turnKey}`;
  const [expanded, setExpanded] = useState<boolean>(
    () => getToolExpandState(expandKey) ?? hasFailedStep,
  );

  const workedLabel = formatTurnWorkedLabel(totalDurationMs);
  const metaParts: string[] = [];
  if (hasReasoning) metaParts.push('含思考');
  if (toolCount > 0) metaParts.push(`${toolCount} 次工具调用`);
  const metaSummary = metaParts.join(' · ');

  const handleToggle = () => {
    setExpanded((prev) => {
      const next = !prev;
      setToolExpandState(expandKey, next);
      return next;
    });
  };

  return (
    <div
      className={`zcode-turn-rollup${expanded ? ' is-open' : ''}${hasFailedStep ? ' has-failed' : ''}`}
      data-turn-rollup="true"
    >
      <button
        type="button"
        className="zcode-turn-rollup-trigger tone-focus"
        aria-expanded={expanded}
        onClick={handleToggle}
      >
        <span className="zcode-turn-rollup-icon" aria-hidden="true">
          <CheckCircle2 size={13} strokeWidth={1.9} />
        </span>
        <span className="zcode-turn-rollup-title tabular-nums">{workedLabel}</span>
        {metaSummary ? <span className="zcode-turn-rollup-meta">{metaSummary}</span> : null}
        <span className="zcode-reasoning-chevron" aria-hidden="true">
          {expanded ? <ChevronDown size={13} strokeWidth={1.75} /> : <ChevronRight size={13} strokeWidth={1.75} />}
        </span>
      </button>

      <div className={`zcode-collapse-grid${expanded ? ' is-open' : ''}`} data-open={expanded ? 'true' : 'false'}>
        <div className="zcode-collapse-inner">
          {expanded ? <div className="zcode-turn-rollup-body">{children}</div> : null}
        </div>
      </div>
    </div>
  );
}

export interface TurnProcessSectionProps {
  readonly turnKey: string;
  readonly conversationId?: string;
  readonly isStreaming: boolean;
  readonly thinkingContent: string;
  readonly thinkingIsStreaming: boolean;
  readonly thinkingElapsedMs?: number;
  readonly steps: readonly ToolTraceStep[];
  readonly onInspectFile?: (path: string) => void;
  readonly onPreviewDiff?: (payload: { path: string; diff: string; language?: string }) => void;
}

/**
 * Renders live reasoning + tool steps inline while a turn is active, and wraps
 * them inside the outer completed-turn 「已工作 Ns」 rollup once finished.
 */
export function TurnProcessSection({
  turnKey,
  conversationId,
  isStreaming,
  thinkingContent,
  thinkingIsStreaming,
  thinkingElapsedMs,
  steps,
  onInspectFile,
  onPreviewDiff,
}: TurnProcessSectionProps) {
  const hasReasoning = Boolean(thinkingContent || thinkingIsStreaming);
  if (!hasReasoning && steps.length === 0) return null;

  const turnStreaming = isStreaming || thinkingIsStreaming;
  const shouldWrap = shouldWrapTurnProcessRollup({
    isStreaming: turnStreaming,
    hasReasoning,
    steps,
  });

  const inner = (
    <>
      {hasReasoning ? (
        <ReasoningBlock
          content={thinkingContent}
          isStreaming={thinkingIsStreaming}
          elapsedMs={thinkingElapsedMs}
        />
      ) : null}
      {steps.length > 0 ? (
        <ToolGroupBlock
          steps={steps}
          isStreaming={isStreaming}
          conversationId={conversationId}
          scopeKey={turnKey}
          onInspectFile={onInspectFile}
          onPreviewDiff={onPreviewDiff}
        />
      ) : null}
    </>
  );

  if (!shouldWrap) return inner;

  return (
    <TurnProcessRollup
      turnKey={turnKey}
      conversationId={conversationId}
      totalDurationMs={computeTurnWorkDurationMs(thinkingElapsedMs, steps)}
      hasReasoning={hasReasoning}
      toolCount={steps.length}
      hasFailedStep={steps.some((s) => s.status === 'failed')}
    >
      {inner}
    </TurnProcessRollup>
  );
}
