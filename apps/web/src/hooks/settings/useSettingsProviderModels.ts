import { useCallback, useState, type Dispatch, type SetStateAction } from 'react';
import { humanizeApiError } from '../../api/client';
import {
  fetchProviderModels,
  testProvider,
  updateProvider,
} from '../../api/endpoints';
import type {
  ModelRoleAssignments,
  ModelRoleTarget,
  ModelRoleValue,
  ProviderSummary,
  ProviderTestResponse,
} from '../../api/types';
import type {
  FetchedModelsState,
  ModelRoleFormState,
  ProviderEditorState,
  ProvidersAsyncPhase,
  SettingsFeedback,
} from './types';

export const EMPTY_PROVIDER_EDITOR: ProviderEditorState = {
  mode: 'closed',
  editingProvider: null,
  name: '',
  kind: 'openai_compatible',
  baseUrl: '',
  defaultModel: '',
  modelsText: '',
  apiKey: '',
  isDefault: false,
  enabled: true,
};

export const EMPTY_MODEL_ROLES: ModelRoleFormState = {
  default: '',
  title: '',
  compact: '',
  subagent: '',
};

export function encodeRoleSelection(
  target: ModelRoleValue | undefined,
  providers: readonly ProviderSummary[],
): string {
  if (!target) return '';
  if (typeof target === 'string') {
    const trimmed = target.trim();
    if (!trimmed) return '';
    if (trimmed.includes('::')) return trimmed;
    const matched = providers.find(
      (p) => p.default_model === trimmed || p.models.includes(trimmed),
    );
    return matched ? `${matched.id}::${trimmed}` : trimmed;
  }
  const model = target.model?.trim() ?? '';
  const providerId = target.provider_id?.trim() ?? '';
  if (providerId && model) {
    return `${providerId}::${model}`;
  }
  if (model) {
    const matched = providers.find(
      (p) => p.default_model === model || p.models.includes(model),
    );
    return matched ? `${matched.id}::${model}` : model;
  }
  return '';
}

export function decodeRoleSelection(raw: string): ModelRoleTarget | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const sep = trimmed.indexOf('::');
  if (sep > 0 && sep < trimmed.length - 2) {
    return {
      provider_id: trimmed.slice(0, sep),
      model: trimmed.slice(sep + 2),
    };
  }
  return { model: trimmed };
}

export function extractRoleFormState(
  roles: ModelRoleAssignments | null | undefined,
  providers: readonly ProviderSummary[],
): ModelRoleFormState {
  if (!roles) return EMPTY_MODEL_ROLES;
  return {
    default: encodeRoleSelection(roles.default, providers),
    title: encodeRoleSelection(roles.title, providers),
    compact: encodeRoleSelection(roles.compact, providers),
    subagent: encodeRoleSelection(roles.subagent, providers),
  };
}

export interface UseSettingsProviderModelsParams {
  setProviders: Dispatch<SetStateAction<ProviderSummary[]>>;
  setPhase: Dispatch<SetStateAction<ProvidersAsyncPhase>>;
  setFeedback: Dispatch<SetStateAction<SettingsFeedback>>;
}

export function useSettingsProviderModels({
  setProviders,
  setPhase,
  setFeedback,
}: UseSettingsProviderModelsParams) {
  const [testResults, setTestResults] = useState<
    Record<string, ProviderTestResponse>
  >({});
  const [fetchedModelsMap, setFetchedModelsMap] = useState<
    Record<string, FetchedModelsState>
  >({});

  const handleTestProvider = useCallback(
    async (provider: ProviderSummary) => {
      setPhase({ status: 'testing', providerId: provider.id });
      setFeedback((prev) => (prev.kind === 'error' ? { kind: 'none' } : prev));
      try {
        const res = await testProvider(provider.id);
        setTestResults((prev) => ({ ...prev, [provider.id]: res }));
      } catch (err) {
        setTestResults((prev) => ({
          ...prev,
          [provider.id]: {
            ok: false,
            latency_ms: 0,
            message: humanizeApiError(err),
          },
        }));
      } finally {
        setPhase({ status: 'idle' });
      }
    },
    [setFeedback, setPhase],
  );

  const handleFetchProviderModels = useCallback(
    async (provider: ProviderSummary) => {
      setPhase({ status: 'fetching_models', providerId: provider.id });
      setFeedback({ kind: 'none' });
      try {
        const res = await fetchProviderModels(provider.id);
        if (!res.ok) {
          const codePrefix = res.error_code ? `[${res.error_code}] ` : '';
          setFeedback({
            kind: 'error',
            message: `${codePrefix}${res.message ?? `从「${provider.name}」拉取模型列表失败。`}`,
          });
          return;
        }
        const existingSet = new Set(provider.models);
        const matched = res.models.filter((m) => existingSet.has(m));
        const initialSelected =
          matched.length > 0
            ? matched
            : res.models.includes(provider.default_model)
              ? [provider.default_model]
              : res.models.slice(0, 6);
        setFetchedModelsMap((prev) => ({
          ...prev,
          [provider.id]: {
            models: res.models,
            selected: initialSelected,
            resolvedUrl: res.resolved_url ?? null,
            latencyMs: res.latency_ms ?? null,
          },
        }));
        setFeedback({
          kind: 'notice',
          message:
            res.models.length > 0
              ? `已从「${provider.name}」拉取 ${res.models.length} 个可用模型。`
              : `已连通「${provider.name}」，但上游未返回可用模型列表。`,
        });
      } catch (err) {
        setFeedback({ kind: 'error', message: humanizeApiError(err) });
      } finally {
        setPhase({ status: 'idle' });
      }
    },
    [setFeedback, setPhase],
  );

  const toggleFetchedModelSelection = useCallback(
    (providerId: string, modelId: string) => {
      setFetchedModelsMap((prev) => {
        const entry = prev[providerId];
        if (!entry) return prev;
        const exists = entry.selected.includes(modelId);
        const nextSelected = exists
          ? entry.selected.filter((item) => item !== modelId)
          : [...entry.selected, modelId];
        return {
          ...prev,
          [providerId]: { ...entry, selected: nextSelected },
        };
      });
    },
    [],
  );

  const dismissFetchedModels = useCallback((providerId: string) => {
    setFetchedModelsMap((prev) => {
      const next = { ...prev };
      delete next[providerId];
      return next;
    });
  }, []);

  const handleApplyFetchedModels = useCallback(
    async (provider: ProviderSummary) => {
      const entry = fetchedModelsMap[provider.id];
      if (!entry || entry.selected.length === 0) return;

      const nextDefault = entry.selected.includes(provider.default_model)
        ? provider.default_model
        : entry.selected[0];

      setPhase({ status: 'saving' });
      setFeedback({ kind: 'none' });
      try {
        const updated = await updateProvider(provider.id, {
          models: entry.selected,
          default_model: nextDefault,
        });
        setProviders((prev) =>
          prev.map((item) => (item.id === updated.id ? updated : item)),
        );
        dismissFetchedModels(provider.id);
        setFeedback({
          kind: 'notice',
          message: `已将 ${entry.selected.length} 个模型应用至「${provider.name}」。`,
        });
      } catch (err) {
        setFeedback({ kind: 'error', message: humanizeApiError(err) });
      } finally {
        setPhase({ status: 'idle' });
      }
    },
    [dismissFetchedModels, fetchedModelsMap, setFeedback, setPhase, setProviders],
  );

  return {
    testResults,
    fetchedModelsMap,
    handleTestProvider,
    handleFetchProviderModels,
    toggleFetchedModelSelection,
    dismissFetchedModels,
    handleApplyFetchedModels,
  };
}
