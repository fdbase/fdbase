import type { CatalogEntry, GatewayPreset, GatewayProtocol } from "../types";

export const FALLBACK_GATEWAY_PRESETS: ReadonlyArray<GatewayPreset> = [
  {
    slug: "openai",
    name: "OpenAI",
    name_zh: "OpenAI",
    region: "global",
    group: "global",
    tier: "curated",
    protocol: "openai",
    base_url: "https://api.openai.com/v1",
    pricing_currency: "USD",
    gateway_rewrite_profile: "",
    is_local: false,
    icon_path: "/provider-icons/openai.svg",
    icon_tone: "mono",
    icon_frame: "none",
    sample_models: ["gpt-5.4", "gpt-5.4-mini", "gpt-4.1", "text-embedding-3-large"],
  },
  {
    slug: "anthropic",
    name: "Anthropic",
    name_zh: "Anthropic",
    region: "global",
    group: "global",
    tier: "curated",
    protocol: "anthropic",
    base_url: "https://api.anthropic.com",
    pricing_currency: "USD",
    gateway_rewrite_profile: "",
    is_local: false,
    icon_path: "/provider-icons/anthropic.svg",
    icon_tone: "mono",
    icon_frame: "none",
    sample_models: ["claude-sonnet-4-6", "claude-opus-4-6", "claude-haiku-4-5"],
  },
  {
    slug: "gemini",
    name: "Google Gemini",
    name_zh: "Google Gemini",
    region: "global",
    group: "global",
    tier: "curated",
    protocol: "openai",
    base_url: "https://generativelanguage.googleapis.com/v1beta/openai",
    pricing_currency: "USD",
    gateway_rewrite_profile: "",
    is_local: false,
    icon_path: "/provider-icons/gemini.webp",
    icon_tone: "color",
    icon_frame: "none",
    sample_models: ["gemini-2.5-pro", "gemini-2.5-flash", "gemini-2.5-flash-lite"],
  },
  {
    slug: "openrouter",
    name: "OpenRouter",
    name_zh: "OpenRouter",
    region: "global",
    group: "gateway",
    tier: "curated",
    protocol: "openai",
    base_url: "https://openrouter.ai/api/v1",
    pricing_currency: "USD",
    gateway_rewrite_profile: "",
    is_local: false,
    icon_path: "/provider-icons/openrouter.svg",
    icon_tone: "mono",
    icon_frame: "none",
    sample_models: ["openai/gpt-5.4", "anthropic/claude-sonnet-4-6", "google/gemini-2.5-pro"],
  },
  {
    slug: "deepseek",
    name: "DeepSeek",
    name_zh: "DeepSeek",
    region: "cn",
    group: "domestic",
    tier: "curated",
    protocol: "openai",
    base_url: "https://api.deepseek.com/v1",
    pricing_currency: "CNY",
    gateway_rewrite_profile: "deepseek",
    is_local: false,
    icon_path: "/provider-icons/deepseek.webp",
    icon_tone: "color",
    icon_frame: "none",
    sample_models: ["deepseek-chat", "deepseek-reasoner"],
  },
  {
    slug: "bailian",
    name: "Alibaba Bailian",
    name_zh: "阿里云百炼",
    region: "cn",
    group: "domestic",
    tier: "curated",
    protocol: "openai",
    base_url: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    pricing_currency: "CNY",
    gateway_rewrite_profile: "qwen",
    is_local: false,
    icon_path: "/provider-icons/bailian.webp",
    icon_tone: "color",
    icon_frame: "none",
    sample_models: ["qwen3-max", "qwen3-plus", "qwen3-coder-plus", "text-embedding-v4"],
  },
  {
    slug: "zhipu",
    name: "Zhipu GLM",
    name_zh: "智谱 GLM",
    region: "cn",
    group: "domestic",
    tier: "curated",
    protocol: "openai",
    base_url: "https://open.bigmodel.cn/api/paas/v4",
    pricing_currency: "CNY",
    gateway_rewrite_profile: "zai",
    is_local: false,
    icon_path: "/provider-icons/zhipu.webp",
    icon_tone: "color",
    icon_frame: "none",
    sample_models: ["glm-5", "glm-4.7", "glm-4.7-flash"],
  },
  {
    slug: "kimi",
    name: "Kimi",
    name_zh: "Kimi",
    region: "cn",
    group: "domestic",
    tier: "curated",
    protocol: "openai",
    base_url: "https://api.moonshot.cn/v1",
    pricing_currency: "CNY",
    gateway_rewrite_profile: "kimi",
    is_local: false,
    icon_path: "/provider-icons/kimi.svg",
    icon_tone: "mono",
    icon_frame: "none",
    sample_models: ["kimi-k2.5", "kimi-k2-thinking", "moonshot-v1-auto"],
  },
  {
    slug: "doubao",
    name: "Volcengine Ark",
    name_zh: "火山方舟",
    region: "cn",
    group: "domestic",
    tier: "curated",
    protocol: "openai",
    base_url: "https://ark.cn-beijing.volces.com/api/v3",
    pricing_currency: "CNY",
    gateway_rewrite_profile: "qwen",
    is_local: false,
    icon_path: "/provider-icons/doubao.webp",
    icon_tone: "color",
    icon_frame: "none",
    sample_models: ["doubao-seed-1-6", "doubao-seed-1-6-thinking", "doubao-seed-1-6-flash"],
  },
  {
    slug: "minimax",
    name: "MiniMax",
    name_zh: "MiniMax",
    region: "cn",
    group: "domestic",
    tier: "curated",
    protocol: "anthropic",
    base_url: "https://api.minimaxi.com/anthropic",
    pricing_currency: "CNY",
    gateway_rewrite_profile: "",
    is_local: false,
    icon_path: "/provider-icons/minimax.webp",
    icon_tone: "color",
    icon_frame: "none",
    sample_models: ["MiniMax-M2.7", "MiniMax-M2.7-highspeed", "MiniMax-M3"],
  },
  {
    slug: "ollama",
    name: "Ollama",
    name_zh: "Ollama",
    region: "local",
    group: "local",
    tier: "curated",
    protocol: "openai",
    base_url: "http://127.0.0.1:11434/v1",
    pricing_currency: "USD",
    gateway_rewrite_profile: "ollama",
    is_local: true,
    icon_path: "/provider-icons/ollama.svg",
    icon_tone: "mono",
    icon_frame: "none",
    sample_models: ["qwen3:32b", "deepseek-r1:32b", "llama3.3:70b", "bge-m3"],
  },
];

