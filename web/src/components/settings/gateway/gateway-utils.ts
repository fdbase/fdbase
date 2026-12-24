import type {
  ModelCellStatus,
  ModelMatrixItem,
} from "../../fabric-visuals/GatewayTelemetryVisual.tsx";
import type { ToneStatusIconTone } from "../../ui/icons.tsx";
import type { ToneSelectOption } from "../../ui/select.tsx";
import { sanitizeCompatFlags } from "../../../lib/gateway-presets.ts";
import type {
  CatalogEntry,
  DiscoveredModel,
  GatewayAuthMode,
  GatewayProtocol,
  ModelProvider,
} from "../../../types.ts";

export interface HeaderDraftRow {
  id: string;
  key: string;
  value: string;
  masked?: boolean;
}

export interface ModelProbeStatus {
  status: "testing" | "ok" | "error";
  latencyMs?: number;
  message?: string;
}

export interface ExtraHeadersMutation {
  extra_headers?: Record<string, string>;
  clear_extra_headers?: boolean;
  remove_extra_header_keys?: string[];
}

export interface ProviderDraftSnapshot {
  draftName: string;
  draftProtocol: GatewayProtocol;
  draftAuthMode: GatewayAuthMode;
  draftCurrency: string;
  draftBaseUrl: string;
  draftApiKey: string;
  clearApiKey: boolean;
  draftIsLocal: boolean;
  draftEnabled: boolean;
  draftTimeoutMs: string;
  draftMaxRetries: string;
  draftModels: ReadonlyArray<DiscoveredModel>;
  draftCompatFlags: Record<string, unknown>;
  draftHeaders: ReadonlyArray<HeaderDraftRow>;
  removedHeaderKeys: ReadonlyArray<string>;
}

export const PROTOCOL_OPTIONS: ReadonlyArray<ToneSelectOption> = [
  { value: "openai", label: "OpenAI Chat" },
  { value: "openai_responses", label: "OpenAI Responses" },
  { value: "anthropic", label: "Anthropic Messages" },
  { value: "gemini", label: "Google Gemini" },
];

export const CURRENCY_OPTIONS: ReadonlyArray<ToneSelectOption> = [
  { value: "USD", label: "USD ($)" },
  { value: "CNY", label: "CNY (¥)" },
];

export function healthStatusTone(status?: string): ToneStatusIconTone {
  switch (status) {
    case "healthy":
      return "success";
    case "degraded":
      return "warning";
    case "unhealthy":
      return "destructive";
    default:
      return "neutral";
  }
}

export function healthLabelKey(
  status?: string,
):
  | "fabric.gw.health.healthy"
  | "fabric.gw.health.degraded"
  | "fabric.gw.health.unhealthy"
  | "fabric.gw.health.unknown" {
  switch (status) {
    case "healthy":
      return "fabric.gw.health.healthy";
    case "degraded":
      return "fabric.gw.health.degraded";
    case "unhealthy":
      return "fabric.gw.health.unhealthy";
    default:
      return "fabric.gw.health.unknown";
  }
}

export function normalizeProto(raw?: string): GatewayProtocol {
  if (raw === "anthropic" || raw === "openai_responses" || raw === "gemini") return raw;
  return "openai";
}

export function slugifyName(name: string, fallbackNow?: number): string {
  const cleaned = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
  return cleaned || `provider-${(fallbackNow ?? Date.now()).toString(36)}`;
}

export function sortGatewayProviders(providers: ReadonlyArray<ModelProvider>): ModelProvider[] {
  return [...providers].sort((a, b) => Number(b.enabled) - Number(a.enabled));
}

export function filterGatewayProviders(
  providers: ReadonlyArray<ModelProvider>,
  query: string,
): ModelProvider[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...providers];
  return providers.filter(
    (p) =>
      (p.name || "").toLowerCase().includes(q) ||
      p.slug.toLowerCase().includes(q) ||
      (p.protocol || "").toLowerCase().includes(q),
  );
}

