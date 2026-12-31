import type { ReactNode } from 'react';
import { ToolGroupBlock } from './ToolGroupBlock';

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
  steps: readonly ToolTraceStep[];
  isStreaming?: boolean;
  renderInlineApproval?: (step: ToolTraceStep, index: number) => ReactNode;
}

export function ThinkingRow({
  steps,
  isStreaming = false,
  renderInlineApproval,
}: ThinkingRowProps) {
  return (
    <ToolGroupBlock
      steps={steps}
      isStreaming={isStreaming}
      renderInlineApproval={renderInlineApproval}
    />
  );
}
