import { useCallback, useEffect, useMemo, useState } from 'react';
import type { ConversationSummary, ProviderId, ReasoningEffort, TokenUsage } from '../../api/types';
import {
  decodeModelKey, encodeModelKey, findSelectedModel, syncEffortWithModel,
} from '../../views/chat/modelCatalog';
import { useGatewayModels } from '../useGatewayModels';

export function useChatModels(
  conversation: ConversationSummary | null,
  lastUsage: TokenUsage | null,
) {
  const { models: gatewayModels, recentKeys: recentModelKeys, markRecentModel } = useGatewayModels();
  const [selectedProviderId, setSelectedProviderId] = useState<ProviderId>('');
  const [selectedModel, setSelectedModel] = useState<string>('');
  const [reasoningEffort, setReasoningEffort] = useState<ReasoningEffort>('medium');

  // Sync provider/model override defaults when switching conversation.
  useEffect(() => {
    setSelectedProviderId(conversation?.provider_id ?? '');
    setSelectedModel(conversation?.model_override ?? '');
  }, [conversation?.id, conversation?.provider_id, conversation?.model_override]);

  const currentModelSelectValue = encodeModelKey(selectedProviderId, selectedModel);
  const activeModelEntry = useMemo(
    () => findSelectedModel(gatewayModels, currentModelSelectValue),
    [gatewayModels, currentModelSelectValue],
  );
  const effortSync = useMemo(
    () => syncEffortWithModel(reasoningEffort, activeModelEntry),
    [reasoningEffort, activeModelEntry],
  );

  const handleModelSelectChange = useCallback(
    (raw: string) => {
      const decoded = decodeModelKey(raw);
      if (!decoded) {
        setSelectedProviderId('');
        setSelectedModel('');
        return;
      }
      setSelectedProviderId(decoded.providerId);
      setSelectedModel(decoded.modelId);
      markRecentModel(raw);
    },
    [markRecentModel],
  );

  const usedTokens = lastUsage
    ? (lastUsage.total_tokens ?? lastUsage.prompt_tokens + lastUsage.completion_tokens)
    : null;
  const contextWindow = lastUsage?.context_window ?? activeModelEntry?.context_window ?? null;

  return {
    gatewayModels, recentModelKeys,
    selectedProviderId, selectedModel, currentModelSelectValue, handleModelSelectChange,
    effortSync, setReasoningEffort, usedTokens, contextWindow,
  };
}
