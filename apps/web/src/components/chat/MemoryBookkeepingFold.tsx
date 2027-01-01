import { useState } from 'react';
import { ChevronDown, ChevronRight, Database } from 'lucide-react';
import './memory-inline.css';

export interface MemoryBookkeepingStep {
  id: string;
  tool_name: string;
  summary: string;
  status: 'running' | 'completed' | 'failed';
  timestamp?: string;
}

export interface MemoryBookkeepingFoldProps {
  steps: MemoryBookkeepingStep[];
  defaultExpanded?: boolean;
  className?: string;
}

const BOOKKEEPING_TOOL_RE =
  /^(?:memory_(?:bookkeeping|touch|access_log|warm_patch|prune|dream_sync|stats|mark_stale)|bookkeeping(?:[._-].*)?)$/i;

/**
 * Classifies whether a tool invocation is a silent background memory bookkeeping call
 * that should be folded out of the main reading stream by default.
 */
export function isBookkeepingMemoryTool(toolName: string): boolean {
  return BOOKKEEPING_TOOL_RE.test(toolName.trim());
}

const STATUS_LABELS: Record<MemoryBookkeepingStep['status'], string> = {
  running: '进行中',
  completed: '已完成',
  failed: '失败',
};

export function MemoryBookkeepingFold({
  steps,
  defaultExpanded = false,
  className,
}: MemoryBookkeepingFoldProps) {
  const [expanded, setExpanded] = useState<boolean>(defaultExpanded);

  if (steps.length === 0) {
    return null;
  }

  const runningCount = steps.filter((s) => s.status === 'running').length;
  const failedCount = steps.filter((s) => s.status === 'failed').length;

  const headline =
    runningCount > 0
      ? `后台记忆维护中（${runningCount}/${steps.length}）`
      : failedCount > 0
        ? `已静默执行 ${steps.length} 项记忆维护（${failedCount} 项异常）`
        : `已静默记录 ${steps.length} 项记忆维护`;

  const rootClass = className
    ? `mem-bookkeeping-fold ${className}`
    : 'mem-bookkeeping-fold';

  return (
    <div className={rootClass} data-testid="memory-bookkeeping-fold">
      <button
        type="button"
        className="mem-bookkeeping-trigger tone-focus"
        aria-expanded={expanded}
        onClick={() => setExpanded((prev) => !prev)}
      >
        <Database size={11} strokeWidth={1.75} aria-hidden="true" />
        <span className="tabular-nums">{headline}</span>
        {expanded ? (
          <ChevronDown size={11} strokeWidth={1.8} aria-hidden="true" />
        ) : (
          <ChevronRight size={11} strokeWidth={1.8} aria-hidden="true" />
        )}
      </button>

      {expanded ? (
        <ul
          className="mem-bookkeeping-list"
          aria-label="后台记忆记账操作明细"
          data-testid="memory-bookkeeping-list"
        >
          {steps.map((step) => (
            <li key={step.id} className="mem-bookkeeping-item">
              <div className="mem-bookkeeping-item-left">
                <span className="mem-bookkeeping-tool">{step.tool_name}</span>
                <span className="mem-bookkeeping-summary">{step.summary}</span>
              </div>
              <span
                className={`mem-bookkeeping-status${step.status === 'failed' ? ' is-failed' : ''}`}
              >
                {STATUS_LABELS[step.status]}
              </span>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
