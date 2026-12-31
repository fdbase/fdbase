import { useState } from 'react';
import {
  AlertCircle,
  Check,
  ChevronDown,
  ChevronRight,
  Loader2,
} from 'lucide-react';

export type ToolTraceStepStatus =
  | 'running'
  | 'completed'
  | 'failed'
  | 'pending_approval';

export interface ToolTraceStep {
  id?: string;
  tool_name: string;
  status: ToolTraceStepStatus;
  arguments?: unknown;
  summary?: string;
  duration_ms?: number;
  output?: unknown;
  approval_id?: string;
}

export interface ThinkingRowProps {
  steps: ToolTraceStep[];
  isStreaming?: boolean;
}

function formatDurationMs(durationMs: number): string {
  const rounded = Math.max(0, Math.round(durationMs));
  if (rounded < 1000) {
    return `${rounded}ms`;
  }
  return `${(rounded / 1000).toFixed(1)}s`;
}

function formatJsonPreview(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function stepStatusLabel(status: ToolTraceStepStatus): string {
  switch (status) {
    case 'running':
      return '执行中';
    case 'completed':
      return '已完成';
    case 'failed':
      return '失败';
    case 'pending_approval':
      return '待审批';
  }
}

export function ThinkingRow({ steps, isStreaming = false }: ThinkingRowProps) {
  const [expanded, setExpanded] = useState(false);

  if (steps.length === 0) {
    return null;
  }

  let runningStep: ToolTraceStep | undefined;
  let pendingStep: ToolTraceStep | undefined;
  let failedCount = 0;
  let totalDurationMs = 0;
  let hasDuration = false;

  for (const step of steps) {
    if (step.status === 'running') {
      runningStep = step;
    } else if (step.status === 'pending_approval') {
      pendingStep = step;
    } else if (step.status === 'failed') {
      failedCount += 1;
    }
    if (typeof step.duration_ms === 'number' && Number.isFinite(step.duration_ms)) {
      totalDurationMs += step.duration_ms;
      hasDuration = true;
    }
  }

  const isRunning = Boolean(runningStep);
  const isPendingApproval = !isRunning && Boolean(pendingStep);
  const hasFailures = !isRunning && !isPendingApproval && failedCount > 0;

  const toneClass = isRunning
    ? 'is-running'
    : isPendingApproval
      ? 'is-pending'
      : hasFailures
        ? 'is-failed'
        : 'is-completed';

  return (
    <div className={`thinking-row ${toneClass}`}>
      <button
        type="button"
        className="thinking-row-trigger"
        aria-expanded={expanded}
        onClick={() => setExpanded((prev) => !prev)}
      >
        <span className="thinking-row-status" aria-hidden="true">
          {isRunning || (isStreaming && isRunning) ? (
            <Loader2 size={13} strokeWidth={2} className="thinking-row-spin" />
          ) : isPendingApproval ? (
            <span className="thinking-row-amber-dot" />
          ) : hasFailures ? (
            <AlertCircle size={13} strokeWidth={2} />
          ) : (
            <Check size={13} strokeWidth={2.2} />
          )}
        </span>

        <span className="thinking-row-label">
          {runningStep ? (
            <>
              <span>正在调用</span>
              <code className="thinking-row-tool-code">{runningStep.tool_name}</code>
              <span>…</span>
            </>
          ) : pendingStep ? (
            <>
              <span>等待审批</span>
              <code className="thinking-row-tool-code">{pendingStep.tool_name}</code>
            </>
          ) : (
            <span>
              已完成 {steps.length} 项工具调用
              {failedCount > 0 ? `（${failedCount} 项失败）` : ''}
            </span>
          )}
        </span>

        {!isRunning && hasDuration ? (
          <span className="thinking-row-duration tabular-nums">
            · {formatDurationMs(totalDurationMs)}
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
        <div className="thinking-row-details">
          {steps.map((step, index) => {
            const key = step.id ?? `${step.tool_name}-${index}`;
            const hasArgs = step.arguments !== undefined;
            const hasOutput = step.output !== undefined;

            return (
              <div key={key} className={`thinking-step is-${step.status}`}>
                <div className="thinking-step-head">
                  <span className="thinking-step-icon" aria-hidden="true">
                    {step.status === 'running' ? (
                      <Loader2
                        size={12}
                        strokeWidth={2}
                        className="thinking-row-spin"
                      />
                    ) : step.status === 'pending_approval' ? (
                      <span className="thinking-row-amber-dot" />
                    ) : step.status === 'failed' ? (
                      <AlertCircle size={12} strokeWidth={2} />
                    ) : (
                      <Check size={12} strokeWidth={2.2} />
                    )}
                  </span>
                  <span className="thinking-step-name">{step.tool_name}</span>
                  <span className="thinking-step-summary">
                    {step.summary || stepStatusLabel(step.status)}
                  </span>
                  {typeof step.duration_ms === 'number' &&
                  Number.isFinite(step.duration_ms) ? (
                    <span className="thinking-step-duration tabular-nums">
                      {formatDurationMs(step.duration_ms)}
                    </span>
                  ) : null}
                </div>

                {hasArgs || hasOutput ? (
                  <div className="thinking-step-payloads">
                    {hasArgs ? (
                      <div className="thinking-step-block">
                        <div className="thinking-step-block-label">入参摘要</div>
                        <pre className="thinking-step-json">
                          {formatJsonPreview(step.arguments)}
                        </pre>
                      </div>
                    ) : null}
                    {hasOutput ? (
                      <div className="thinking-step-block">
                        <div className="thinking-step-block-label">返回摘要</div>
                        <pre className="thinking-step-json">
                          {formatJsonPreview(step.output)}
                        </pre>
                      </div>
                    ) : null}
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}
