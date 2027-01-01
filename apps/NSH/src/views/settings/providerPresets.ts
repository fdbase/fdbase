/**
 * Neutral provider presets, Base URL preview & smart-paste normalization,
 * local zero-egress API key protocol sniffing, redacted diagnostics builder,
 * zero-secret template export/import Dry-Run, concurrent speed-test runner,
 * and instance write-permission helpers (ZC-10 / ZC-20 / ZC-28 / ZC-30).
 */
import type { MessageKey } from "../../lib/i18n";
import type {
  ImportConflictStatus,
  ImportMergeAction,
  ModelOverrideConfig,
  ProviderKind,
  ProviderSummary,
  ProviderTestResponse,
} from "../../lib/types";

export interface ProviderPreset {
  id: string;
  labelKey?: MessageKey;
  fallbackLabel: string;
  kind: ProviderKind;
  baseUrl: string;
  defaultModel: string;
  models: string[];
  apiKeyOptional?: boolean;
  apiKeyPlaceholder?: string;
}

/** 100% vendor-neutral quick-fill presets (zero commercial bundling or OAuth lock-in). */
export const PROVIDER_PRESETS: readonly ProviderPreset[] = [
  {
    id: "openai",
    labelKey: "settings.providers.preset.openai",
    fallbackLabel: "OpenAI",
    kind: "openai_compatible",
    baseUrl: "https://api.openai.com/v1",
    defaultModel: "gpt-4.1",
    models: ["gpt-4.1", "gpt-4.1-mini", "o4-mini"],
    apiKeyPlaceholder: "sk-...",
  },
  {
    id: "openai_responses",
    labelKey: "settings.providers.kind.openai_responses",
    fallbackLabel: "OpenAI Responses",
    kind: "openai_responses",
    baseUrl: "https://api.openai.com/v1",
    defaultModel: "gpt-4.1",
    models: ["gpt-4.1", "o3", "o4-mini"],
    apiKeyPlaceholder: "sk-...",
  },
  {
    id: "anthropic",
    labelKey: "settings.providers.preset.anthropic",
    fallbackLabel: "Anthropic",
    kind: "anthropic",
    baseUrl: "https://api.anthropic.com",
    defaultModel: "claude-sonnet-4-20250514",
    models: [
      "claude-sonnet-4-20250514",
      "claude-opus-4-20250514",
      "claude-3-5-haiku-20241022",
    ],
    apiKeyPlaceholder: "sk-ant-...",
  },
  {
    id: "gemini",
    labelKey: "settings.providers.preset.gemini",
    fallbackLabel: "Gemini",
    kind: "gemini",
    baseUrl: "https://generativelanguage.googleapis.com",
    defaultModel: "gemini-2.5-pro",
    models: ["gemini-2.5-pro", "gemini-2.5-flash"],
    apiKeyPlaceholder: "AIza...",
  },
  {
    id: "deepseek",
    labelKey: "settings.providers.preset.deepseek",
    fallbackLabel: "DeepSeek",
    kind: "openai_compatible",
    baseUrl: "https://api.deepseek.com/v1",
    defaultModel: "deepseek-chat",
    models: ["deepseek-chat", "deepseek-reasoner"],
    apiKeyPlaceholder: "sk-...",
  },
  {
    id: "ollama",
    labelKey: "settings.providers.preset.ollama",
    fallbackLabel: "Ollama",
    kind: "ollama",
    baseUrl: "http://127.0.0.1:11434",
    defaultModel: "qwen2.5-coder:14b",
    models: ["qwen2.5-coder:14b", "llama3.3:latest"],
    apiKeyOptional: true,
    apiKeyPlaceholder: "",
  },
  {
    id: "openrouter",
    labelKey: "settings.providers.preset.openrouter",
    fallbackLabel: "OpenRouter",
    kind: "openai_compatible",
    baseUrl: "https://openrouter.ai/api/v1",
    defaultModel: "anthropic/claude-sonnet-4",
    models: ["anthropic/claude-sonnet-4", "openai/gpt-4.1", "google/gemini-2.5-pro"],
    apiKeyPlaceholder: "sk-or-...",
  },
  {
    id: "custom",
    labelKey: "settings.providers.preset.custom",
    fallbackLabel: "Custom",
    kind: "openai_compatible",
    baseUrl: "",
    defaultModel: "",
    models: [],
    apiKeyPlaceholder: "sk-...",
  },
] as const;

