/* ==========================================================================
   ZCode-Style Model Catalog, Capability Inference, Thought Level Sync & Context
   Pure TypeScript — shared by ChatCanvas and BotsMatrixView.
   ========================================================================== */

import type {
  GatewayModelCapabilities,
  GatewayModelEntry,
  ProviderSummary,
  ReasoningEffort,
} from '../../api/types';

export const AUTO_MODEL_KEY = '';
export const RECENT_MODELS_STORAGE_KEY = 'fdbase_recent_models_v1';
const MAX_RECENT_MODELS = 4;

export const EFFORT_LABELS: Readonly<Record<string, string>> = {
  off: '关闭',
  low: '低',
  medium: '中',
  high: '高',
  auto: '自动',
};

export interface ModelProviderGroup {
  readonly providerId: string;
  readonly providerName: string;
  readonly providerKind: string;
  readonly models: readonly GatewayModelEntry[];
}

export interface EffortSyncResult {
  readonly supportedLevels: readonly ReasoningEffort[];
  readonly effectiveEffort: ReasoningEffort;
  readonly visible: boolean;
}

export interface StorageLike {
  getItem: (key: string) => string | null;
  setItem: (key: string, value: string) => void;
}

export function encodeModelKey(providerId: string, modelId: string): string {
  if (!providerId || !modelId) return AUTO_MODEL_KEY;
  return `${providerId}::${modelId}`;
}

export function decodeModelKey(
  key: string,
): { readonly providerId: string; readonly modelId: string } | null {
  if (!key) return null;
  const sep = key.indexOf('::');
  if (sep <= 0 || sep >= key.length - 2) return null;
  return {
    providerId: key.slice(0, sep),
    modelId: key.slice(sep + 2),
  };
}

export function inferModelMetadata(
  modelId: string,
  providerKind: string,
): {
  readonly capabilities: GatewayModelCapabilities;
  readonly contextWindow: number;
  readonly supportedEffortLevels: string[];
  readonly defaultEffort: string | null;
} {
  const lower = modelId.toLowerCase();
  const kind = providerKind.toLowerCase();

  const isClaude4Or37 =
    lower.includes('claude-3-7') ||
    lower.includes('claude-3.7') ||
    lower.includes('claude-sonnet-4') ||
    lower.includes('claude-opus-4') ||
    lower.includes('claude-haiku-4') ||
    lower.includes('claude-4');
  const isOpenAiReasoning =
    /(?:^|[/-])(o1|o3|o4|gpt-5)/.test(lower);
  const isDeepSeekReasoner =
    lower.includes('deepseek-reasoner') ||
    lower.includes('deepseek-r1') ||
    lower.includes('r1');
  const isGeminiThinking =
    lower.includes('gemini-2.5') ||
    lower.includes('gemini-3') ||
    lower.includes('thinking');
  const isGlmThinking =
    lower.includes('glm-4.5') ||
    lower.includes('glm-4.6') ||
    lower.includes('glm-4.7') ||
    lower.includes('glm-z1') ||
    lower.includes('glm-5');
  const isQwenThinking =
    lower.includes('qwq') ||
    lower.includes('qwen3') ||
    lower.includes('qwen-3');

  const thinking =
    isClaude4Or37 ||
    isOpenAiReasoning ||
    isDeepSeekReasoner ||
    isGeminiThinking ||
    isGlmThinking ||
    isQwenThinking;

  const vision =
    lower.includes('claude') ||
    lower.includes('gpt-4o') ||
    lower.includes('gpt-4.1') ||
    lower.includes('gpt-5') ||
    lower.includes('gemini') ||
    lower.includes('glm-4v') ||
    lower.includes('glm-4.5v') ||
    lower.includes('vl') ||
    lower.includes('vision');

  const toolUse = !lower.includes('embed') && !lower.includes('whisper');

  let contextWindow = 128000;
  if (lower.includes('gemini-2.5') || lower.includes('gemini-3') || lower.includes('gemini-1.5')) {
    contextWindow = 1000000;
  } else if (lower.includes('claude')) {
    contextWindow = 200000;
  } else if (lower.includes('gpt-5') || lower.includes('gpt-4.1')) {
    contextWindow = 200000;
  } else if (lower.includes('deepseek')) {
    contextWindow = 128000;
  } else if (kind === 'ollama') {
    contextWindow = 32768;
  }

  return {
    capabilities: { thinking, vision, tool_use: toolUse },
    contextWindow,
    supportedEffortLevels: thinking ? ['off', 'low', 'medium', 'high'] : [],
    defaultEffort: thinking ? 'medium' : null,
  };
}