const DOMESTIC_SLUGS = new Set(["deepseek", "bailian", "zhipu", "kimi", "doubao", "minimax"]);

export type CatalogGroupBucket = "domestic" | "global" | "gateway" | "local";

export function resolveCatalogGroup(
  item: Pick<CatalogEntry, "slug" | "region" | "group" | "is_local" | "pricing_currency">,
): CatalogGroupBucket {
  if (
    item.group === "domestic" ||
    item.group === "global" ||
    item.group === "gateway" ||
    item.group === "local"
  ) {
    return item.group;
  }
  if (item.is_local || item.region === "local") return "local";
  if (item.slug === "openrouter") return "gateway";
  if (
    item.region === "cn" ||
    item.region === "china" ||
    DOMESTIC_SLUGS.has(item.slug) ||
    item.pricing_currency === "CNY"
  ) {
    return "domestic";
  }
  return "global";
}

export function groupGatewayPresets(presets: ReadonlyArray<GatewayPreset>): {
  global: GatewayPreset[];
  domestic: GatewayPreset[];
  gateway: GatewayPreset[];
  local: GatewayPreset[];
} {
  const global: GatewayPreset[] = [];
  const domestic: GatewayPreset[] = [];
  const gateway: GatewayPreset[] = [];
  const local: GatewayPreset[] = [];

  for (const preset of presets) {
    const bucket = resolveCatalogGroup(preset);
    if (bucket === "local") local.push(preset);
    else if (bucket === "domestic") domestic.push(preset);
    else if (bucket === "gateway") gateway.push(preset);
    else global.push(preset);
  }
  return { global, domestic, gateway, local };
}

