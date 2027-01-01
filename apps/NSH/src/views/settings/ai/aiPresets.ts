export type AiProviderKind =
  | "openai_compatible"
  | "openai_responses"
  | "anthropic"
  | "gemini"
  | "ollama";

export type PresetRegion = "global" | "cn" | "local";

export interface AiProviderPreset {
  id: string;
  name: string;
  kind: AiProviderKind;
  region: PresetRegion;
  baseUrl: string;
  defaultModel: string;
  suggestedModels: string[];
  requiresApiKey: boolean;
}

export const AI_PROVIDER_PRESETS: AiProviderPreset[] = [
  {
    id: "deepseek",
    name: "DeepSeek",
    kind: "openai_compatible",
    region: "cn",
    baseUrl: "https://api.deepseek.com/v1",
    defaultModel: "deepseek-chat",
    suggestedModels: ["deepseek-chat", "deepseek-reasoner"],
    requiresApiKey: true,
  },
  {
    id: "openai",
    name: "OpenAI",
    kind: "openai_compatible",
    region: "global",
    baseUrl: "https://api.openai.com/v1",
    defaultModel: "gpt-4.1",
    suggestedModels: ["gpt-4.1", "gpt-4.1-mini", "o4-mini"],
    requiresApiKey: true,
  },
  {
    id: "anthropic",
    name: "Anthropic",
    kind: "anthropic",
    region: "global",
    baseUrl: "https://api.anthropic.com",
    defaultModel: "claude-sonnet-4-20250514",
    suggestedModels: [
      "claude-sonnet-4-20250514",
      "claude-opus-4-20250514",
      "claude-3-5-haiku-20241022",
    ],
    requiresApiKey: true,
  },
  {
    id: "gemini",
    name: "Google Gemini",
    kind: "gemini",
    region: "global",
    baseUrl: "https://generativelanguage.googleapis.com",
    defaultModel: "gemini-2.5-pro",
    suggestedModels: ["gemini-2.5-pro", "gemini-2.5-flash"],
    requiresApiKey: true,
  },
  {
    id: "openrouter",
    name: "OpenRouter",
    kind: "openai_compatible",
    region: "global",
    baseUrl: "https://openrouter.ai/api/v1",
    defaultModel: "anthropic/claude-sonnet-4",
    suggestedModels: [
      "anthropic/claude-sonnet-4",
      "openai/gpt-4.1",
      "deepseek/deepseek-r1",
    ],
    requiresApiKey: true,
  },
  {
    id: "siliconflow",
    name: "SiliconFlow",
    kind: "openai_compatible",
    region: "cn",
    baseUrl: "https://api.siliconflow.cn/v1",
    defaultModel: "deepseek-ai/DeepSeek-V3",
    suggestedModels: [
      "deepseek-ai/DeepSeek-V3",
      "deepseek-ai/DeepSeek-R1",
      "Qwen/Qwen2.5-72B-Instruct",
    ],
    requiresApiKey: true,
  },
  {
    id: "zhipu",
    name: "智谱 GLM",
    kind: "openai_compatible",
    region: "cn",
    baseUrl: "https://open.bigmodel.cn/api/paas/v4",
    defaultModel: "glm-4-plus",
    suggestedModels: ["glm-4-plus", "glm-z1-air"],
    requiresApiKey: true,
  },
  {
    id: "moonshot",
    name: "Kimi",
    kind: "openai_compatible",
    region: "cn",
    baseUrl: "https://api.moonshot.cn/v1",
    defaultModel: "moonshot-v1-128k",
    suggestedModels: ["moonshot-v1-128k", "kimi-thinking-preview"],
    requiresApiKey: true,
  },
  {
    id: "dashscope",
    name: "阿里云百炼",
    kind: "openai_compatible",
    region: "cn",
    baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    defaultModel: "qwen-plus",
    suggestedModels: ["qwen-plus", "qwq-plus", "qwen-max"],
    requiresApiKey: true,
  },
  {
    id: "ollama",
    name: "Ollama",
    kind: "ollama",
    region: "local",
    baseUrl: "http://127.0.0.1:11434",
    defaultModel: "qwen2.5:14b",
    suggestedModels: ["qwen2.5:14b", "deepseek-r1:14b", "llama3.2"],
    requiresApiKey: false,
  },
  {
    id: "lmstudio",
    name: "LM Studio",
    kind: "openai_compatible",
    region: "local",
    baseUrl: "http://127.0.0.1:1234/v1",
    defaultModel: "local-model",
    suggestedModels: ["local-model"],
    requiresApiKey: false,
  },
];

export function getProviderPreset(id: string): AiProviderPreset | undefined {
  const key = id.trim().toLowerCase();
  if (!key) return undefined;
  return AI_PROVIDER_PRESETS.find((preset) => preset.id === key);
}

export function defaultBaseUrlForKind(kind: AiProviderKind): string {
  switch (kind) {
    case "anthropic":
      return "https://api.anthropic.com";
    case "gemini":
      return "https://generativelanguage.googleapis.com";
    case "ollama":
      return "http://127.0.0.1:11434";
    case "openai_compatible":
    case "openai_responses":
      return "https://api.openai.com/v1";
  }
}

export function defaultModelPlaceholderForKind(kind: AiProviderKind): string {
  switch (kind) {
    case "anthropic":
      return "claude-sonnet-4-20250514";
    case "gemini":
      return "gemini-2.5-pro";
    case "ollama":
      return "qwen2.5:14b";
    case "openai_compatible":
    case "openai_responses":
      return "gpt-4.1";
  }
}

function normalizeLoopbackHost(hostname: string): string {
  const lower = hostname.toLowerCase();
  if (lower === "localhost" || lower === "::1" || lower === "[::1]" || lower === "0.0.0.0") {
    return "127.0.0.1";
  }
  return lower;
}

export function normalizeProviderBaseUrl(url: string): string {
  const trimmed = url.trim();
  if (!trimmed) return "";

  try {
    const parsed = new URL(trimmed);
    const protocol = parsed.protocol.toLowerCase();
    const hostname = normalizeLoopbackHost(parsed.hostname);
    const port = parsed.port ? `:${parsed.port}` : "";
    const pathname = parsed.pathname.replace(/\/+$/, "");
    const search = parsed.search || "";
    return `${protocol}//${hostname}${port}${pathname}${search}`;
  } catch {
    const stripped = trimmed.replace(/\/+$/, "");
    const match = stripped.match(/^([a-z][a-z0-9+.-]*:\/\/)(\[::1\]|[^/?#:]+)(:\d+)?(.*)$/i);
    if (!match) return stripped;
    const protocol = match[1].toLowerCase();
    const hostname = normalizeLoopbackHost(match[2]);
    const port = match[3] ?? "";
    const rest = match[4] ?? "";
    return `${protocol}${hostname}${port}${rest}`;
  }
}

export function parseModelListInput(raw: string, defaultModel: string): string[] {
  const models: string[] = [];
  const seen = new Set<string>();

  const cleanDefault = defaultModel.trim();
  if (cleanDefault) {
    seen.add(cleanDefault);
    models.push(cleanDefault);
  }

  for (const token of raw.split(/[,，\r\n]+/)) {
    const item = token.trim();
    if (!item || seen.has(item)) continue;
    seen.add(item);
    models.push(item);
  }

  return models;
}
