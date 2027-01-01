import { type AiProviderKind, normalizeProviderBaseUrl } from "./aiPresets";

export type ProviderFormValidationError = "nameRequired" | "urlInvalid" | "modelRequired";

export function validateProviderForm(input: {
  name: string;
  baseUrl: string;
  defaultModel: string;
}): { valid: true } | { valid: false; error: ProviderFormValidationError } {
  if (!input.name.trim()) {
    return { valid: false, error: "nameRequired" };
  }

  const trimmedUrl = input.baseUrl.trim();
  if (!/^https?:\/\//i.test(trimmedUrl)) {
    return { valid: false, error: "urlInvalid" };
  }
  try {
    const parsed = new URL(trimmedUrl);
    if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || !parsed.hostname) {
      return { valid: false, error: "urlInvalid" };
    }
  } catch {
    return { valid: false, error: "urlInvalid" };
  }

  if (!input.defaultModel.trim()) {
    return { valid: false, error: "modelRequired" };
  }

  return { valid: true };
}

function stripV1Suffix(normalizedUrl: string): string {
  return normalizedUrl.replace(/\/v1$/i, "");
}

export function isLocalServerConfigured(
  serverBaseUrl: string,
  existingBaseUrls: string[],
): boolean {
  const normalizedTarget = normalizeProviderBaseUrl(serverBaseUrl);
  if (!normalizedTarget) return false;
  const targetComparable = stripV1Suffix(normalizedTarget);

  return existingBaseUrls.some((existing) => {
    const normalizedExisting = normalizeProviderBaseUrl(existing);
    if (!normalizedExisting) return false;
    return stripV1Suffix(normalizedExisting) === targetComparable;
  });
}

function formatLocalEngineName(engine: string, isOllama: boolean): string {
  const trimmed = engine.trim();
  const lower = trimmed.toLowerCase();
  if (lower === "ollama") return "Ollama";
  if (lower === "lmstudio" || lower === "lm_studio" || lower === "lm-studio") return "LM Studio";
  if (lower === "vllm") return "vLLM";
  if (lower === "llamacpp" || lower === "llama_cpp" || lower === "llama.cpp") return "llama.cpp";
  if (lower === "mlx" || lower === "mlx_lm" || lower === "mlx-lm") return "MLX";
  if (trimmed) return trimmed;
  return isOllama ? "Ollama" : "Local AI";
}

function ensureLocalEndpointBaseUrl(rawUrl: string, kind: AiProviderKind): string {
  const fallback = kind === "ollama" ? "http://127.0.0.1:11434" : "http://127.0.0.1:1234/v1";
  const trimmed = rawUrl.trim().replace(/\/+$/, "");
  if (!trimmed) return fallback;

  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
  try {
    const parsed = new URL(withScheme);
    if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || !parsed.hostname) {
      return fallback;
    }
    const cleanPath = parsed.pathname.replace(/\/+$/, "");
    if (kind === "openai_compatible" && !cleanPath) {
      return `${parsed.origin}/v1`;
    }
    return `${parsed.origin}${cleanPath}${parsed.search}`;
  } catch {
    return fallback;
  }
}

export function buildLocalEngineProviderPayload(server: {
  engine: string;
  base_url: string;
  protocol: string;
  models: string[];
}): {
  name: string;
  kind: AiProviderKind;
  base_url: string;
  default_model: string;
  models: string[];
  enabled: boolean;
} {
  const normalizedProtocol = server.protocol.trim().toLowerCase();
  const normalizedEngine = server.engine.trim().toLowerCase();
  const isOllama =
    normalizedProtocol === "ollama" ||
    (normalizedProtocol === "" && normalizedEngine.includes("ollama"));
  const kind: AiProviderKind = isOllama ? "ollama" : "openai_compatible";

  const cleanedModels: string[] = [];
  const seen = new Set<string>();
  for (const model of server.models) {
    const item = model.trim();
    if (!item || seen.has(item)) continue;
    seen.add(item);
    cleanedModels.push(item);
  }

  const fallbackModel = isOllama ? "qwen2.5:14b" : "local-model";
  const defaultModel = cleanedModels[0] ?? fallbackModel;
  const models = cleanedModels.length > 0 ? cleanedModels : [defaultModel];

  return {
    name: formatLocalEngineName(server.engine, isOllama),
    kind,
    base_url: ensureLocalEndpointBaseUrl(server.base_url, kind),
    default_model: defaultModel,
    models,
    enabled: true,
  };
}

export function formatCompactTokenCount(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return "0";
  if (value >= 1_000_000) {
    return `${(value / 1_000_000).toFixed(1)}M`;
  }
  if (value >= 1_000) {
    return `${(value / 1_000).toFixed(1)}K`;
  }
  return String(Math.round(value));
}

export function formatLatencyMs(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms) || ms < 0) return "—";
  if (ms >= 1_000) {
    return `${(ms / 1_000).toFixed(1)} s`;
  }
  return `${Math.round(ms)} ms`;
}

export function formatByteSize(bytes: number | null | undefined): string {
  if (bytes == null || !Number.isFinite(bytes) || bytes < 0) return "—";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let unitIndex = 0;

  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }

  if (unitIndex === 0) {
    return `${Math.round(value)} B`;
  }
  if (unitIndex >= 3 || value < 10) {
    return `${value.toFixed(1)} ${units[unitIndex]}`;
  }
  return `${Math.round(value)} ${units[unitIndex]}`;
}

export interface ComputedUsageRow {
  model: string;
  requests: number;
  prompt_tokens: number;
  completion_tokens: number;
  totalTokens: number;
  sharePct: number;
}

export function computeUsageBreakdown<
  T extends {
    model: string;
    requests: number;
    prompt_tokens: number;
    completion_tokens: number;
  },
>(rows: T[]): ComputedUsageRow[] {
  const prepared = rows.map((row) => {
    const requests = Number.isFinite(row.requests) && row.requests > 0 ? row.requests : 0;
    const promptTokens =
      Number.isFinite(row.prompt_tokens) && row.prompt_tokens > 0 ? row.prompt_tokens : 0;
    const completionTokens =
      Number.isFinite(row.completion_tokens) && row.completion_tokens > 0
        ? row.completion_tokens
        : 0;
    return {
      model: row.model,
      requests,
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      totalTokens: promptTokens + completionTokens,
    };
  });

  const grandTotal = prepared.reduce((sum, item) => sum + item.totalTokens, 0);

  prepared.sort((a, b) => {
    if (b.totalTokens !== a.totalTokens) return b.totalTokens - a.totalTokens;
    if (b.requests !== a.requests) return b.requests - a.requests;
    return a.model.localeCompare(b.model);
  });

  return prepared.map((item) => ({
    ...item,
    sharePct: grandTotal > 0 ? Math.round((item.totalTokens / grandTotal) * 1000) / 10 : 0,
  }));
}

export function reorderFallbackProfiles<T extends { id: string; priority: number }>(
  profiles: T[],
  id: string,
  direction: "up" | "down",
): T[] {
  const ordered = [...profiles].sort((a, b) => a.priority - b.priority);
  const currentIndex = ordered.findIndex((item) => item.id === id);
  const targetIndex = direction === "up" ? currentIndex - 1 : currentIndex + 1;

  if (currentIndex !== -1 && targetIndex >= 0 && targetIndex < ordered.length) {
    const temp = ordered[currentIndex];
    ordered[currentIndex] = ordered[targetIndex];
    ordered[targetIndex] = temp;
  }

  return ordered.map((item, idx) => ({
    ...item,
    priority: idx + 1,
  }));
}