export function findProviderPreset(id: string): ProviderPreset | undefined {
  return PROVIDER_PRESETS.find((p) => p.id === id);
}

/**
 * Checks whether a normalized URL path already ends with an explicit API version segment
 * such as `/v1`, `/v1beta`, `/api/paas/v4`, `/api/v3`, or `/compatible-mode/v1`.
 */
export function hasVersionPathSegment(url: string): boolean {
  const withoutQuery = url.split("?")[0].replace(/\/+$/, "");
  return /\/v\d+[a-z0-9_-]*$/i.test(withoutQuery);
}

/**
 * Computes the live effective upstream endpoint URL preview matching `fdbase-core` gateway rules:
 * - Trailing `#` forces the exact literal URL without appending path suffixes.
 * - Non-`/v1` version prefixes (e.g. `/api/paas/v4`, `/api/v3`, `/v1beta`) are preserved (never double-`/v1`).
 * - Existing action suffixes (`/chat/completions`, `/responses`, `/messages`, `/api/chat`) are idempotent.
 */
export function resolveEndpointPreview(
  kind: ProviderKind,
  rawBaseUrl: string,
  model?: string,
): string {
  const trimmed = rawBaseUrl.trim();
  if (!trimmed) return "";
  if (trimmed.endsWith("#")) {
    return trimmed.slice(0, -1).trim();
  }
  const clean = trimmed.split("?")[0].replace(/\/+$/, "");
  const modelToken = (model ?? "").trim() || "{model}";

  switch (kind) {
    case "openai_compatible": {
      if (/\/chat\/completions$/i.test(clean)) return clean;
      return hasVersionPathSegment(clean)
        ? `${clean}/chat/completions`
        : `${clean}/v1/chat/completions`;
    }
    case "openai_responses": {
      if (/\/responses$/i.test(clean)) return clean;
      return hasVersionPathSegment(clean)
        ? `${clean}/responses`
        : `${clean}/v1/responses`;
    }
    case "anthropic": {
      if (/\/messages$/i.test(clean)) return clean;
      return hasVersionPathSegment(clean)
        ? `${clean}/messages`
        : `${clean}/v1/messages`;
    }
    case "gemini": {
      if (/:(stream)?generateContent$/i.test(clean)) return clean;
      return hasVersionPathSegment(clean)
        ? `${clean}/models/${modelToken}:streamGenerateContent`
        : `${clean}/v1beta/models/${modelToken}:streamGenerateContent`;
    }
    case "ollama": {
      if (/\/api\/chat$/i.test(clean)) return clean;
      return `${clean}/api/chat`;
    }
  }
}

export interface SmartUrlPasteResult {
  original: string;
  cleaned: string;
  strippedSuffix: string | null;
  changed: boolean;
  suggestedKind?: ProviderKind;
}

const STRIP_SUFFIX_RULES: readonly {
  regex: RegExp;
  kind?: ProviderKind;
}[] = [
  { regex: /\/chat\/completions$/i, kind: "openai_compatible" },
  { regex: /\/v1\/messages$/i, kind: "anthropic" },
  { regex: /\/messages$/i, kind: "anthropic" },
  { regex: /\/responses$/i, kind: "openai_responses" },
  { regex: /\/api\/chat$/i, kind: "ollama" },
  { regex: /\/models\/[^/]+:(?:stream)?generateContent$/i, kind: "gemini" },
  { regex: /\/models$/i },
];