export const GATEWAY_FROZEN_ERROR_CODES = [
  "INVALID_BASE_URL",
  "INVALID_API",
  "INVALID_MODEL",
  "INVALID_COMPAT",
  "INVALID_REASONING",
  "INVALID_HEADERS",
  "INVALID_PASTE_INPUT",
  "INVALID_FALLBACK_CHAIN",
  "PROVIDER_NOT_FOUND",
  "ALIAS_NOT_FOUND",
  "SETTINGS_CONFLICT",
  "SAVE_VERIFY_FAILED",
  "CREDENTIAL_WRITE_FAILED",
  "PROBE_HTTP",
  "PROBE_REDIRECT",
  "PROBE_FAILED",
  "PROBE_BODY_TOO_LARGE",
  "PROBE_TIMEOUT",
  "DISCOVER_EMPTY",
  "DISCOVER_NOT_JSON",
  "DISCOVER_HTTP",
  "DISCOVER_BODY_TOO_LARGE",
  "AUTH_INVALID",
  "MODEL_NOT_FOUND",
  "QUOTA_EXCEEDED",
  "RATE_LIMITED",
  "SSRF_BLOCKED",
  "PII_BLOCKED",
  "LOCAL_ONLY_VIOLATION",
] as const;

export type GatewayFrozenErrorCode = (typeof GATEWAY_FROZEN_ERROR_CODES)[number];

const FROZEN_ERROR_SET: ReadonlySet<string> = new Set(GATEWAY_FROZEN_ERROR_CODES);

export function isFrozenGatewayErrorCode(
  code: string | undefined | null,
): code is GatewayFrozenErrorCode {
  return typeof code === "string" && FROZEN_ERROR_SET.has(code);
}

export function resolveGatewayErrorMessage(
  err: unknown,
  translate: (key: string, vars?: Record<string, string | number>) => string,
  fallbackMessage: string,
): string {
  if (typeof err === "string") {
    if (isFrozenGatewayErrorCode(err)) {
      return translate(`gateway.err.${err}`);
    }
    return err || fallbackMessage;
  }
  if (err && typeof err === "object") {
    const candidate = err as { code?: string; error_code?: string; message?: string };
    const code = candidate.code || candidate.error_code;
    if (isFrozenGatewayErrorCode(code)) {
      return translate(`gateway.err.${code}`);
    }
    if (typeof candidate.message === "string" && candidate.message.trim()) {
      return candidate.message;
    }
  }
  return fallbackMessage;
}

export interface EndpointPreviewResult {
  method: "POST";
  url: string;
  isLiteral: boolean;
  anthropicTrailingV1Warning: boolean;
}

/**
 * Computes the exact upstream request URL preview for a given protocol and base URL.
 * Supports trailing `#` to disable automatic path suffixing and detects redundant
 * `/v1` suffix on Anthropic endpoints.
 */
export function buildGatewayEndpointPreview(
  protocol: GatewayProtocol | string,
  rawBaseUrl: string,
  model?: string,
): EndpointPreviewResult {
  const trimmed = rawBaseUrl.trim();
  if (!trimmed) {
    return { method: "POST", url: "", isLiteral: false, anthropicTrailingV1Warning: false };
  }

  if (trimmed.endsWith("#")) {
    return {
      method: "POST",
      url: trimmed.slice(0, -1).trim(),
      isLiteral: true,
      anthropicTrailingV1Warning: false,
    };
  }

  const clean = trimmed.replace(/\/+$/, "");
  const proto = String(protocol || "openai").toLowerCase();

  if (proto === "anthropic") {
    const hasTrailingV1 = /\/v1$/i.test(clean);
    const normalized = hasTrailingV1 ? clean.replace(/\/v1$/i, "") : clean;
    return {
      method: "POST",
      url: `${normalized}/v1/messages`,
      isLiteral: false,
      anthropicTrailingV1Warning: hasTrailingV1,
    };
  }

  if (proto === "openai_responses") {
    return {
      method: "POST",
      url: `${clean}/responses`,
      isLiteral: false,
      anthropicTrailingV1Warning: false,
    };
  }

  if (proto === "gemini") {
    const modelId = (model || "").trim() || "{model}";
    const base = /\/v1beta$/i.test(clean) ? clean : `${clean}/v1beta`;
    return {
      method: "POST",
      url: `${base}/models/${modelId}:generateContent`,
      isLiteral: false,
      anthropicTrailingV1Warning: false,
    };
  }

  return {
    method: "POST",
    url: `${clean}/chat/completions`,
    isLiteral: false,
    anthropicTrailingV1Warning: false,
  };
}

/**
 * Returns true when raw input looks like a structured paste (curl, .env, JSON, YAML, multi-key pool)
 * or a complete API key worth sending to POST /api/v1/gateway/providers/parse-paste.
 */
