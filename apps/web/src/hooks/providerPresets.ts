import type {
  ProviderKind,
  ProviderSummary,
  ProviderTestResponse,
} from '../api/types';

/* ==========================================================================
   5-Protocol Registry & 14 Vendor-Neutral Presets (ZC-09 / ZC-10 / ZC-28)
   ========================================================================== */

export interface ProviderProtocolMeta {
  kind: ProviderKind;
  label: string;
  shortLabel: string;
  urlPlaceholder: string;
  modelPlaceholder: string;
  defaultBaseUrl: string;
  defaultModel: string;
}

export const PROVIDER_PROTOCOLS: readonly ProviderProtocolMeta[] = [
  {
    kind: 'openai_compatible',
    label: 'OpenAI 兼容 (Chat Completions)',
    shortLabel: 'OpenAI 兼容',
    urlPlaceholder: 'https://api.openai.com/v1',
    modelPlaceholder: '例如：gpt-4.1',
    defaultBaseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-4.1',
  },
  {
    kind: 'openai_responses',
    label: 'OpenAI Responses API',
    shortLabel: 'OpenAI Responses',
    urlPlaceholder: 'https://api.openai.com/v1',
    modelPlaceholder: '例如：gpt-5',
    defaultBaseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-5',
  },
  {
    kind: 'anthropic',
    label: 'Anthropic Messages',
    shortLabel: 'Anthropic',
    urlPlaceholder: 'https://api.anthropic.com',
    modelPlaceholder: '例如：claude-sonnet-4-20250514',
    defaultBaseUrl: 'https://api.anthropic.com',
    defaultModel: 'claude-sonnet-4-20250514',
  },
  {
    kind: 'gemini',
    label: 'Google Gemini',
    shortLabel: 'Gemini',
    urlPlaceholder: 'https://generativelanguage.googleapis.com/v1beta',
    modelPlaceholder: '例如：gemini-2.5-pro',
    defaultBaseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    defaultModel: 'gemini-2.5-pro',
  },
  {
    kind: 'ollama',
    label: 'Ollama 本地模型',
    shortLabel: 'Ollama',
    urlPlaceholder: 'http://localhost:11434',
    modelPlaceholder: '例如：qwen2.5:14b',
    defaultBaseUrl: 'http://localhost:11434',
    defaultModel: 'qwen2.5:14b',
  },
] as const;

export const PROVIDER_KIND_LABELS: Record<ProviderKind, string> = {
  openai_compatible: 'OpenAI 兼容',
  openai_responses: 'OpenAI Responses',
  anthropic: 'Anthropic',
  gemini: 'Gemini',
  ollama: 'Ollama',
};

export const PROVIDER_URL_PLACEHOLDERS: Record<ProviderKind, string> = {
  openai_compatible: 'https://api.openai.com/v1',
  openai_responses: 'https://api.openai.com/v1',
  anthropic: 'https://api.anthropic.com',
  gemini: 'https://generativelanguage.googleapis.com/v1beta',
  ollama: 'http://localhost:11434',
};

export const PROVIDER_MODEL_PLACEHOLDERS: Record<ProviderKind, string> = {
  openai_compatible: '例如：gpt-4.1',
  openai_responses: '例如：gpt-5',
  anthropic: '例如：claude-sonnet-4-20250514',
  gemini: '例如：gemini-2.5-pro',
  ollama: '例如：qwen2.5:14b',
};

export type ProviderPresetCategory = 'cloud' | 'relay' | 'local';

export interface ProviderPreset {
  id: string;
  label: string;
  category: ProviderPresetCategory;
  kind: ProviderKind;
  baseUrl: string;
  defaultModel: string;
  suggestedModels: readonly string[];
  requiresApiKey: boolean;
  note: string;
}

