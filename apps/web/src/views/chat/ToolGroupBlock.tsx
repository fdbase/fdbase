import { useMemo, useState, type ReactNode } from 'react';
import {
  AlertCircle,
  Check,
  ChevronDown,
  ChevronRight,
  Loader2,
  Search,
} from 'lucide-react';
import type { ToolTraceStep, ToolTraceStepStatus } from './ThinkingRow';
import { stripMarkdownPreview } from './approvalCopy';
import {
  formatReadGroupLabel,
  formatToolDuration,
  groupToolTraceSteps,
} from './toolGrouping';
import './zcode-chat.css';

export interface ToolGroupBlockProps {
  readonly steps: readonly ToolTraceStep[];
  readonly isStreaming?: boolean;
  readonly renderInlineApproval?: (step: ToolTraceStep, index: number) => ReactNode;
}

function formatPayloadPreview(value: unknown): string {
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function stepStatusLabel(status: ToolTraceStepStatus): string {
  switch (status) {
    case 'running':
      return '执行中…';
    case 'completed':
      return '已完成';
    case 'failed':
      return '执行失败';
    case 'pending_approval':
      return '等待审批';
  }
}

function ToolStatusGlyph({ status }: { readonly status: ToolTraceStepStatus }) {
  if (status === 'running') {
    return <Loader2 size={12} strokeWidth={2} className="thinking-row-spin" />;
  }
  if (status === 'pending_approval') {
    return <span className="thinking-row-amber-dot" />;
  }
  if (status === 'failed') {
    return <AlertCircle size={12} strokeWidth={2} />;
  }
  return <Check size={12} strokeWidth={2.2} />;
}

interface SingleToolRowProps {
  readonly step: ToolTraceStep;
  readonly nested?: boolean;
  readonly defaultExpanded?: boolean;
}

function SingleToolRow({
  step,
  nested = false,
  defaultExpanded = false,
}: SingleToolRowProps) {
  const [expanded, setExpanded] = useState(defaultExpanded);
  const hasArgs = step.arguments !== undefined;
  const hasOutput = step.output !== undefined;
  const expandable = hasArgs || hasOutput;
  const durationLabel = formatToolDuration(step.duration_ms);
  const isRunning = step.status === 'running';

  return (
    <div
      className={`zcode-tool-item is-${step.status}${nested ? ' is-nested' : ''}`}
    >
      <button
        type="button"
        className="zcode-tool-item-trigger tone-focus"
        disabled={!expandable}
        aria-expanded={expandable ? expanded : undefined}
        onClick={() => {
          if (expandable) setExpanded((prev) => !prev);
        }}
      >
        <span className="zcode-tool-status-icon" aria-hidden="true">
          <ToolStatusGlyph status={step.status} />
        </span>

        <span className="zcode-tool-name">{step.tool_name}</span>

        <span
          className={
            isRunning
              ? 'zcode-tool-summary zcode-shimmer-text'
              : 'zcode-tool-summary'
          }
        >
          {stripMarkdownPreview(step.summary) || stepStatusLabel(step.status)}
        </span>

        {durationLabel ? (
          <span className="zcode-tool-duration tabular-nums">
            {durationLabel}
          </span>
        ) : null}

        {expandable ? (
          <span className="thinking-row-chevron" aria-hidden="true">
            {expanded ? (
              <ChevronDown size={12} strokeWidth={1.75} />
            ) : (
              <ChevronRight size={12} strokeWidth={1.75} />
            )}
          </span>
        ) : null}
      </button>

      {expandable && expanded ? (
        <div className="zcode-tool-payloads">
          {hasArgs ? (
            <div>
              <div className="zcode-tool-payload-label">入参</div>
              <pre className="zcode-tool-payload-pre selectable">
                {formatPayloadPreview(step.arguments)}
              </pre>
            </div>
          ) : null}
          {hasOutput ? (
            <div>
              <div className="zcode-tool-payload-label">
                {step.status === 'failed' ? '错误详情' : '返回结果'}
              </div>
              <pre className="zcode-tool-payload-pre selectable">
                {formatPayloadPreview(step.output)}
              </pre>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

interface ReadSearchGroupRowProps {
  readonly steps: readonly ToolTraceStep[];
  readonly isRunning: boolean;
  readonly totalDurationMs: number | undefined;
}

function ReadSearchGroupRow({
  steps,
  isRunning,
  totalDurationMs,
}: ReadSearchGroupRowProps) {
  const [expanded, setExpanded] = useState(false);
  const label = formatReadGroupLabel(steps, isRunning);
  const durationLabel = !isRunning ? formatToolDuration(totalDurationMs) : '';

  return (
    <div className="zcode-tool-group">
      <button
        type="button"
        className="zcode-tool-group-trigger tone-focus"
        aria-expanded={expanded}
        onClick={() => setExpanded((prev) => !prev)}
      >
        <span className="zcode-tool-status-icon" aria-hidden="true">
          {isRunning ? (
            <Loader2 size={13} strokeWidth={2} className="thinking-row-spin" />
          ) : (
            <Search size={12} strokeWidth={2} />
          )}
        </span>

        <span
          className={
            isRunning
              ? 'zcode-tool-summary zcode-shimmer-text'
              : 'zcode-tool-summary'
          }
        >
          {label}
        </span>

        {durationLabel ? (
          <span className="zcode-tool-duration tabular-nums">
            {durationLabel}
          </span>
        ) : null}

        <span className="thinking-row-chevron" aria-hidden="true">
          {expanded ? (
            <ChevronDown size={13} strokeWidth={1.75} />
          ) : (
            <ChevronRight size={13} strokeWidth={1.75} />
          )}
        </span>
      </button>

      {expanded ? (
        <div className="zcode-tool-group-body">
          {steps.map((step, idx) => (
            <SingleToolRow
              key={step.id ?? `${step.tool_name}-${idx}`}
              step={step}
              nested
            />
          ))}
        </div>
      ) : null}
    </div>
  );
}

/**
 * ZCode-style tool execution stack:
 * - Merges consecutive read/search tool calls into collapsible summary groups.
 * - Keeps write, approval, and failed tool calls prominent and inspectable.
 */
export function ToolGroupBlock({
  steps,
  isStreaming = false,
  renderInlineApproval,
}: ToolGroupBlockProps) {
  const entries = useMemo(() => groupToolTraceSteps(steps), [steps]);

  if (entries.length === 0) {
    return null;
  }

  return (
    <div className="zcode-tool-stack" data-streaming={isStreaming ? 'true' : undefined}>
      {entries.map((entry, idx) => {
        if (entry.kind === 'read_group') {
          return (
            <ReadSearchGroupRow
              key={entry.id}
              steps={entry.steps}
              isRunning={entry.isRunning}
              totalDurationMs={entry.totalDurationMs}
            />
          );
        }
        const approvalNode = renderInlineApproval
          ? renderInlineApproval(entry.step, idx)
          : null;
        return (
          <div key={entry.id} className="zcode-tool-stack">
            <SingleToolRow
              step={entry.step}
              defaultExpanded={entry.step.status === 'failed'}
            />
            {approvalNode}
          </div>
        );
      })}
    </div>
  );
}