export function shouldCallParsePaste(raw: string): boolean {
  const s = raw.trim();
  if (s.length < 10) return false;
  if (/^curl\s+/i.test(s)) return true;
  if ((s.startsWith("{") && s.endsWith("}")) || s.includes("\n")) return true;
  if (s.includes(",") && s.split(",").filter((p) => p.trim().length >= 8).length >= 2) return true;
  if (/^(export\s+)?[A-Z0-9_]{3,}\s*=/m.test(s)) return true;
  if (/^(base_url|api_key|model|protocol)\s*:/im.test(s)) return true;
  if (s.length >= 16 && !/\s/.test(s)) return true;
  return false;
}

/**
 * Extracts clean API key(s) locally in browser memory when a user pastes curl/.env/JSON/YAML
 * so the backend never needs to echo plaintext secrets back from parse-paste.
 */
export function extractLocalApiKeyFromPaste(raw: string, format?: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  if (format === "api_key" || format === "key_pool") {
    const cleaned = trimmed
      .split(/[\r\n,]+/)
      .map((item) =>
        item
          .trim()
          .replace(/^Bearer\s+/i, "")
          .trim(),
      )
      .filter(Boolean);
    return cleaned.length > 0 ? cleaned.join(",") : null;
  }

  // curl Authorization / x-api-key header
  const authHeaderMatch = trimmed.match(
    /(?:Authorization|x-api-key|api-key)\s*:\s*(?:Bearer\s+)?["']?([A-Za-z0-9._-]{8,})["']?/i,
  );
  if (authHeaderMatch?.[1]) return authHeaderMatch[1];

  // JSON object
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      for (const key of [
        "api_key",
        "apiKey",
        "OPENAI_API_KEY",
        "ANTHROPIC_API_KEY",
        "key",
        "token",
      ]) {
        const v = parsed[key];
        if (typeof v === "string" && v.trim()) {
          return v
            .trim()
            .replace(/^Bearer\s+/i, "")
            .trim();
        }
      }
    } catch {
      // ignore invalid JSON
    }
  }

  // .env / shell export
  const envMatch = trimmed.match(
    /^(?:export\s+)?[A-Z0-9_]*(?:API_KEY|TOKEN|SECRET)\s*=\s*["']?([^"'\r\n#]+)["']?/im,
  );
  if (envMatch?.[1]) return envMatch[1].trim();

  // YAML key
  const yamlMatch = trimmed.match(/^(?:api_key|apiKey|token)\s*:\s*["']?([^"'\r\n#]+)["']?/im);
  if (yamlMatch?.[1]) return yamlMatch[1].trim();

  return null;
}

export interface CompatFlagSpec {
  key: string;
  type: "boolean" | "select";
  options?: ReadonlyArray<string>;
  labelZh: string;
  labelEn: string;
}