export const PROVIDER_PRESETS: readonly ProviderPreset[] = [
  {
    id: 'openai_chat',
    label: 'OpenAI',
    category: 'cloud',
    kind: 'openai_compatible',
    baseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-4.1',
    suggestedModels: ['gpt-4.1', 'gpt-4.1-mini', 'gpt-4o-mini'],
    requiresApiKey: true,
    note: 'Chat Completions 标准接口',
  },
  {
    id: 'openai_responses',
    label: 'OpenAI Responses',
    category: 'cloud',
    kind: 'openai_responses',
    baseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-5',
    suggestedModels: ['gpt-5', 'gpt-5-mini', 'o4-mini'],
    requiresApiKey: true,
    note: 'Responses 原生流式协议',
  },
  {
    id: 'anthropic',
    label: 'Anthropic Claude',
    category: 'cloud',
    kind: 'anthropic',
    baseUrl: 'https://api.anthropic.com',
    defaultModel: 'claude-sonnet-4-20250514',
    suggestedModels: ['claude-sonnet-4-20250514', 'claude-3-7-sonnet-latest'],
    requiresApiKey: true,
    note: 'Anthropic Messages 协议',
  },
  {
    id: 'gemini',
    label: 'Google Gemini',
    category: 'cloud',
    kind: 'gemini',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    defaultModel: 'gemini-2.5-pro',
    suggestedModels: ['gemini-2.5-pro', 'gemini-2.5-flash'],
    requiresApiKey: true,
    note: '使用 x-goog-api-key 请求头鉴权',
  },
  {
    id: 'deepseek',
    label: 'DeepSeek',
    category: 'cloud',
    kind: 'openai_compatible',
    baseUrl: 'https://api.deepseek.com/v1',
    defaultModel: 'deepseek-chat',
    suggestedModels: ['deepseek-chat', 'deepseek-reasoner'],
    requiresApiKey: true,
    note: 'OpenAI 兼容接口',
  },
  {
    id: 'qwen_dashscope',
    label: '通义千问 DashScope',
    category: 'cloud',
    kind: 'openai_compatible',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    defaultModel: 'qwen-plus',
    suggestedModels: ['qwen-plus', 'qwen-max', 'qwen-turbo'],
    requiresApiKey: true,
    note: '阿里云百炼兼容模式',
  },
  {
    id: 'zhipu_glm',
    label: '智谱 GLM',
    category: 'cloud',
    kind: 'openai_compatible',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    defaultModel: 'glm-4.5',
    suggestedModels: ['glm-4.5', 'glm-4-plus', 'glm-4-air'],
    requiresApiKey: true,
    note: '非 /v1 版本段直拼防双拼',
  },
  {
    id: 'moonshot_kimi',
    label: 'Moonshot Kimi',
    category: 'cloud',
    kind: 'openai_compatible',
    baseUrl: 'https://api.moonshot.cn/v1',
    defaultModel: 'moonshot-v1-8k',
    suggestedModels: ['moonshot-v1-8k', 'moonshot-v1-32k'],
    requiresApiKey: true,
    note: '月之暗面开放平台',
  },
  {
    id: 'siliconflow',
    label: 'SiliconFlow',
    category: 'relay',
    kind: 'openai_compatible',
    baseUrl: 'https://api.siliconflow.cn/v1',
    defaultModel: 'Qwen/Qwen2.5-72B-Instruct',
    suggestedModels: [
      'Qwen/Qwen2.5-72B-Instruct',
      'deepseek-ai/DeepSeek-V3',
    ],
    requiresApiKey: true,
    note: '多开源模型聚合接口',
  },
  {
    id: 'openrouter',
    label: 'OpenRouter',
    category: 'relay',
    kind: 'openai_compatible',
    baseUrl: 'https://openrouter.ai/api/v1',
    defaultModel: 'openai/gpt-4.1-mini',
    suggestedModels: ['openai/gpt-4.1-mini', 'anthropic/claude-sonnet-4'],
    requiresApiKey: true,
    note: '跨厂商统一路由网关',
  },
  {
    id: 'groq',
    label: 'Groq',
    category: 'cloud',
    kind: 'openai_compatible',
    baseUrl: 'https://api.groq.com/openai/v1',
    defaultModel: 'llama-3.3-70b-versatile',
    suggestedModels: ['llama-3.3-70b-versatile', 'mixtral-8x7b-32768'],
    requiresApiKey: true,
    note: '低延迟 LPU 推理接口',
  },
  {
    id: 'together',
    label: 'Together AI',
    category: 'cloud',
    kind: 'openai_compatible',
    baseUrl: 'https://api.together.xyz/v1',
    defaultModel: 'meta-llama/Llama-3.3-70B-Instruct-Turbo',
    suggestedModels: [
      'meta-llama/Llama-3.3-70B-Instruct-Turbo',
      'Qwen/Qwen2.5-72B-Instruct-Turbo',
    ],
    requiresApiKey: true,
    note: '开源模型托管接口',
  },
  {
    id: 'ollama',
    label: 'Ollama 本地',
    category: 'local',
    kind: 'ollama',
    baseUrl: 'http://localhost:11434',
    defaultModel: 'qwen2.5:14b',
    suggestedModels: ['qwen2.5:14b', 'llama3.1:8b', 'deepseek-r1:14b'],
    requiresApiKey: false,
    note: '本机 Ollama 服务，无需密钥',
  },
  {
    id: 'lmstudio',
    label: 'LM Studio 本地',
    category: 'local',
    kind: 'openai_compatible',
    baseUrl: 'http://localhost:1234/v1',
    defaultModel: 'local-model',
    suggestedModels: ['local-model'],
    requiresApiKey: false,
    note: '本机 OpenAI 兼容服务',
  },
] as const;