/**
 * Cleans pasted full endpoint URLs into clean Base URLs while preserving custom version prefixes
 * (e.g. `/api/paas/v4`, `/api/v3`). Strips any `?key=...` query string so keys never persist in URLs.
 */
export function cleanPastedBaseUrl(rawInput: string): SmartUrlPasteResult {
  const original = rawInput.trim();
  if (!original || original.endsWith("#")) {
    return {
      original,
      cleaned: original,
      strippedSuffix: null,
      changed: false,
    };
  }

  let working = original;
  let strippedSuffix: string | null = null;
  let suggestedKind: ProviderKind | undefined;

  const queryIdx = working.indexOf("?");
  if (queryIdx >= 0) {
    working = working.slice(0, queryIdx);
  }
  working = working.replace(/\/+$/, "");

  for (const rule of STRIP_SUFFIX_RULES) {
    const match = rule.regex.exec(working);
    if (match) {
      strippedSuffix = match[0];
      working = working.slice(0, match.index).replace(/\/+$/, "");
      if (rule.kind) suggestedKind = rule.kind;
      break;
    }
  }

  if (!suggestedKind) {
    const lower = working.toLowerCase();
    if (lower.includes("api.anthropic.com")) suggestedKind = "anthropic";
    else if (lower.includes("generativelanguage.googleapis.com")) suggestedKind = "gemini";
    else if (lower.includes(":11434")) suggestedKind = "ollama";
  }

  return {
    original,
    cleaned: working,
    strippedSuffix,
    changed: working !== original && working.length > 0,
    suggestedKind,
  };
}

export interface ApiKeySniffResult {
  sanitized: string;
  wasCleaned: boolean;
  detectedPresetId?: string;
  detectedPresetName?: string;
  suggestedKind?: ProviderKind;
  kindMismatch: boolean;
}

/**
 * Strictly local (zero network egress) API key sanitizer and protocol prefix sniffer.
 * Cleans `Bearer ` prefixes, surrounding quotes, whitespace/newlines, and `ENV_VAR=` assignments.
 */
export function analyzeApiKeyInput(raw: string, currentKind: ProviderKind): ApiKeySniffResult {
  let sanitized = raw.replace(/[\r\n\t]+/g, "").trim();

  let envHint: string | null = null;
  const envAssign = /^([A-Z][A-Z0-9_]{2,})\s*=\s*(.+)$/.exec(sanitized);
  if (envAssign) {
    envHint = envAssign[1].toUpperCase();
    sanitized = envAssign[2].trim();
  }

  sanitized = sanitized.replace(/^Bearer\s+/i, "").trim();
  if (
    (sanitized.startsWith("\"") && sanitized.endsWith("\"")) ||
    (sanitized.startsWith("'") && sanitized.endsWith("'"))
  ) {
    sanitized = sanitized.slice(1, -1).trim();
  }

  let detectedPresetId: string | undefined;
  let detectedPresetName: string | undefined;
  let suggestedKind: ProviderKind | undefined;

  if (sanitized.startsWith("sk-ant-")) {
    detectedPresetId = "anthropic";
    detectedPresetName = "Anthropic";
    suggestedKind = "anthropic";
  } else if (sanitized.startsWith("AIza")) {
    detectedPresetId = "gemini";
    detectedPresetName = "Gemini";
    suggestedKind = "gemini";
  } else if (sanitized.startsWith("sk-or-")) {
    detectedPresetId = "openrouter";
    detectedPresetName = "OpenRouter";
    suggestedKind = "openai_compatible";
  } else if (envHint) {
    if (envHint.includes("ANTHROPIC")) {
      detectedPresetId = "anthropic";
      detectedPresetName = "Anthropic";
      suggestedKind = "anthropic";
    } else if (envHint.includes("GEMINI") || envHint.includes("GOOGLE")) {
      detectedPresetId = "gemini";
      detectedPresetName = "Gemini";
      suggestedKind = "gemini";
    } else if (envHint.includes("DEEPSEEK")) {
      detectedPresetId = "deepseek";
      detectedPresetName = "DeepSeek";
      suggestedKind = "openai_compatible";
    } else if (envHint.includes("OPENROUTER")) {
      detectedPresetId = "openrouter";
      detectedPresetName = "OpenRouter";
      suggestedKind = "openai_compatible";
    } else if (envHint.includes("OPENAI")) {
      detectedPresetId = "openai";
      detectedPresetName = "OpenAI";
      suggestedKind = "openai_compatible";
    }
  }

  return {
    sanitized,
    wasCleaned: sanitized !== raw,
    detectedPresetId,
    detectedPresetName,
    suggestedKind,
    kindMismatch: Boolean(suggestedKind && suggestedKind !== currentKind),
  };
}