export function lookupCatalogLogoMeta(
  provider: Pick<ModelProvider, "provider_preset" | "slug">,
  catalogMap: ReadonlyMap<string, CatalogEntry>,
): CatalogEntry | undefined {
  if (provider.provider_preset && catalogMap.has(provider.provider_preset)) {
    return catalogMap.get(provider.provider_preset);
  }
  if (catalogMap.has(provider.slug)) {
    return catalogMap.get(provider.slug);
  }
  const base = provider.slug.replace(/-\d+$/, "");
  return catalogMap.get(base);
}

export function computeUniquePresetSlug(
  catalogSlug: string,
  existingProviders: ReadonlyArray<Pick<ModelProvider, "slug">>,
): string {
  const count = existingProviders.filter(
    (p) => p.slug === catalogSlug || p.slug.startsWith(`${catalogSlug}-`),
  ).length;
  return count === 0 ? catalogSlug : `${catalogSlug}-${count + 1}`;
}

export function buildInitialHeaderRows(
  provider: Pick<ModelProvider, "extra_header_keys" | "extra_headers_masked"> | null,
): HeaderDraftRow[] {
  if (!provider) return [];
  const maskedHeaders = provider.extra_headers_masked ?? {};
  const headerKeys = provider.extra_header_keys ?? Object.keys(maskedHeaders);
  return headerKeys.map((k, idx) => ({
    id: `h-${idx}-${k}`,
    key: k,
    value: maskedHeaders[k] ?? "****",
    masked: true,
  }));
}

export function buildExtraHeadersMutation(
  draftHeaders: ReadonlyArray<HeaderDraftRow>,
  initialHeaderKeys: ReadonlyArray<string>,
  removedHeaderKeys: ReadonlyArray<string>,
  creatingNew: boolean,
): ExtraHeadersMutation {
  const remainingKeys = new Set(draftHeaders.map((r) => r.key.trim()).filter((k) => k.length > 0));
  const out: Record<string, string> = {};
  let hasUnmaskedChange = false;
  for (const row of draftHeaders) {
    const k = row.key.trim();
    const v = row.value.trim();
    if (!k || !v) continue;
    if (!row.masked) {
      out[k] = v;
      hasUnmaskedChange = true;
    }
  }
  if (creatingNew) {
    return hasUnmaskedChange ? { extra_headers: out } : {};
  }
  if (initialHeaderKeys.length > 0 && remainingKeys.size === 0) {
    return { clear_extra_headers: true };
  }
  const removedSet = new Set<string>(removedHeaderKeys);
  for (const origKey of initialHeaderKeys) {
    if (!remainingKeys.has(origKey)) removedSet.add(origKey);
  }
  const removeList = [...removedSet].filter((k) => !(k in out));
  return {
    ...(hasUnmaskedChange ? { extra_headers: out } : {}),
    ...(removeList.length > 0 ? { remove_extra_header_keys: removeList } : {}),
  };
}

export function buildRequestOptionsPayload(
  draftTimeoutMs: string,
  draftMaxRetries: string,
): Record<string, unknown> {
  const opts: Record<string, unknown> = {};
  const timeout = Number(draftTimeoutMs);
  if (Number.isFinite(timeout) && timeout > 0) opts.timeout_ms = Math.round(timeout);
  const retries = Number(draftMaxRetries);
  if (Number.isFinite(retries) && retries >= 0 && draftMaxRetries.trim() !== "") {
    opts.max_retries = Math.round(retries);
  }
  return opts;
}

export function countAdvancedOptions(params: {
  draftAuthMode: GatewayAuthMode;
  draftIsLocal: boolean;
  draftHeaders: ReadonlyArray<HeaderDraftRow>;
  draftTimeoutMs: string;
  draftMaxRetries: string;
  draftCompatFlags: Record<string, unknown>;
}): number {
  let count = 0;
  const defaultAuth: GatewayAuthMode = params.draftIsLocal ? "none" : "api_key";
  if (params.draftAuthMode !== defaultAuth) count += 1;
  count += params.draftHeaders.filter((h) => h.key.trim()).length;
  if (params.draftTimeoutMs.trim()) count += 1;
  if (params.draftMaxRetries.trim()) count += 1;
  count += Object.keys(params.draftCompatFlags).length;
  return count;
}