/**
 * Fallback adapter when GET /api/v1/gateway/models is unavailable (e.g. 404).
 */
export function providersToGatewayModels(
  providers: readonly ProviderSummary[],
): GatewayModelEntry[] {
  const result: GatewayModelEntry[] = [];
  for (const provider of providers) {
    if (!provider.enabled) continue;
    const rawModels =
      provider.models.length > 0 ? provider.models : [provider.default_model];
    const unique = Array.from(new Set(rawModels.filter(Boolean)));
    for (const modelId of unique) {
      const meta = inferModelMetadata(modelId, provider.kind);
      result.push({
        id: modelId,
        display_name: modelId,
        provider_id: provider.id,
        provider_name: provider.name,
        provider_kind: provider.kind,
        capabilities: meta.capabilities,
        context_window: meta.contextWindow,
        supported_effort_levels: meta.supportedEffortLevels,
        default_effort: meta.defaultEffort,
        is_default: Boolean(provider.is_default && modelId === provider.default_model),
      });
    }
  }
  return result;
}

export function findSelectedModel(
  models: readonly GatewayModelEntry[],
  selectedKey: string,
): GatewayModelEntry | null {
  if (!selectedKey) {
    return models.find((m) => m.is_default) ?? models[0] ?? null;
  }
  const decoded = decodeModelKey(selectedKey);
  if (!decoded) {
    return models.find((m) => m.id === selectedKey) ?? null;
  }
  return (
    models.find(
      (m) => m.provider_id === decoded.providerId && m.id === decoded.modelId,
    ) ?? null
  );
}

export function groupModelsByProvider(
  models: readonly GatewayModelEntry[],
  searchQuery: string,
): readonly ModelProviderGroup[] {
  const q = searchQuery.trim().toLowerCase();
  const filtered = q
    ? models.filter(
        (m) =>
          m.display_name.toLowerCase().includes(q) ||
          m.id.toLowerCase().includes(q) ||
          m.provider_name.toLowerCase().includes(q) ||
          m.provider_kind.toLowerCase().includes(q),
      )
    : models;

  const byProvider = new Map<string, GatewayModelEntry[]>();
  const providerMeta = new Map<string, { name: string; kind: string }>();

  for (const model of filtered) {
    const list = byProvider.get(model.provider_id) ?? [];
    list.push(model);
    byProvider.set(model.provider_id, list);
    if (!providerMeta.has(model.provider_id)) {
      providerMeta.set(model.provider_id, {
        name: model.provider_name,
        kind: model.provider_kind,
      });
    }
  }

  const groups: ModelProviderGroup[] = [];
  for (const [providerId, list] of byProvider.entries()) {
    const meta = providerMeta.get(providerId);
    groups.push({
      providerId,
      providerName: meta?.name ?? providerId,
      providerKind: meta?.kind ?? 'custom',
      models: list,
    });
  }
  return groups;
}

function isReasoningEffort(val: string): val is ReasoningEffort {
  return (
    val === 'off' ||
    val === 'low' ||
    val === 'medium' ||
    val === 'high' ||
    val === 'auto'
  );
}

/**
 * Synchronizes the active reasoning effort with the selected model's
 * supported_effort_levels. Hides the control when the model does not support thinking.
 */
