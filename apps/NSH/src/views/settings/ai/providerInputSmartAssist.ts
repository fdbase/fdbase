/**
 * providerInputSmartAssist — ZC-10 zero-egress smart paste & diagnostic redaction helpers:
 * - Auto-strips trailing action paths (`/chat/completions`, `/messages`, `/models`, `/responses`, etc.)
 *   while preserving the original URL for one-click restore ("还原原址")
 * - Local API key sanitization (strips `Bearer `, quotes, newlines) + prefix sniff for protocol mismatch
 * - Live assembled endpoint preview
 * - Redacted probe diagnostic builder guaranteed never to leak keys or Authorization headers
 */
import type { ProviderKind, ProviderSummary, ProviderTestResponse } from "../../../lib/types";

export interface SmartUrlAssistResult {
  originalUrl: string;
  cleanedUrl: string;
  wasModified: boolean;
  strippedSuffix: string | null;
  suggestedKind: ProviderKind | null;
  previewEndpoint: string;
}

const TRAILING_ACTION_PATTERNS: readonly {
  regex: RegExp;
  suggestedKind: ProviderKind | null;
}[] = [
  { regex: /\/chat\/completions$/i, suggestedKind: "openai_compatible" },
  { regex: /\/completions$/i, suggestedKind: "openai_compatible" },
  { regex: /\/responses$/i, suggestedKind: "openai_compatible" },
  { regex: /\/embeddings$/i, suggestedKind: "openai_compatible" },
  { regex: /\/v1\/messages$/i, suggestedKind: "anthropic" },
  { regex: /\/messages$/i, suggestedKind: "anthropic" },
  { regex: /\/models\/[^/]+:streamGenerateContent$/i, suggestedKind: "gemini" },
  { regex: /\/models\/[^/]+:generateContent$/i, suggestedKind: "gemini" },
  { regex: /\/v1beta\/models$/i, suggestedKind: "gemini" },
  { regex: /\/models$/i, suggestedKind: null },
  { regex: /\/api\/chat$/i, suggestedKind: "ollama" },
  { regex: /\/api\/generate$/i, suggestedKind: "ollama" },
  { regex: /\/api\/tags$/i, suggestedKind: "ollama" },
];

export function buildEndpointPreview(baseUrl: string, kind: ProviderKind): string {
  const clean = baseUrl.trim().replace(/\/+$/, "");
  if (!clean) return "";
  switch (kind) {
    case "anthropic":
      return clean.endsWith("/v1") ? `${clean}/messages` : `${clean}/v1/messages`;
    case "gemini":
      return clean.includes("/v1beta")
        ? `${clean}/models/{model}:generateContent`
        : `${clean}/v1beta/models/{model}:generateContent`;
    case "ollama":
      return `${clean}/api/chat`;
    case "openai_compatible":
      return `${clean}/chat/completions`;
  }
}

export function smartAssistBaseUrl(
  rawInput: string,
  currentKind: ProviderKind = "openai_compatible",
): SmartUrlAssistResult {
  const originalUrl = rawInput.trim();
  if (!originalUrl) {
    return {
      originalUrl: "",
      cleanedUrl: "",
      wasModified: false,
      strippedSuffix: null,
      suggestedKind: null,
      previewEndpoint: "",
    };
  }

  // Strip query string/hash on pasted endpoint URLs if action suffix matches
  let working = originalUrl;
  try {
    const parsed = new URL(originalUrl);
    const pathname = parsed.pathname.replace(/\/+$/, "");
    for (const rule of TRAILING_ACTION_PATTERNS) {
      const match = pathname.match(rule.regex);
      if (match) {
        const strippedSuffix = match[0];
        const nextPath = pathname.slice(0, pathname.length - strippedSuffix.length).replace(/\/+$/, "");
        const cleanedUrl = `${parsed.origin}${nextPath}`;
        const effectiveKind = rule.suggestedKind ?? currentKind;
        return {
          originalUrl,
          cleanedUrl,
          wasModified: cleanedUrl !== originalUrl,
          strippedSuffix,
          suggestedKind: rule.suggestedKind,
          previewEndpoint: buildEndpointPreview(cleanedUrl, effectiveKind),
        };
      }
    }
    working = `${parsed.origin}${pathname}`;
  } catch {
    working = originalUrl.replace(/\/+$/, "");
  }

  return {
    originalUrl,
    cleanedUrl: working,
    wasModified: false,
    strippedSuffix: null,
    suggestedKind: null,
    previewEndpoint: buildEndpointPreview(working, currentKind),
  };
}

