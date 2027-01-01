import { useCallback, useEffect, useState } from 'react';
import { switchConversationExecutor } from '../../api/agentHub';
import { humanizeApiError } from '../../api/client';
import type { ConversationSummary, ReasoningEffort } from '../../api/types';
import type { ExecutorSwitchPayload } from './ComposerExecutorChip';
import type { ComposerPermissionMode } from './zcodeComposerHelpers';

export interface UseExecutorHotSwitchOptions {
  readonly conversation: ConversationSummary | null;
  readonly onModelSelectChange: (key: string) => void;
  readonly onSelectEngine: (engine: string) => void;
  readonly onSelectCwd: (path: string) => void;
  readonly onReasoningEffortChange: (effort: ReasoningEffort) => void;
  readonly onPermissionModeChange: (mode: ComposerPermissionMode) => void;
}

export function useExecutorHotSwitch({
  conversation,
  onModelSelectChange,
  onSelectEngine,
  onSelectCwd,
  onReasoningEffortChange,
  onPermissionModeChange,
}: UseExecutorHotSwitchOptions) {
  const [switching, setSwitching] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    setNotice(null);
  }, [conversation?.id]);

  const handleSwitchExecutor = useCallback(
    async (payload: ExecutorSwitchPayload) => {
      if (payload.kind === 'local') {
        onSelectEngine(payload.engine);
        if (payload.projectRoot) onSelectCwd(payload.projectRoot);
      } else {
        onSelectEngine('builtin');
        if (payload.modelKey) onModelSelectChange(payload.modelKey);
      }
      if (payload.reasoningEffort) {
        onReasoningEffortChange(payload.reasoningEffort);
      }
      if (payload.approvalMode) {
        onPermissionModeChange(payload.approvalMode);
      }
      if (!conversation) return;

      setSwitching(true);
      try {
        const res = await switchConversationExecutor(
          conversation.space_id,
          conversation.id,
          {
            engine: payload.engine,
            provider_id: payload.providerId ?? undefined,
            model: payload.model ?? undefined,
            compute_node_id: payload.computeNodeId ?? undefined,
            project_root: payload.projectRoot ?? undefined,
            reasoning_effort: payload.reasoningEffort,
            approval_mode:
              payload.approvalMode === 'guarded'
                ? 'ask'
                : payload.approvalMode,
          },
        );
        const targetLabel =
          payload.kind === 'local'
            ? `本机 ${payload.engine}`
            : payload.model || '云端模型';
        if (res.handoff_recap?.summary_markdown) {
          setNotice(`已热切换执行器至 ${targetLabel}，并注入前情交接摘要`);
        } else if (!payload.reasoningEffort && !payload.approvalMode) {
          setNotice(`已切换执行器至 ${targetLabel}`);
        }
      } catch (err) {
        setNotice(`执行器切换未同步服务端：${humanizeApiError(err)}`);
      } finally {
        setSwitching(false);
      }
    },
    [
      conversation,
      onModelSelectChange,
      onPermissionModeChange,
      onReasoningEffortChange,
      onSelectCwd,
      onSelectEngine,
    ],
  );

  return {
    switchingExecutor: switching,
    executorNotice: notice,
    clearExecutorNotice: useCallback(() => setNotice(null), []),
    handleSwitchExecutor,
  };
}