export const BLOCKED_SENSITIVE_HEADERS = new Set([
  "host",
  "authorization",
  "x-api-key",
  "x-goog-api-key",
  "proxy-authorization",
  "cookie",
]);

export interface JsonValidationResult<T> {
  ok: boolean;
  value?: T;
  errorCode?: "invalid_json" | "sensitive_header";
  blockedHeader?: string;
}

export function validateExtraHeadersJson(
  raw: string,
): JsonValidationResult<Record<string, string>> {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, value: {} };
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, errorCode: "invalid_json" };
    }
    const result: Record<string, string> = {};
    for (const [key, val] of Object.entries(parsed as Record<string, unknown>)) {
      const cleanKey = key.trim();
      if (!cleanKey) continue;
      if (BLOCKED_SENSITIVE_HEADERS.has(cleanKey.toLowerCase())) {
        return { ok: false, errorCode: "sensitive_header", blockedHeader: cleanKey };
      }
      result[cleanKey] = String(val ?? "");
    }
    return { ok: true, value: result };
  } catch {
    return { ok: false, errorCode: "invalid_json" };
  }
}

export function validateExtraBodyJson(
  raw: string,
): JsonValidationResult<Record<string, unknown>> {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, value: {} };
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, errorCode: "invalid_json" };
    }
    return { ok: true, value: parsed as Record<string, unknown> };
  } catch {
    return { ok: false, errorCode: "invalid_json" };
  }
}

/** Scrubs any accidental secret tokens, Bearer values, or query keys from diagnostic text. */
export function scrubSecretsFromText(input: string): string {
  return input
    .replace(/Bearer\s+[A-Za-z0-9._\-+/=]{6,}/gi, "Bearer [REDACTED]")
    .replace(/\b(sk-ant-[A-Za-z0-9_\-]{6,}|sk-or-[A-Za-z0-9_\-]{6,}|sk-[A-Za-z0-9_\-]{10,}|AIza[0-9A-Za-z_\-]{10,})\b/g, "[REDACTED_KEY]")
    .replace(/([?&](?:key|api_key|token|access_token)=)[^&\s]+/gi, "$1[REDACTED]")
    .replace(/((?:authorization|x-api-key|x-goog-api-key)\s*[:=]\s*)[^\s,;]+/gi, "$1[REDACTED]");
}

/** Builds a safe, redacted diagnostic report for clipboard copying (zero secret leakage). */
export function buildRedactedDiagnostics(
  provider: Pick<ProviderSummary, "name" | "kind" | "base_url" | "default_model">,
  result: ProviderTestResponse,
): string {
  const cleanResolvedUrl = scrubSecretsFromText(
    (result.resolved_url || resolveEndpointPreview(provider.kind, provider.base_url, provider.default_model)).split("?")[0],
  );
  const payload = {
    provider: provider.name,
    kind: provider.kind,
    tested_model: result.tested_model ?? provider.default_model,
    probe_mode: result.probe_mode ?? "inference",
    ok: result.ok,
    http_status: result.http_status ?? null,
    error_code: result.error_code ?? null,
    ttft_ms: result.ttft_ms ?? null,
    latency_ms: result.latency_ms,
    upstream_request_id: result.upstream_request_id ?? null,
    resolved_url: cleanResolvedUrl,
    message: scrubSecretsFromText(result.message ?? ""),
    remediation: result.remediation ? scrubSecretsFromText(result.remediation) : null,
  };
  return JSON.stringify(payload, null, 2);
}

