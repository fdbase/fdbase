/**
 * providerTemplateCodec — ZC-28 zero-secret portable config template (`fdbase-config-template.v1.json`)
 * and Dry-Run 3-state conflict merge engine (`skip` [default] | `merge` | `overwrite`).
 *
 * Security invariant: NEVER decrypts Vault or exports real API keys / instance UUIDs.
 */
import type { ProviderKind, ProviderSummary } from "../../../lib/types";
import type {
  ModelCapabilityOverride,
  ModelRolesConfig,
  ProviderSummaryExtended,
} from "../settingsApiCompat";
import { normalizeProviderBaseUrl } from "./aiPresets";

export type ConflictMergeStrategy = "skip" | "merge" | "overwrite";

export interface SecretRequiredPlaceholder {
  $secret_required: true;
}

export interface PortableProviderTemplateEntry {
  name: string;
  kind: ProviderKind;
  base_url: string;
  default_model: string;
  models: string[];
  enabled: boolean;
  is_default?: boolean;
  api_key?: SecretRequiredPlaceholder;
  extra_headers_json?: Record<string, string>;
  model_configs_json?: Record<string, ModelCapabilityOverride>;
}

export interface FdbaseConfigTemplateV1 {
  schema: "fdbase-config-template.v1";
  exported_at: string;
  providers: PortableProviderTemplateEntry[];
  model_roles?: Partial<ModelRolesConfig>;
}

const FORBIDDEN_EXPORT_HEADER_KEYS = new Set([
  "authorization",
  "x-api-key",
  "x-goog-api-key",
  "api-key",
  "cookie",
]);

function sanitizeExtraHeadersForExport(
  headers?: Record<string, string> | null,
): Record<string, string> | undefined {
  if (!headers || typeof headers !== "object") return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    if (FORBIDDEN_EXPORT_HEADER_KEYS.has(k.trim().toLowerCase())) continue;
    out[k] = v;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Exports a zero-secret portable template. Never includes provider IDs, org IDs, or plaintext keys.
 */
export function buildZeroSecretTemplate(
  providers: readonly ProviderSummaryExtended[],
  modelRoles?: Partial<ModelRolesConfig>,
): FdbaseConfigTemplateV1 {
  const entries: PortableProviderTemplateEntry[] = providers.map((p) => {
    const safeHeaders = sanitizeExtraHeadersForExport(p.extra_headers_json);
    return {
      name: p.name,
      kind: p.kind,
      base_url: p.base_url,
      default_model: p.default_model,
      models: Array.isArray(p.models) ? [...p.models] : [p.default_model],
      enabled: p.enabled,
      ...(p.is_default ? { is_default: true } : {}),
      ...(p.has_api_key ? { api_key: { $secret_required: true } } : {}),
      ...(safeHeaders ? { extra_headers_json: safeHeaders } : {}),
      ...(p.model_configs_json && Object.keys(p.model_configs_json).length > 0
        ? { model_configs_json: p.model_configs_json }
        : {}),
    };
  });

  return {
    schema: "fdbase-config-template.v1",
    exported_at: new Date().toISOString(),
    providers: entries,
    ...(modelRoles ? { model_roles: modelRoles } : {}),
  };
}

export function parseConfigTemplateJson(
  raw: string,
): { ok: true; template: FdbaseConfigTemplateV1 } | { ok: false; error: string } {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, error: "Template must be a JSON object" };
    }
    const obj = parsed as Record<string, unknown>;
    if (!Array.isArray(obj.providers)) {
      return { ok: false, error: "Template missing providers array" };
    }
    const validProviders: PortableProviderTemplateEntry[] = [];
    for (const item of obj.providers) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const p = item as Record<string, unknown>;
      if (typeof p.name !== "string" || typeof p.base_url !== "string") continue;
      const kind =
        p.kind === "anthropic" || p.kind === "gemini" || p.kind === "ollama"
          ? p.kind
          : "openai_compatible";
      const defaultModel =
        typeof p.default_model === "string" && p.default_model.trim()
          ? p.default_model.trim()
          : "gpt-4.1";
      const models = Array.isArray(p.models)
        ? p.models.filter((m): m is string => typeof m === "string" && m.trim().length > 0)
        : [defaultModel];
      validProviders.push({
        name: p.name.trim(),
        kind,
        base_url: p.base_url.trim(),
        default_model: defaultModel,
        models: models.length > 0 ? models : [defaultModel],
        enabled: p.enabled !== false,
        ...(p.is_default === true ? { is_default: true } : {}),
        ...(p.extra_headers_json && typeof p.extra_headers_json === "object"
          ? { extra_headers_json: p.extra_headers_json as Record<string, string> }
          : {}),
        ...(p.model_configs_json && typeof p.model_configs_json === "object"
          ? {
              model_configs_json: p.model_configs_json as Record<
                string,
                ModelCapabilityOverride
              >,
            }
          : {}),
      });
    }
    return {
      ok: true,
      template: {
        schema: "fdbase-config-template.v1",
        exported_at:
          typeof obj.exported_at === "string"
            ? obj.exported_at
            : new Date().toISOString(),
        providers: validProviders,
        ...(obj.model_roles && typeof obj.model_roles === "object"
          ? { model_roles: obj.model_roles as Partial<ModelRolesConfig> }
          : {}),
      },
    };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : "Invalid JSON",
    };
  }
}