export function findProviderPreset(id: string): ProviderPreset | undefined {
  return PROVIDER_PRESETS.find((preset) => preset.id === id);
}

/* ==========================================================================
   Base URL Real-Time Assembly Preview & Smart Paste Auto-Strip
   ========================================================================== */

export type EndpointPreviewMode =
  | 'empty'
  | 'mock'
  | 'exact_override'
  | 'already_full'
  | 'assembled';

export interface EndpointPreviewResult {
  resolvedUrl: string;
  mode: EndpointPreviewMode;
  note: string | null;
}

const VERSION_SEGMENT_RE = /\/v\d+(?:alpha\d*|beta\d*)?(?:$|\/)/i;

function stripQueryAndFragment(url: string): string {
  const qIdx = url.indexOf('?');
  const hIdx = url.indexOf('#');
  let end = url.length;
  if (qIdx >= 0 && qIdx < end) end = qIdx;
  if (hIdx >= 0 && hIdx < end) end = hIdx;
  return url.slice(0, end);
}

function hasVersionSegment(urlWithoutQuery: string): boolean {
  try {
    const parsed = new URL(urlWithoutQuery);
    return VERSION_SEGMENT_RE.test(parsed.pathname);
  } catch {
    return VERSION_SEGMENT_RE.test(urlWithoutQuery);
  }
}