export const COMPAT_FLAGS_BY_PROTOCOL: Readonly<Record<string, ReadonlyArray<CompatFlagSpec>>> = {
  openai: [
    {
      key: "supportsStore",
      type: "boolean",
      labelZh: "允许 store 参数",
      labelEn: "Supports store field",
    },
    {
      key: "supportsDeveloperRole",
      type: "boolean",
      labelZh: "支持 developer 角色",
      labelEn: "Supports developer role",
    },
    {
      key: "supportsReasoningEffort",
      type: "boolean",
      labelZh: "支持 reasoning_effort",
      labelEn: "Supports reasoning_effort",
    },
    {
      key: "supportsUsageInStreaming",
      type: "boolean",
      labelZh: "流式返回 usage",
      labelEn: "Stream usage stats",
    },
    {
      key: "maxTokensField",
      type: "select",
      options: ["max_completion_tokens", "max_tokens"],
      labelZh: "Token 上限字段",
      labelEn: "Max tokens field",
    },
    {
      key: "supportsStrictMode",
      type: "boolean",
      labelZh: "严格 Tool Schema",
      labelEn: "Strict tool mode",
    },
    {
      key: "preserveReasoningContent",
      type: "boolean",
      labelZh: "透传 reasoning_content",
      labelEn: "Preserve reasoning_content",
    },
    {
      key: "stripReasoningEffort",
      type: "boolean",
      labelZh: "剥离 reasoning_effort",
      labelEn: "Strip reasoning_effort",
    },
    {
      key: "enableThinkingField",
      type: "boolean",
      labelZh: "启用 enable_thinking",
      labelEn: "Enable thinking field",
    },
    {
      key: "toolStream",
      type: "boolean",
      labelZh: "流式 tool_stream",
      labelEn: "Enable tool_stream",
    },
    {
      key: "requiresToolResultName",
      type: "boolean",
      labelZh: "Tool 结果附带 name",
      labelEn: "Require tool result name",
    },
    {
      key: "requiresAssistantAfterTool",
      type: "boolean",
      labelZh: "Tool 后需 assistant",
      labelEn: "Require assistant after tool",
    },
    {
      key: "requiresThinkingAsText",
      type: "boolean",
      labelZh: "思考块转文本",
      labelEn: "Thinking as text",
    },
    {
      key: "requiresMistralToolIds",
      type: "boolean",
      labelZh: "Mistral Tool ID 格式",
      labelEn: "Mistral tool IDs",
    },
    {
      key: "stripSystemRole",
      type: "boolean",
      labelZh: "剥离 system 角色",
      labelEn: "Strip system role",
    },
    {
      key: "openRouterRouting",
      type: "boolean",
      labelZh: "OpenRouter 路由参数",
      labelEn: "OpenRouter routing",
    },
    {
      key: "vercelGatewayRouting",
      type: "boolean",
      labelZh: "Vercel Gateway 路由",
      labelEn: "Vercel gateway routing",
    },
    {
      key: "thinkingFormat",
      type: "select",
      options: ["openai", "zai", "qwen"],
      labelZh: "思考字段格式",
      labelEn: "Thinking format",
    },
  ],
  openai_responses: [
    {
      key: "supportsStore",
      type: "boolean",
      labelZh: "允许 store 参数",
      labelEn: "Supports store field",
    },
    {
      key: "supportsReasoningEffort",
      type: "boolean",
      labelZh: "支持 reasoning 档位",
      labelEn: "Supports reasoning effort",
    },
    {
      key: "supportsPreviousRespID",
      type: "boolean",
      labelZh: "支持 previous_response_id",
      labelEn: "Supports previous_response_id",
    },
    {
      key: "supportsTruncation",
      type: "boolean",
      labelZh: "支持 truncation 参数",
      labelEn: "Supports truncation",
    },
  ],
  anthropic: [
    {
      key: "supportsPromptCaching",
      type: "boolean",
      labelZh: "启用 Prompt Caching",
      labelEn: "Prompt caching",
    },
    {
      key: "supportsExtendedThinking",
      type: "boolean",
      labelZh: "支持 Extended Thinking",
      labelEn: "Extended thinking",
    },
    {
      key: "supportsInterleavedThink",
      type: "boolean",
      labelZh: "支持交错思考",
      labelEn: "Interleaved thinking",
    },
    {
      key: "supportsTokenEfficient",
      type: "boolean",
      labelZh: "Token-Efficient Tools",
      labelEn: "Token-efficient tools",
    },
    {
      key: "stripThinkingSignature",
      type: "boolean",
      labelZh: "剥离 thinking signature",
      labelEn: "Strip thinking signature",
    },
    {
      key: "cacheControlFormat",
      type: "select",
      options: ["ephemeral", "ephemeral_1h"],
      labelZh: "缓存断点格式",
      labelEn: "Cache control format",
    },
  ],
};

export function sanitizeCompatFlags(
  protocol: GatewayProtocol | string,
  flags: Record<string, unknown> | undefined | null,
): Record<string, unknown> {
  if (!flags || typeof flags !== "object") return {};
  const specs = COMPAT_FLAGS_BY_PROTOCOL[String(protocol).toLowerCase()];
  if (!specs) return {};
  const allowed = new Set(specs.map((s) => s.key));
  if (protocol === "openai") allowed.add("chatTemplateKwargs");
  if (protocol === "anthropic") allowed.add("anthropicBetaHeaders");
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(flags)) {
    if (allowed.has(k) && v !== undefined && v !== "") {
      out[k] = v;
    }
  }
  return out;
}

export type ProviderLogoRenderMode = "mono-mask" | "color-img" | "initial";

export function resolveProviderLogoMode(input: {
  iconPath?: string | null;
  iconTone?: string | null;
  failed?: boolean;
}): ProviderLogoRenderMode {
  const path = (input.iconPath || "").trim();
  if (!path || input.failed) return "initial";
  if (input.iconTone === "mono") return "mono-mask";
  return "color-img";
}

export function extractProviderInitial(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) return "?";
  const first = Array.from(trimmed)[0];
  return first ? first.toUpperCase() : "?";
}
