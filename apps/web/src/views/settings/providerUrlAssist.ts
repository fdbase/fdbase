/* ==========================================================================
   Provider URL Preview, Smart Paste Stripping, Key Sanitization & Remediation
   Pure helpers aligned with ZC-09 / ZC-20 / ZC-22 / ZC-28 contracts.
   ========================================================================== */

import type { ProviderKind, ProviderTestResponse } from '../../api/types';

export interface ProviderPreset {
  readonly id: string;
  readonly label: string;
  readonly name: string;
  readonly kind: ProviderKind;
  readonly baseUrl: string;
  readonly defaultModel: string;
}

export const PROVIDER_KIND_OPTIONS: ReadonlyArray<{
  readonly value: ProviderKind;
  readonly label: string;
}> = [
  { value: 'openai_compatible', label: 'OpenAI 兼容' },
  { value: 'openai_responses', label: 'OpenAI Responses' },
  { value: 'anthropic', label: 'Anthropic' },
  { value: 'gemini', label: 'Gemini' },
  { value: 'ollama', label: 'Ollama' },
];

export const PROVIDER_KIND_LABELS: Record<ProviderKind, string> = {
  openai_compatible: 'OpenAI 兼容',
  openai_responses: 'OpenAI Responses',
  anthropic: 'Anthropic',
  ollama: 'Ollama',
  gemini: 'Gemini',
};

export const PROVIDER_URL_PLACEHOLDERS: Record<ProviderKind, string> = {
  openai_compatible: 'https://api.openai.com/v1',
  openai_responses: 'https://api.openai.com/v1',
  anthropic: 'https://api.anthropic.com',
  ollama: 'http://localhost:11434',
  gemini: 'https://generativelanguage.googleapis.com',
};

export const PROVIDER_MODEL_PLACEHOLDERS: Record<ProviderKind, string> = {
  openai_compatible: '例如：gpt-4.1',
  openai_responses: '例如：gpt-5 / o3-mini',
  anthropic: '例如：claude-sonnet-4-20250514',
  ollama: '例如：qwen2.5:14b',
  gemini: '例如：gemini-2.5-pro',
};

export const PROVIDER_PRESETS: readonly ProviderPreset[] = [
  {
    id: 'openai',
    label: 'OpenAI',
    name: 'OpenAI',
    kind: 'openai_compatible',
    baseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-4.1',
  },
  {
    id: 'openai_responses',
    label: 'OpenAI Responses',
    name: 'OpenAI Responses',
    kind: 'openai_responses',
    baseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-5',
  },
  {
    id: 'anthropic',
    label: 'Anthropic',
    name: 'Anthropic',
    kind: 'anthropic',
    baseUrl: 'https://api.anthropic.com',
    defaultModel: 'claude-sonnet-4-20250514',
  },
  {
    id: 'gemini',
    label: 'Gemini',
    name: 'Gemini',
    kind: 'gemini',
    baseUrl: 'https://generativelanguage.googleapis.com',
    defaultModel: 'gemini-2.5-pro',
  },
  {
    id: 'deepseek',
    label: 'DeepSeek',
    name: 'DeepSeek',
    kind: 'openai_compatible',
    baseUrl: 'https://api.deepseek.com/v1',
    defaultModel: 'deepseek-chat',
  },
  {
    id: 'zhipu_v4',
    label: '智谱 GLM (v4)',
    name: '智谱 GLM',
    kind: 'openai_compatible',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    defaultModel: 'glm-4.5',
  },
  {
    id: 'ark_v3',
    label: '火山方舟 (v3)',
    name: '火山方舟',
    kind: 'openai_compatible',
    baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
    defaultModel: 'doubao-seed-1-6',
  },
  {
    id: 'ollama',
    label: 'Ollama 本地',
    name: 'Ollama 本地',
    kind: 'ollama',
    baseUrl: 'http://localhost:11434',
    defaultModel: 'qwen2.5:14b',
  },
];