export function isProviderDraftDirty(
  snapshot: ProviderDraftSnapshot,
  activeProvider: ModelProvider | null,
  creatingNew: boolean,
  defaultCurrency: string,
): boolean {
  if (creatingNew || !activeProvider) {
    return Boolean(
      snapshot.draftName.trim() || snapshot.draftApiKey.trim() || snapshot.draftModels.length > 0,
    );
  }
  const baseReqOpts = (activeProvider.request_options ?? {}) as Record<string, unknown>;
  const baseTimeout =
    typeof baseReqOpts.timeout_ms === "number" && baseReqOpts.timeout_ms > 0
      ? String(baseReqOpts.timeout_ms)
      : "";
  const baseRetries =
    typeof baseReqOpts.max_retries === "number" && baseReqOpts.max_retries >= 0
      ? String(baseReqOpts.max_retries)
      : "";
  const baseModels = (activeProvider.discovered_models ?? []).map((m) => m.id).join("\0");
  const curModels = snapshot.draftModels.map((m) => m.id).join("\0");
  const baseCompat = JSON.stringify(
    sanitizeCompatFlags(activeProvider.protocol, activeProvider.compat_flags),
  );
  const curCompat = JSON.stringify(
    sanitizeCompatFlags(snapshot.draftProtocol, snapshot.draftCompatFlags),
  );
  return (
    snapshot.draftName.trim() !== (activeProvider.name || activeProvider.slug) ||
    snapshot.draftProtocol !== normalizeProto(activeProvider.protocol) ||
    snapshot.draftAuthMode !==
      (activeProvider.auth_mode || (activeProvider.is_local ? "none" : "api_key")) ||
    snapshot.draftCurrency !== (activeProvider.pricing_currency || defaultCurrency || "USD") ||
    snapshot.draftBaseUrl.trim() !== (activeProvider.base_url || "") ||
    snapshot.draftApiKey.trim().length > 0 ||
    snapshot.clearApiKey ||
    snapshot.draftIsLocal !== Boolean(activeProvider.is_local) ||
    snapshot.draftEnabled !== Boolean(activeProvider.enabled) ||
    snapshot.draftTimeoutMs.trim() !== baseTimeout ||
    snapshot.draftMaxRetries.trim() !== baseRetries ||
    curModels !== baseModels ||
    curCompat !== baseCompat ||
    snapshot.removedHeaderKeys.length > 0 ||
    snapshot.draftHeaders.some((h) => !h.masked && (h.key.trim() || h.value.trim()))
  );
}

export function hasUnsavedConnectionChanges(
  snapshot: Pick<
    ProviderDraftSnapshot,
    | "draftBaseUrl"
    | "draftProtocol"
    | "draftAuthMode"
    | "draftIsLocal"
    | "draftApiKey"
    | "clearApiKey"
  >,
  activeProvider: ModelProvider | null,
  creatingNew: boolean,
): boolean {
  if (!activeProvider || creatingNew) return true;
  return (
    snapshot.draftBaseUrl.trim() !== (activeProvider.base_url || "") ||
    snapshot.draftProtocol !== normalizeProto(activeProvider.protocol) ||
    snapshot.draftAuthMode !==
      (activeProvider.auth_mode || (activeProvider.is_local ? "none" : "api_key")) ||
    snapshot.draftIsLocal !== Boolean(activeProvider.is_local) ||
    snapshot.draftApiKey.trim().length > 0 ||
    snapshot.clearApiKey
  );
}