export function syncEffortWithModel(
  currentEffort: ReasoningEffort,
  model: GatewayModelEntry | null,
): EffortSyncResult {
  if (!model) {
    return {
      supportedLevels: [],
      effectiveEffort: 'off',
      visible: false,
    };
  }
  const normalized = model.supported_effort_levels
    .map((v) => v.trim().toLowerCase())
    .filter(isReasoningEffort);

  if (!model.capabilities.thinking || normalized.length === 0) {
    return {
      supportedLevels: [],
      effectiveEffort: 'off',
      visible: false,
    };
  }

  if (normalized.includes(currentEffort)) {
    return {
      supportedLevels: normalized,
      effectiveEffort: currentEffort,
      visible: true,
    };
  }

  const defaultCandidate = model.default_effort?.trim().toLowerCase();
  const fallback: ReasoningEffort =
    defaultCandidate &&
    isReasoningEffort(defaultCandidate) &&
    normalized.includes(defaultCandidate)
      ? defaultCandidate
      : normalized[0];

  return {
    supportedLevels: normalized,
    effectiveEffort: fallback,
    visible: true,
  };
}

export function cycleThoughtEffort(
  current: ReasoningEffort,
  supportedLevels: readonly ReasoningEffort[],
): ReasoningEffort {
  if (supportedLevels.length === 0) return 'off';
  const idx = supportedLevels.indexOf(current);
  if (idx < 0) return supportedLevels[0];
  return supportedLevels[(idx + 1) % supportedLevels.length];
}

export function getEffortLabel(effort: ReasoningEffort): string {
  return EFFORT_LABELS[effort] ?? effort;
}

export function loadRecentModelKeys(storage?: StorageLike | null): string[] {
  const store =
    storage !== undefined
      ? storage
      : typeof window !== 'undefined'
        ? window.localStorage
        : null;
  if (!store) return [];
  try {
    const raw = store.getItem(RECENT_MODELS_STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item): item is string => typeof item === 'string' && item.includes('::'))
      .slice(0, MAX_RECENT_MODELS);
  } catch {
    return [];
  }
}

export function recordRecentModelKey(
  key: string,
  storage?: StorageLike | null,
): string[] {
  if (!key || !key.includes('::')) {
    return loadRecentModelKeys(storage);
  }
  const existing = loadRecentModelKeys(storage);
  const next = [key, ...existing.filter((item) => item !== key)].slice(
    0,
    MAX_RECENT_MODELS,
  );
  const store =
    storage !== undefined
      ? storage
      : typeof window !== 'undefined'
        ? window.localStorage
        : null;
  if (store) {
    try {
      store.setItem(RECENT_MODELS_STORAGE_KEY, JSON.stringify(next));
    } catch {
      // Ignore storage quota or private-mode failures.
    }
  }
  return next;
}

export function formatCompactTokens(tokens: number): string {
  const safe = Math.max(0, Math.round(tokens));
  if (safe >= 1_000_000) {
    const m = safe / 1_000_000;
    return `${m >= 10 ? Math.round(m) : m.toFixed(1).replace(/\.0$/, '')}M`;
  }
  if (safe >= 1000) {
    const k = safe / 1000;
    return `${k >= 100 ? Math.round(k) : k.toFixed(1).replace(/\.0$/, '')}k`;
  }
  return String(safe);
}

export function computeContextUsage(
  usedTokens: number | null | undefined,
  contextWindow: number | null | undefined,
): { readonly percent: number; readonly label: string } | null {
  if (
    typeof contextWindow !== 'number' ||
    !Number.isFinite(contextWindow) ||
    contextWindow <= 0
  ) {
    return null;
  }
  const used =
    typeof usedTokens === 'number' && Number.isFinite(usedTokens) && usedTokens >= 0
      ? usedTokens
      : 0;
  const percent = Math.min(100, Math.max(0, Math.round((used / contextWindow) * 100)));
  const label =
    used > 0
      ? `${formatCompactTokens(used)} / ${formatCompactTokens(contextWindow)}`
      : `${formatCompactTokens(contextWindow)}`;
  return { percent, label };
}