export interface SmartKeyAssistResult {
  cleanedKey: string;
  wasSanitized: boolean;
  detectedKind: ProviderKind | null;
  mismatchWarning: boolean;
}

export function smartAssistApiKey(
  rawInput: string,
  currentKind: ProviderKind,
): SmartKeyAssistResult {
  let cleaned = rawInput.replace(/[\r\n\t]+/g, "").trim();
  // Strip surrounding quotes if pasted from .env / JSON
  if (
    (cleaned.startsWith('"') && cleaned.endsWith('"')) ||
    (cleaned.startsWith("'") && cleaned.endsWith("'"))
  ) {
    cleaned = cleaned.slice(1, -1).trim();
  }
  // Strip leading "Authorization: Bearer " or "Bearer "
  cleaned = cleaned.replace(/^(?:authorization\s*:\s*)?bearer\s+/i, "").trim();

  const wasSanitized = cleaned !== rawInput;

  let detectedKind: ProviderKind | null = null;
  if (/^sk-ant-/i.test(cleaned)) {
    detectedKind = "anthropic";
  } else if (/^AIza[0-9A-Za-z_-]{10,}/.test(cleaned)) {
    detectedKind = "gemini";
  } else if (/^sk-(?:proj-|or-|live-)?[0-9A-Za-z_-]{10,}/.test(cleaned)) {
    detectedKind = "openai_compatible";
  }

  const mismatchWarning =
    detectedKind !== null &&
    currentKind !== "ollama" &&
    detectedKind !== currentKind;

  return {
    cleanedKey: cleaned,
    wasSanitized,
    detectedKind,
    mismatchWarning,
  };
}

const SECRET_PATTERNS: readonly RegExp[] = [
  /(authorization\s*[:=]\s*)(?:bearer\s+)?[^\s"',;}\]]+/gi,
  /(x-api-key\s*[:=]\s*)[^\s"',;}\]]+/gi,
  /(x-goog-api-key\s*[:=]\s*)[^\s"',;}\]]+/gi,
  /(api[_-]?key\s*[:=]\s*)[^\s"',;}\]]+/gi,
  /\bBearer\s+[A-Za-z0-9._~+/-]{8,}=*/gi,
  /\bsk-ant-[A-Za-z0-9_-]{6,}/gi,
  /\bsk-(?:proj-|or-)?[A-Za-z0-9_-]{8,}/gi,
  /\bAIza[0-9A-Za-z_-]{16,}/g,
  /\bfdb_[A-Za-z0-9_-]{8,}/g,
];

export function redactDiagnosticText(
  input: string,
  explicitSecrets: readonly string[] = [],
): string {
  let out = input;
  for (const secret of explicitSecrets) {
    const trimmed = secret.trim();
    if (trimmed.length >= 4) {
      out = out.split(trimmed).join("[REDACTED]");
    }
  }
  for (const pattern of SECRET_PATTERNS) {
    out = out.replace(pattern, (match, prefix?: string) =>
      typeof prefix === "string" && prefix.length > 0 ? `${prefix}[REDACTED]` : "[REDACTED]",
    );
  }
  return out;
}

export function buildRedactedProbeDiagnostic(
  provider: Pick<ProviderSummary, "name" | "kind" | "base_url" | "default_model" | "has_api_key">,
  result: ProviderTestResponse,
  explicitSecrets: readonly string[] = [],
): string {
  const payload = {
    diagnostic: "fdbase-provider-probe.v1",
    provider_name: provider.name,
    protocol: provider.kind,
    base_url: redactDiagnosticText(provider.base_url, explicitSecrets),
    default_model: provider.default_model,
    has_api_key: provider.has_api_key,
    ok: result.ok,
    latency_ms: result.latency_ms,
    message: redactDiagnosticText(result.message ?? "", explicitSecrets),
  };
  return JSON.stringify(payload, null, 2);
}

/**
 * Concurrency-limited batch runner (default concurrency = 3) with AbortSignal support.
 */
export async function runConcurrentBatch<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, signal: AbortSignal) => Promise<R>,
  signal: AbortSignal,
): Promise<Map<T, R>> {
  const results = new Map<T, R>();
  const limit = Math.max(1, Math.min(concurrency, items.length || 1));
  let cursor = 0;

  const next = async (): Promise<void> => {
    while (!signal.aborted) {
      const idx = cursor++;
      if (idx >= items.length) return;
      const item = items[idx];
      try {
        const res = await worker(item, signal);
        if (!signal.aborted) {
          results.set(item, res);
        }
      } catch {
        // individual errors handled inside worker
      }
    }
  };

  await Promise.all(Array.from({ length: limit }, () => next()));
  return results;
}