export interface ResolvedEndpointPreview {
  readonly endpointUrl: string;
  readonly mode:
    | 'mock'
    | 'exact'
    | 'version_preserved'
    | 'default_version'
    | 'already_complete';
}

const EXPLICIT_VERSION_SEGMENT_RE = /\/v\d+(?:alpha\d*|beta\d*)?$/i;

function extractPathname(cleanUrl: string): string {
  try {
    return new URL(cleanUrl).pathname.replace(/\/+$/, '');
  } catch {
    const withoutQuery = cleanUrl.split(/[?#]/)[0] ?? cleanUrl;
    const schemeIdx = withoutQuery.indexOf('://');
    const afterHostIdx =
      schemeIdx >= 0
        ? withoutQuery.indexOf('/', schemeIdx + 3)
        : withoutQuery.indexOf('/');
    if (afterHostIdx < 0) return '';
    return withoutQuery.slice(afterHostIdx).replace(/\/+$/, '');
  }
}

export function hasExplicitVersionSegment(url: string): boolean {
  const pathname = extractPathname(url.trim().replace(/\/+$/, ''));
  return EXPLICIT_VERSION_SEGMENT_RE.test(pathname);
}

/**
 * Computes the final outbound endpoint URL preview matching ZC-09 gateway rules:
 * - Trailing `#` forces exact URL without appending `/v1` or action paths.
 * - Preserves non-`/v1` version prefixes such as `/api/paas/v4`, `/api/v3`, `/v1beta`.
 * - Idempotent when an action tail path is already present.
 */
export function resolveProviderEndpointPreview(
  kind: ProviderKind,
  rawBaseUrl: string,
  model?: string,
): ResolvedEndpointPreview | null {
  const trimmed = rawBaseUrl.trim();
  if (!trimmed) return null;

  if (trimmed.toLowerCase().startsWith('mock://')) {
    return { endpointUrl: trimmed, mode: 'mock' };
  }

  if (trimmed.endsWith('#')) {
    const exact = trimmed.slice(0, -1).trim();
    return exact ? { endpointUrl: exact, mode: 'exact' } : null;
  }

  const clean = trimmed.replace(/\/+$/, '');
  const lower = clean.toLowerCase();
  const preservedVersion = hasExplicitVersionSegment(clean);

  switch (kind) {
    case 'openai_compatible':
    case 'ollama': {
      if (lower.endsWith('/chat/completions')) {
        return { endpointUrl: clean, mode: 'already_complete' };
      }
      if (preservedVersion) {
        return {
          endpointUrl: `${clean}/chat/completions`,
          mode: 'version_preserved',
        };
      }
      return {
        endpointUrl: `${clean}/v1/chat/completions`,
        mode: 'default_version',
      };
    }

    case 'openai_responses': {
      if (lower.endsWith('/responses')) {
        return { endpointUrl: clean, mode: 'already_complete' };
      }
      if (preservedVersion) {
        return {
          endpointUrl: `${clean}/responses`,
          mode: 'version_preserved',
        };
      }
      return {
        endpointUrl: `${clean}/v1/responses`,
        mode: 'default_version',
      };
    }

    case 'anthropic': {
      if (lower.endsWith('/messages')) {
        return { endpointUrl: clean, mode: 'already_complete' };
      }
      if (preservedVersion) {
        return {
          endpointUrl: `${clean}/messages`,
          mode: 'version_preserved',
        };
      }
      return {
        endpointUrl: `${clean}/v1/messages`,
        mode: 'default_version',
      };
    }

    case 'gemini': {
      if (
        lower.includes(':streamgeneratecontent') ||
        lower.includes(':generatecontent')
      ) {
        return { endpointUrl: clean, mode: 'already_complete' };
      }
      const modelSegment = model?.trim() || '{model}';
      if (preservedVersion) {
        return {
          endpointUrl: `${clean}/models/${modelSegment}:streamGenerateContent?alt=sse`,
          mode: 'version_preserved',
        };
      }
      return {
        endpointUrl: `${clean}/v1beta/models/${modelSegment}:streamGenerateContent?alt=sse`,
        mode: 'default_version',
      };
    }
  }
}

export interface PastedBaseUrlAssist {
  readonly normalizedUrl: string;
  readonly originalUrl: string;
  readonly strippedSuffix: string | null;
  readonly suggestedKind: ProviderKind | null;
  readonly extractedModel: string | null;
}

const TAIL_STRIP_RULES: ReadonlyArray<{
  readonly regex: RegExp;
  readonly suffixLabel: string;
  readonly kindHint: ProviderKind | null;
}> = [
  {
    regex: /\/chat\/completions\/?$/i,
    suffixLabel: '/chat/completions',
    kindHint: 'openai_compatible',
  },
  {
    regex: /\/v1\/messages\/?$/i,
    suffixLabel: '/v1/messages',
    kindHint: 'anthropic',
  },
  {
    regex: /\/messages\/?$/i,
    suffixLabel: '/messages',
    kindHint: 'anthropic',
  },
  {
    regex: /\/responses\/?$/i,
    suffixLabel: '/responses',
    kindHint: 'openai_responses',
  },
  {
    regex: /\/api\/(?:chat|generate)\/?$/i,
    suffixLabel: '/api/chat',
    kindHint: 'ollama',
  },
];

const GEMINI_ACTION_RE =
  /\/models\/([^/?#:]+):(?:streamGenerateContent|generateContent)\/?$/i;

/**
 * Inspects a pasted Base URL and strips redundant endpoint action suffixes
 * while preserving explicit version segments (e.g. `/v1`, `/api/paas/v4`, `/api/v3`).
 * Never modifies URLs explicitly ending with `#`.
 */
export function analyzePastedBaseUrl(
  rawInput: string,
  currentKind: ProviderKind,
): PastedBaseUrlAssist {
  const originalUrl = rawInput.trim();
  if (!originalUrl || originalUrl.endsWith('#')) {
    return {
      normalizedUrl: originalUrl,
      originalUrl,
      strippedSuffix: null,
      suggestedKind: null,
      extractedModel: null,
    };
  }

  const queryIdx = originalUrl.indexOf('?');
  const pathPart =
    queryIdx >= 0 ? originalUrl.slice(0, queryIdx) : originalUrl;

  const geminiMatch = pathPart.match(GEMINI_ACTION_RE);
  if (geminiMatch) {
    const stripped = pathPart.slice(0, geminiMatch.index).replace(/\/+$/, '');
    if (stripped) {
      return {
        normalizedUrl: stripped,
        originalUrl,
        strippedSuffix: geminiMatch[0],
        suggestedKind: currentKind !== 'gemini' ? 'gemini' : null,
        extractedModel: geminiMatch[1] ?? null,
      };
    }
  }

  for (const rule of TAIL_STRIP_RULES) {
    const match = pathPart.match(rule.regex);
    if (!match) continue;
    const stripped = pathPart.slice(0, match.index).replace(/\/+$/, '');
    if (!stripped) continue;

    let suggestedKind: ProviderKind | null = null;
    if (rule.kindHint && rule.kindHint !== currentKind) {
      if (!(rule.kindHint === 'openai_compatible' && currentKind === 'ollama')) {
        suggestedKind = rule.kindHint;
      }
    }

    return {
      normalizedUrl: stripped,
      originalUrl,
      strippedSuffix: match[0].replace(/\/+$/, '') || rule.suffixLabel,
      suggestedKind,
      extractedModel: null,
    };
  }

  return {
    normalizedUrl: originalUrl,
    originalUrl,
    strippedSuffix: null,
    suggestedKind: null,
    extractedModel: null,
  };
}

export interface ApiKeyAssistResult {
  readonly cleanedKey: string;
  readonly wasCleaned: boolean;
  readonly suggestedKind: ProviderKind | null;
}

/**
 * Local zero-egress API key cleanup (`Bearer ` / whitespace / newlines) and prefix check.
 */
export function analyzeApiKeyInput(
  rawInput: string,
  currentKind: ProviderKind,
): ApiKeyAssistResult {
  const withoutBearer = rawInput.replace(/^\s*bearer\s+/i, '');
  const cleanedKey = withoutBearer.replace(/[\r\n]+/g, '').trim();
  const wasCleaned = cleanedKey !== rawInput;

  let suggestedKind: ProviderKind | null = null;
  if (cleanedKey.startsWith('sk-ant-') && currentKind !== 'anthropic') {
    suggestedKind = 'anthropic';
  } else if (cleanedKey.startsWith('AIza') && currentKind !== 'gemini') {
    suggestedKind = 'gemini';
  }

  return { cleanedKey, wasCleaned, suggestedKind };
}

export function formatProviderTestErrorCode(
  res: ProviderTestResponse,
): string | null {
  const parts: string[] = [];
  if (typeof res.http_status === 'number' && res.http_status > 0) {
    parts.push(`HTTP ${res.http_status}`);
  }
  if (res.error_code && res.error_code.trim()) {
    parts.push(res.error_code.trim());
  }
  return parts.length > 0 ? parts.join(' · ') : null;
}

/**
 * Returns server-supplied remediation or derives a concise actionable fix hint
 * from structured error_code / http_status / message for backwards compatibility.
 */
export function resolveProviderTestRemediation(
  res: ProviderTestResponse,
  kind: ProviderKind,
): string | null {
  if (res.ok) return null;
  if (res.remediation && res.remediation.trim().length > 0) {
    return res.remediation.trim();
  }

  const code = (res.error_code ?? '').toLowerCase();
  const msg = (res.message ?? '').toLowerCase();
  const status = res.http_status ?? 0;

  if (
    status === 401 ||
    code.includes('auth') ||
    code === 'unauthorized' ||
    msg.includes('http 401') ||
    msg.includes('unauthorized') ||
    msg.includes('invalid api key')
  ) {
    return '请核对 API Key 是否有效、未包含多余空格或 Bearer 前缀，并确认密钥与当前协议类型匹配。';
  }
  if (
    status === 403 ||
    code === 'forbidden' ||
    msg.includes('http 403') ||
    msg.includes('forbidden')
  ) {
    return '当前密钥无权访问该接口或模型，请检查账号权限、组织配额或地区访问限制。';
  }
  if (
    status === 404 ||
    code.includes('not_found') ||
    msg.includes('http 404') ||
    msg.includes('not found')
  ) {
    if (kind === 'openai_responses') {
      return '请确认上游服务支持 /responses 协议，以及 Base URL 版本路径（如 /v1、/api/v3）与模型名称正确。';
    }
    return '请检查 Base URL 的版本路径（如 /v1、/api/paas/v4）是否完整，并确认默认模型名称拼写正确。';
  }
  if (
    status === 429 ||
    code.includes('rate_limit') ||
    code.includes('quota') ||
    msg.includes('http 429') ||
    msg.includes('quota')
  ) {
    return '上游返回限流或额度不足，请稍后重试或检查该账号的速率限制与余额。';
  }
  if (code.includes('ssrf') || msg.includes('ssrf') || msg.includes('private')) {
    return '目标地址被服务端网络策略拦截，请更换允许访问的域名或在服务端白名单中放行。';
  }
  if (
    code.includes('timeout') ||
    code.includes('connect') ||
    code.includes('network') ||
    msg.includes('timed out') ||
    msg.includes('connection failed') ||
    msg.includes('dns')
  ) {
    return '无法连接上游服务，请检查 Base URL 域名、端口号、TLS 证书与服务端出站网络。';
  }
  return '请检查协议类型、Base URL 最终请求路径预览与默认模型名称，确认无误后重试测试。';
}