export interface TemplateImportPlanItem {
  key: string;
  incoming: PortableProviderTemplateEntry;
  existing: ProviderSummaryExtended | null;
  status: "new" | "conflict";
  strategy: ConflictMergeStrategy;
}

export function planTemplateImportDryRun(
  template: FdbaseConfigTemplateV1,
  existingProviders: readonly ProviderSummary[],
): TemplateImportPlanItem[] {
  return template.providers.map((incoming, idx) => {
    const incomingUrlNorm = normalizeProviderBaseUrl(incoming.base_url);
    const matched =
      existingProviders.find(
        (p) =>
          p.name.trim().toLowerCase() === incoming.name.trim().toLowerCase() ||
          (incomingUrlNorm &&
            normalizeProviderBaseUrl(p.base_url) === incomingUrlNorm &&
            p.kind === incoming.kind),
      ) ?? null;

    return {
      key: `${incoming.name}:${idx}`,
      incoming,
      existing: matched as ProviderSummaryExtended | null,
      status: matched ? "conflict" : "new",
      // Default to `skip` for conflicts so existing configs are never silently overwritten
      strategy: matched ? "skip" : "overwrite",
    };
  });
}

export function buildMergedProviderUpdate(
  existing: ProviderSummaryExtended,
  incoming: PortableProviderTemplateEntry,
  strategy: ConflictMergeStrategy,
): {
  name: string;
  base_url: string;
  default_model: string;
  models: string[];
  enabled: boolean;
  extra_headers_json?: Record<string, string>;
  model_configs_json?: Record<string, ModelCapabilityOverride>;
} | null {
  if (strategy === "skip") return null;
  if (strategy === "overwrite") {
    return {
      name: incoming.name,
      base_url: incoming.base_url,
      default_model: incoming.default_model,
      models: incoming.models,
      enabled: incoming.enabled,
      ...(incoming.extra_headers_json
        ? { extra_headers_json: incoming.extra_headers_json }
        : {}),
      ...(incoming.model_configs_json
        ? { model_configs_json: incoming.model_configs_json }
        : {}),
    };
  }
  // `merge`: preserve existing overrides & existing models, union new models & non-conflicting overrides
  const mergedModels = Array.from(
    new Set([...(existing.models ?? []), ...incoming.models]),
  );
  const mergedConfigs: Record<string, ModelCapabilityOverride> = {
    ...(incoming.model_configs_json ?? {}),
    ...(existing.model_configs_json ?? {}),
  };
  const mergedHeaders: Record<string, string> = {
    ...(incoming.extra_headers_json ?? {}),
    ...(existing.extra_headers_json ?? {}),
  };
  return {
    name: existing.name,
    base_url: existing.base_url,
    default_model: existing.default_model || incoming.default_model,
    models: mergedModels,
    enabled: existing.enabled,
    ...(Object.keys(mergedHeaders).length > 0
      ? { extra_headers_json: mergedHeaders }
      : {}),
    ...(Object.keys(mergedConfigs).length > 0
      ? { model_configs_json: mergedConfigs }
      : {}),
  };
}