/* ── Zero-Secret Config Template Export & Dry-Run Import (ZC-28) ─────── */

export const CONFIG_TEMPLATE_SCHEMA = "fdbase-config-template.v1";

export interface ZeroSecretProviderTemplateItem {
  name: string;
  kind: ProviderKind;
  base_url: string;
  default_model: string;
  models: string[];
  is_default: boolean;
  enabled: boolean;
  extra_headers?: Record<string, string>;
  extra_body?: Record<string, unknown>;
  model_overrides?: Record<string, ModelOverrideConfig>;
  sort_order?: number;
  api_key: { $secret_required: true };
}

export interface ZeroSecretConfigTemplate {
  schema: typeof CONFIG_TEMPLATE_SCHEMA;
  exported_at: string;
  providers: ZeroSecretProviderTemplateItem[];
}

export interface TemplateImportPreviewItem {
  index: number;
  item: ZeroSecretProviderTemplateItem;
  conflictStatus: ImportConflictStatus;
  existingProviderId?: string;
  conflictReason?: string;
  action: ImportMergeAction;
}

/** Exports providers as a portable zero-secret JSON template (never contains keys or org UUIDs). */
export function exportZeroSecretTemplate(providers: ProviderSummary[]): string {
  const sanitizedProviders: ZeroSecretProviderTemplateItem[] = providers.map((p) => {
    const safeHeaders: Record<string, string> = {};
    for (const [k, v] of Object.entries(p.extra_headers ?? {})) {
      if (!BLOCKED_SENSITIVE_HEADERS.has(k.toLowerCase())) {
        safeHeaders[k] = v;
      }
    }
    return {
      name: p.name,
      kind: p.kind,
      base_url: p.base_url.split("?")[0],
      default_model: p.default_model,
      models: [...(p.models ?? [])],
      is_default: Boolean(p.is_default),
      enabled: Boolean(p.enabled),
      ...(Object.keys(safeHeaders).length > 0 ? { extra_headers: safeHeaders } : {}),
      ...(p.extra_body && Object.keys(p.extra_body).length > 0 ? { extra_body: p.extra_body } : {}),
      ...(p.model_overrides && Object.keys(p.model_overrides).length > 0
        ? { model_overrides: p.model_overrides }
        : {}),
      ...(typeof p.sort_order === "number" ? { sort_order: p.sort_order } : {}),
      api_key: { $secret_required: true },
    };
  });

  const payload: ZeroSecretConfigTemplate = {
    schema: CONFIG_TEMPLATE_SCHEMA,
    exported_at: new Date().toISOString(),
    providers: sanitizedProviders,
  };
  return JSON.stringify(payload, null, 2);
}

const VALID_PROVIDER_KINDS = new Set<ProviderKind>([
  "openai_compatible",
  "openai_responses",
  "anthropic",
  "ollama",
  "gemini",
]);