export function resolveProviderEndpointPreview(
  rawBaseUrl: string,
  kind: ProviderKind,
  defaultModel?: string,
): EndpointPreviewResult {
  const trimmed = rawBaseUrl.trim();
  if (!trimmed) {
    return { resolvedUrl: '', mode: 'empty', note: null };
  }
  if (trimmed === 'mock://local') {
    return {
      resolvedUrl: 'mock://local',
      mode: 'mock',
      note: '本地模拟网关，免外发请求',
    };
  }
  if (trimmed.endsWith('#')) {
    const exact = stripQueryAndFragment(trimmed.slice(0, -1));
    return {
      resolvedUrl: exact,
      mode: 'exact_override',
      note: '末尾 # 已启用原址直连，不自动追加路径段',
    };
  }

  const base = stripQueryAndFragment(trimmed).replace(/\/+$/, '');
  const lower = base.toLowerCase();
  const model = (defaultModel ?? '').trim() || '<model>';

  switch (kind) {
    case 'openai_compatible': {
      if (lower.endsWith('/chat/completions')) {
        return {
          resolvedUrl: base,
          mode: 'already_full',
          note: '已包含完整动作路径，已幂等防双拼',
        };
      }
      const suffix = hasVersionSegment(base)
        ? '/chat/completions'
        : '/v1/chat/completions';
      return {
        resolvedUrl: `${base}${suffix}`,
        mode: 'assembled',
        note: hasVersionSegment(base)
          ? '保留自定义版本段直拼 /chat/completions'
          : '自动补齐 /v1/chat/completions',
      };
    }
    case 'openai_responses': {
      if (lower.endsWith('/responses')) {
        return {
          resolvedUrl: base,
          mode: 'already_full',
          note: '已包含 /responses 动作路径，已幂等防双拼',
        };
      }
      const suffix = hasVersionSegment(base) ? '/responses' : '/v1/responses';
      return {
        resolvedUrl: `${base}${suffix}`,
        mode: 'assembled',
        note: hasVersionSegment(base)
          ? '保留自定义版本段直拼 /responses'
          : '自动补齐 /v1/responses',
      };
    }
    case 'anthropic': {
      if (lower.endsWith('/messages')) {
        return {
          resolvedUrl: base,
          mode: 'already_full',
          note: '已包含 /messages 动作路径，已幂等防双拼',
        };
      }
      const suffix = lower.endsWith('/v1') ? '/messages' : '/v1/messages';
      return {
        resolvedUrl: `${base}${suffix}`,
        mode: 'assembled',
        note: 'Anthropic Messages 流式端点',
      };
    }
    case 'gemini': {
      if (
        lower.endsWith(':generatecontent') ||
        lower.endsWith(':streamgeneratecontent')
      ) {
        return {
          resolvedUrl: base,
          mode: 'already_full',
          note: '已包含 Gemini 推理路径，密钥经 x-goog-api-key 请求头传递',
        };
      }
      const prefix = hasVersionSegment(base) ? base : `${base}/v1beta`;
      return {
        resolvedUrl: `${prefix}/models/${model}:streamGenerateContent`,
        mode: 'assembled',
        note: '密钥经 x-goog-api-key 请求头传递，不拼入 Query',
      };
    }
    case 'ollama': {
      if (lower.endsWith('/api/chat')) {
        return {
          resolvedUrl: base,
          mode: 'already_full',
          note: '已包含 Ollama /api/chat 路径，已幂等防双拼',
        };
      }
      const suffix = lower.endsWith('/api') ? '/chat' : '/api/chat';
      return {
        resolvedUrl: `${base}${suffix}`,
        mode: 'assembled',
        note: 'Ollama 本地对话端点',
      };
    }
  }
}

export interface SmartPasteAssist {
  didStrip: boolean;
  originalUrl: string;
  cleanedBaseUrl: string;
  strippedSuffix: string;
  suggestedKind: ProviderKind | null;
  restored: boolean;
}