export function canUseDraftForProbeOrDiscover(params: {
  creatingNew: boolean;
  hasActiveProvider: boolean;
  hasUnsavedConnectionEdits: boolean;
  draftAuthMode: GatewayAuthMode;
  draftApiKey: string;
  clearApiKey: boolean;
}): boolean {
  return (
    params.creatingNew ||
    !params.hasActiveProvider ||
    (params.hasUnsavedConnectionEdits &&
      (params.draftAuthMode === "none" || Boolean(params.draftApiKey.trim()) || params.clearApiKey))
  );
}

export function isStructuredPastePayload(raw: string): boolean {
  const trimmed = raw.trim();
  return (
    raw.includes("\n") ||
    /^curl\s+/i.test(trimmed) ||
    (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
    /^(export\s+)?[A-Z0-9_]{3,}\s*=/m.test(trimmed)
  );
}

export function resolveProviderLatencyMs(
  provider: Pick<ModelProvider, "last_probe_latency_ms"> | null | undefined,
): number | null {
  return typeof provider?.last_probe_latency_ms === "number" &&
    Number.isFinite(provider.last_probe_latency_ms) &&
    provider.last_probe_latency_ms >= 0
    ? provider.last_probe_latency_ms
    : null;
}

export function buildModelMatrixItems(
  draftModels: ReadonlyArray<DiscoveredModel>,
  modelProbes: Readonly<Record<string, ModelProbeStatus | undefined>>,
  activeProvider: Pick<
    ModelProvider,
    "slug" | "name" | "health_status" | "last_probe_latency_ms"
  > | null,
): ModelMatrixItem[] {
  if (draftModels.length > 0) {
    return draftModels.map((model) => {
      const probe = modelProbes[model.id];
      const status: ModelCellStatus =
        probe?.status === "testing"
          ? "probing"
          : probe?.status === "ok"
            ? "ok"
            : probe?.status === "error"
              ? "error"
              : "idle";
      return {
        id: model.id,
        label: model.name || model.id,
        status,
        latencyMs: probe?.latencyMs ?? null,
      };
    });
  }
  const providerLatencyMs = resolveProviderLatencyMs(activeProvider);
  if (activeProvider && providerLatencyMs !== null) {
    return [
      {
        id: activeProvider.slug,
        label: activeProvider.name || activeProvider.slug,
        status: activeProvider.health_status === "unhealthy" ? "error" : "ok",
        latencyMs: providerLatencyMs,
      },
    ];
  }
  return [];
}

export function computeInitialDiscoveredSelection(
  candidates: ReadonlyArray<DiscoveredModel>,
  existingModels: ReadonlyArray<Pick<DiscoveredModel, "id">>,
  limit = 12,
): Set<string> {
  const existingIds = new Set(existingModels.map((m) => m.id));
  return new Set(
    candidates
      .slice(0, limit)
      .map((m) => m.id)
      .filter((id) => !existingIds.has(id)),
  );
}

export function mergeDiscoveredModels(
  draftModels: ReadonlyArray<DiscoveredModel>,
  candidates: ReadonlyArray<DiscoveredModel>,
  selectedIds: ReadonlySet<string>,
): DiscoveredModel[] {
  const byId = new Map<string, DiscoveredModel>();
  for (const m of draftModels) byId.set(m.id, m);
  for (const c of candidates) {
    if (selectedIds.has(c.id)) {
      byId.set(c.id, c);
    }
  }
  return [...byId.values()];
}

export function filterDiscoveredCandidates(
  candidates: ReadonlyArray<DiscoveredModel>,
  query: string,
): DiscoveredModel[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...candidates];
  return candidates.filter(
    (m) => m.id.toLowerCase().includes(q) || (m.name || "").toLowerCase().includes(q),
  );
}

export function clampSliderNumber(raw: string, min: number, max: number, fallback: number): number {
  const parsed = raw.trim() && Number.isFinite(Number(raw)) ? Number(raw) : fallback;
  return Math.min(max, Math.max(min, parsed));
}