/** Parses a zero-secret template JSON and computes Dry-Run conflict items (defaults conflict to `"skip"`). */
export function parseZeroSecretTemplate(
  rawJson: string,
  existingProviders: ProviderSummary[],
): { ok: true; items: TemplateImportPreviewItem[] } | { ok: false; error: string } {
  try {
    const parsed = JSON.parse(rawJson) as Partial<ZeroSecretConfigTemplate>;
    if (!parsed || !Array.isArray(parsed.providers)) {
      return { ok: false, error: "Invalid template format" };
    }
    const items: TemplateImportPreviewItem[] = [];
    for (let i = 0; i < parsed.providers.length; i += 1) {
      const raw = parsed.providers[i] as Partial<ZeroSecretProviderTemplateItem> | null;
      if (!raw || typeof raw.name !== "string" || !raw.name.trim()) continue;
      const kind: ProviderKind =
        raw.kind && VALID_PROVIDER_KINDS.has(raw.kind) ? raw.kind : "openai_compatible";
      const baseUrl = typeof raw.base_url === "string" ? raw.base_url.trim().split("?")[0] : "";
      const name = raw.name.trim();
      const matched = existingProviders.find(
        (ex) =>
          ex.name.toLowerCase() === name.toLowerCase() ||
          (baseUrl &&
            ex.base_url.replace(/\/+$/, "").toLowerCase() === baseUrl.replace(/\/+$/, "").toLowerCase() &&
            ex.kind === kind),
      );
      const conflictStatus: ImportConflictStatus = matched ? "conflict" : "new";
      items.push({
        index: i,
        item: {
          name,
          kind,
          base_url: baseUrl,
          default_model: typeof raw.default_model === "string" ? raw.default_model.trim() : "",
          models: Array.isArray(raw.models)
            ? raw.models.map((m) => String(m).trim()).filter(Boolean)
            : [],
          is_default: Boolean(raw.is_default),
          enabled: raw.enabled !== false,
          extra_headers:
            raw.extra_headers && typeof raw.extra_headers === "object" ? raw.extra_headers : undefined,
          extra_body:
            raw.extra_body && typeof raw.extra_body === "object" ? raw.extra_body : undefined,
          model_overrides:
            raw.model_overrides && typeof raw.model_overrides === "object"
              ? raw.model_overrides
              : undefined,
          sort_order: typeof raw.sort_order === "number" ? raw.sort_order : undefined,
          api_key: { $secret_required: true },
        },
        conflictStatus,
        existingProviderId: matched?.id,
        conflictReason: matched ? matched.name : undefined,
        action: matched ? "skip" : "create",
      });
    }
    return { ok: true, items };
  } catch {
    return { ok: false, error: "Invalid JSON" };
  }
}

/** Runs async probe tasks with a bounded concurrency limit (default 3) and `AbortSignal` support. */
export async function runConcurrentProbes<TItem, TResult>(
  items: readonly TItem[],
  concurrency: number,
  worker: (item: TItem, signal: AbortSignal) => Promise<TResult>,
  signal: AbortSignal,
  onItemSettled?: (item: TItem, result: TResult) => void,
): Promise<Map<TItem, TResult>> {
  const results = new Map<TItem, TResult>();
  if (items.length === 0 || signal.aborted) return results;

  const limit = Math.max(1, Math.min(concurrency, items.length));
  let cursor = 0;

  const runNext = async () => {
    while (!signal.aborted && cursor < items.length) {
      const idx = cursor;
      cursor += 1;
      const item = items[idx];
      try {
        const res = await worker(item, signal);
        if (signal.aborted) return;
        results.set(item, res);
        onItemSettled?.(item, res);
      } catch {
        // Worker handles its own error mapping; abort silently stops the loop
        if (signal.aborted) return;
      }
    }
  };

  await Promise.all(Array.from({ length: limit }, () => runNext()));
  return results;
}

/** Determines whether the current user can mutate instance-scoped PG17 settings (`ZC-30`). */
export function isOrgAdminRole(role?: string | null, isLocalServer?: boolean): boolean {
  if (isLocalServer) return true;
  const normalized = (role ?? "").trim().toLowerCase();
  if (!normalized) return true;
  return (
    normalized === "owner" ||
    normalized === "admin" ||
    normalized === "org_admin" ||
    normalized === "orgadmin" ||
    normalized === "superadmin"
  );
}

/** Parses comma or newline separated model list into deduplicated trimmed IDs. */
export function parseModelListInput(raw: string, defaultModel?: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const push = (val: string) => {
    const clean = val.trim();
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    out.push(clean);
  };
  if (defaultModel) push(defaultModel);
  for (const part of raw.split(/[\n,]+/)) {
    push(part);
  }
  return out;
}