const SMART_PASTE_PATTERNS: ReadonlyArray<{
  regex: RegExp;
  suggestedKind: ProviderKind | null;
}> = [
  { regex: /\/chat\/completions$/i, suggestedKind: 'openai_compatible' },
  { regex: /\/responses$/i, suggestedKind: 'openai_responses' },
  { regex: /\/messages$/i, suggestedKind: 'anthropic' },
  {
    regex: /\/models\/[^/?#]+:(?:streamGenerateContent|generateContent)$/i,
    suggestedKind: 'gemini',
  },
  { regex: /\/api\/(?:chat|generate|tags)$/i, suggestedKind: 'ollama' },
  { regex: /\/models$/i, suggestedKind: null },
];

export function analyzeSmartPasteBaseUrl(
  rawUrl: string,
  currentKind: ProviderKind,
): SmartPasteAssist {
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed === 'mock://local' || trimmed.endsWith('#')) {
    return {
      didStrip: false,
      originalUrl: trimmed,
      cleanedBaseUrl: trimmed,
      strippedSuffix: '',
      suggestedKind: null,
      restored: false,
    };
  }

  const withoutQuery = stripQueryAndFragment(trimmed).replace(/\/+$/, '');
  const queryTail = trimmed.slice(withoutQuery.length);

  for (const rule of SMART_PASTE_PATTERNS) {
    const match = rule.regex.exec(withoutQuery);
    if (match) {
      const stripped = match[0] + (queryTail.startsWith('?') ? '?…' : '');
      const cleanedBaseUrl = withoutQuery
        .slice(0, match.index)
        .replace(/\/+$/, '');
      if (!cleanedBaseUrl || /^https?:$/i.test(cleanedBaseUrl)) {
        break;
      }
      const suggestedKind =
        rule.suggestedKind && rule.suggestedKind !== currentKind
          ? rule.suggestedKind
          : null;
      return {
        didStrip: true,
        originalUrl: trimmed,
        cleanedBaseUrl,
        strippedSuffix: stripped,
        suggestedKind,
        restored: false,
      };
    }
  }

  return {
    didStrip: false,
    originalUrl: trimmed,
    cleanedBaseUrl: trimmed,
    strippedSuffix: '',
    suggestedKind: null,
    restored: false,
  };
}

/* ==========================================================================
   Local Zero-Egress API Key Sanitization & Prefix Protocol Mismatch Hint
   ========================================================================== */

export interface SanitizedKeyResult {
  cleaned: string;
  wasSanitized: boolean;
  reasons: string[];
}

export function sanitizeApiKeyInput(rawKey: string): SanitizedKeyResult {
  let next = rawKey;
  const reasons: string[] = [];

  if (/^\s*["']/.test(next) && /["']\s*$/.test(next)) {
    next = next.trim().replace(/^["']+|["']+$/g, '');
    reasons.push('引号');
  }

  if (/^\s*bearer\s+/i.test(next)) {
    next = next.replace(/^(?:\s*bearer\s+)+/i, '');
    reasons.push('Bearer 前缀');
  }

  if (/[\r\n]/.test(next)) {
    next = next.replace(/[\r\n]+/g, '');
    reasons.push('换行符');
  }

  if (/\s/.test(next)) {
    next = next.replace(/\s+/g, '');
    reasons.push('空白字符');
  }

  return {
    cleaned: next,
    wasSanitized: next !== rawKey,
    reasons,
  };
}

export interface ApiKeyMismatchWarning {
  detectedLabel: string;
  suggestedKind: ProviderKind;
  message: string;
}

export function detectApiKeyProtocolMismatch(
  apiKey: string,
  kind: ProviderKind,
): ApiKeyMismatchWarning | null {
  const cleaned = apiKey.trim();
  if (!cleaned) return null;

  if (cleaned.startsWith('sk-ant-')) {
    if (kind !== 'anthropic') {
      return {
        detectedLabel: 'Anthropic Key (sk-ant-*)',
        suggestedKind: 'anthropic',
        message:
          '检测到 Anthropic 密钥前缀（sk-ant-），当前协议为「' +
          PROVIDER_KIND_LABELS[kind] +
          '」，建议切换为 Anthropic 协议。',
      };
    }
    return null;
  }

  if (cleaned.startsWith('AIza')) {
    if (kind !== 'gemini') {
      return {
        detectedLabel: 'Google Gemini Key (AIza*)',
        suggestedKind: 'gemini',
        message:
          '检测到 Gemini 密钥前缀（AIza），当前协议为「' +
          PROVIDER_KIND_LABELS[kind] +
          '」，建议切换为 Gemini 协议。',
      };
    }
    return null;
  }

  if (cleaned.startsWith('sk-or-')) {
    if (kind === 'anthropic' || kind === 'gemini' || kind === 'ollama') {
      return {
        detectedLabel: 'OpenRouter Key (sk-or-*)',
        suggestedKind: 'openai_compatible',
        message:
          '检测到 OpenRouter 密钥前缀（sk-or-），当前协议为「' +
          PROVIDER_KIND_LABELS[kind] +
          '」，建议切换为 OpenAI 兼容协议。',
      };
    }
    return null;
  }

  if (cleaned.startsWith('sk-proj-') || cleaned.startsWith('sk-')) {
    if (kind === 'anthropic' || kind === 'gemini' || kind === 'ollama') {
      return {
        detectedLabel: 'OpenAI 风格密钥 (sk-*)',
        suggestedKind: 'openai_compatible',
        message:
          '检测到 OpenAI 风格密钥前缀（sk-），当前协议为「' +
          PROVIDER_KIND_LABELS[kind] +
          '」，建议确认是否应切换为 OpenAI 兼容或 OpenAI Responses 协议。',
      };
    }
  }

  return null;
}

/* ==========================================================================
   Model List Helpers & Desensitized Diagnostic Export
   ========================================================================== */

export function parseModelsText(modelsText: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of modelsText.split(/[\n,]/)) {
    const trimmed = part.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

export function mergeModelsSelection(
  selectedModels: string[],
  defaultModel: string,
): string {
  const seen = new Set<string>();
  const ordered: string[] = [];
  const trimmedDefault = defaultModel.trim();
  if (trimmedDefault) {
    seen.add(trimmedDefault);
    ordered.push(trimmedDefault);
  }
  for (const m of selectedModels) {
    const trimmed = m.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    ordered.push(trimmed);
  }
  return ordered.join(', ');
}

export function redactSensitiveText(input: string): string {
  return input
    .replace(/([?&](?:key|api_key|token|access_token)=)[^&\s]+/gi, '$1***')
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{6,}/gi, '$1***')
    .replace(/\bsk-ant-[A-Za-z0-9_-]{4,}/g, 'sk-ant-***')
    .replace(/\bsk-proj-[A-Za-z0-9_-]{4,}/g, 'sk-proj-***')
    .replace(/\bsk-or-[A-Za-z0-9_-]{4,}/g, 'sk-or-***')
    .replace(/\bsk-[A-Za-z0-9_-]{8,}/g, 'sk-***')
    .replace(/\bAIza[A-Za-z0-9_-]{8,}/g, 'AIza***');
}

export function buildDesensitizedProviderDiagnostic(
  provider: Pick<
    ProviderSummary,
    'name' | 'kind' | 'base_url' | 'default_model'
  >,
  result: ProviderTestResponse,
): string {
  const safeBaseUrl = stripQueryAndFragment(provider.base_url);
  const resolved =
    result.resolved_url
      ? stripQueryAndFragment(result.resolved_url)
      : resolveProviderEndpointPreview(
          provider.base_url,
          provider.kind,
          result.tested_model ?? provider.default_model,
        ).resolvedUrl;

  const lines: string[] = [
    `[FDBase Provider Diagnostic]`,
    `provider: ${provider.name}`,
    `protocol: ${provider.kind}`,
    `base_url: ${redactSensitiveText(safeBaseUrl)}`,
    `resolved_url: ${redactSensitiveText(resolved)}`,
    `model: ${result.tested_model ?? provider.default_model}`,
    `status: ${result.ok ? 'ok' : 'failed'}`,
  ];

  if (typeof result.ttft_ms === 'number') {
    lines.push(`ttft_ms: ${result.ttft_ms}`);
  }
  lines.push(`latency_ms: ${result.latency_ms}`);
  if (typeof result.http_status === 'number') {
    lines.push(`http_status: ${result.http_status}`);
  }
  if (result.error_code) {
    lines.push(`error_code: ${result.error_code}`);
  }
  if (result.upstream_request_id) {
    lines.push(`upstream_request_id: ${result.upstream_request_id}`);
  }
  lines.push(`message: ${redactSensitiveText(result.message)}`);
  if (result.remediation) {
    lines.push(`remediation: ${redactSensitiveText(result.remediation)}`);
  }

  return lines.join('\n');
}
