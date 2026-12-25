import type { FabricLinkStatus } from "../fabric-visuals/FabricLinkPulse.tsx";
import type { ToneLocaleOption } from "../ui/locale-switcher.tsx";
import type { ToneSelectOption } from "../ui/select.tsx";
import type { AppLocale } from "../../lib/brand.ts";
import {
  type CatalogGroupBucket,
  FALLBACK_GATEWAY_PRESETS,
  resolveCatalogGroup,
} from "../../lib/gateway-presets.ts";
import type {
  CatalogEntry,
  GatewayPreset,
  GatewayProtocol,
  LocalModelServer,
  OrgMode,
  SetupBootstrapRequest,
} from "../../types.ts";

export type SetupStep = 1 | 2 | 3;

export type SetupProbeState =
  | { status: "idle" }
  | { status: "ok"; latencyMs: number }
  | { status: "error"; message: string };

export const LOCALE_OPTIONS: ReadonlyArray<ToneLocaleOption> = [
  { value: "zh-CN", label: "中文", shortLabel: "中文", htmlLang: "zh-CN" },
  { value: "en", label: "English", shortLabel: "EN", htmlLang: "en" },
];

export const PROTOCOL_OPTIONS: ReadonlyArray<ToneSelectOption> = [
  { value: "openai", label: "OpenAI Chat Completions" },
  { value: "openai_responses", label: "OpenAI Responses" },
  { value: "anthropic", label: "Anthropic Messages" },
  { value: "gemini", label: "Google Gemini" },
];

export const MIN_PASSWORD_LENGTH = 8;
export const MAX_FEATURED_PER_GROUP = 6;

export function normalizeProtocolOption(raw?: string): GatewayProtocol {
  if (raw === "anthropic" || raw === "openai_responses" || raw === "gemini") {
    return raw;
  }
  return "openai";
}

export function resolveInitialProviderGroup(locale: AppLocale): CatalogGroupBucket {
  return locale === "zh-CN" ? "domestic" : "global";
}

export function resolveInitialDefaultPreset(
  group: CatalogGroupBucket,
  presets: ReadonlyArray<GatewayPreset> = FALLBACK_GATEWAY_PRESETS,
): CatalogEntry {
  const targetSlug = group === "domestic" ? "deepseek" : "openai";
  return (
    (presets.find((p) => p.slug === targetSlug) as CatalogEntry | undefined) ??
    (presets[0] as CatalogEntry)
  );
}

export function selectVisibleFeaturedEntries(
  groupedCatalog: Record<CatalogGroupBucket, GatewayPreset[]>,
  providerGroup: CatalogGroupBucket,
  selectedEntry: CatalogEntry,
  customMode: boolean,
  maxFeatured = MAX_FEATURED_PER_GROUP,
): CatalogEntry[] {
  const list = groupedCatalog[providerGroup].filter((p) => !p.tier || p.tier === "curated");
  const sliced = list.slice(0, maxFeatured) as CatalogEntry[];
  if (
    !customMode &&
    resolveCatalogGroup(selectedEntry) === providerGroup &&
    !sliced.some((p) => p.slug === selectedEntry.slug)
  ) {
    return [selectedEntry, ...sliced.slice(0, maxFeatured - 1)];
  }
  return sliced;
}

export function computeAdvancedOverrideCount(
  customMode: boolean,
  providerProtocol: GatewayProtocol,
  providerBaseUrl: string,
  selectedEntry: Pick<CatalogEntry, "protocol" | "base_url">,
): number {
  if (customMode) return 2;
  let count = 0;
  if (providerProtocol !== selectedEntry.protocol) count += 1;
  if (providerBaseUrl.trim() && providerBaseUrl.trim() !== selectedEntry.base_url) count += 1;
  return count;
}

export function mergeModelChoices(
  discoveredModelIds: ReadonlyArray<string>,
  sampleModels?: ReadonlyArray<string>,
): string[] {
  const merged = new Set<string>();
  for (const id of discoveredModelIds) {
    if (id.trim()) merged.add(id.trim());
  }
  for (const id of sampleModels ?? []) {
    if (id.trim()) merged.add(id.trim());
  }
  return [...merged];
}

export function resolveWorkspaceOrgName(
  orgName: string,
  mode: OrgMode,
  defaultWorkspaceName: string,
): string {
  return orgName.trim() || (mode === "opc" ? defaultWorkspaceName : "");
}

export function validateWorkspaceStep(mode: OrgMode, orgName: string): "org_required" | null {
  if (mode === "enterprise" && !orgName.trim()) {
    return "org_required";
  }
  return null;
}

export function validateAccountStep(
  username: string,
  password: string,
  setupTokenRequired: boolean,
  setupToken: string,
): "username_required" | "password_length" | "token_required" | null {
  if (!username.trim()) return "username_required";
  if (password.length < MIN_PASSWORD_LENGTH) return "password_length";
  if (setupTokenRequired && !setupToken.trim()) return "token_required";
  return null;
}

export function matchOnlineLocalServer(
  providerIsLocal: boolean,
  onlineLocalServer: LocalModelServer | null,
  customMode: boolean,
  selectedSlug: string,
  providerBaseUrl: string,
): LocalModelServer | null {
  if (!providerIsLocal || !onlineLocalServer) return null;
  if (!customMode && onlineLocalServer.engine === selectedSlug) return onlineLocalServer;
  const norm = (u?: string) => (u ?? "").trim().replace(/\/+$/, "").toLowerCase();
  if (onlineLocalServer.base_url && norm(providerBaseUrl) === norm(onlineLocalServer.base_url)) {
    return onlineLocalServer;
  }
  return null;
}

export function resolveLinkPulseStatus(params: {
  probing: boolean;
  discoveringModels: boolean;
  parsingPaste: boolean;
  probeStatus: SetupProbeState["status"];
  hasMatchedLocalServer: boolean;
}): FabricLinkStatus {
  if (params.probing || params.discoveringModels || params.parsingPaste) return "probing";
  if (params.probeStatus === "error") return "error";
  if (params.probeStatus === "ok" || params.hasMatchedLocalServer) return "connected";
  return "idle";
}

export function resolveLinkPulseDiscoveredCount(
  discoveredModelIds: ReadonlyArray<string>,
  matchedOnlineLocalServer: Pick<LocalModelServer, "models"> | null,
): number | null {
  if (discoveredModelIds.length > 0) return discoveredModelIds.length;
  return matchedOnlineLocalServer?.models.length || null;
}

export function buildFallbackLocalServerEntry(
  server: LocalModelServer,
  catalogItems: ReadonlyArray<CatalogEntry>,
): CatalogEntry {
  const existing = catalogItems.find((item) => item.slug === server.engine);
  if (existing) return existing;
  return {
    slug: server.engine || "ollama",
    name: (server.engine || "ollama").toUpperCase(),
    region: "local",
    group: "local",
    protocol: normalizeProtocolOption(server.protocol),
    base_url: server.base_url || "http://127.0.0.1:11434/v1",
    pricing_currency: "USD",
    is_local: true,
    sample_models: server.models,
  } as CatalogEntry;
}

export function isStructuredSetupPaste(pasted: string): boolean {
  const trimmed = pasted.trim();
  if (!trimmed) return false;
  return pasted.includes("\n") || /^curl\s+/i.test(trimmed) || trimmed.startsWith("{");
}

export function roundCatalogDisplayCount(catalogTotal: number): number {
  return Math.max(200, Math.floor(catalogTotal / 10) * 10);
}

export function buildSetupBootstrapPayload(params: {
  resolvedOrgName: string;
  mode: OrgMode;
  baseCurrency: string;
  locale: AppLocale;
  timezone: string;
  fallbackTimezone: string;
  username: string;
  password: string;
  setupTokenRequired: boolean;
  setupToken: string;
  omitProvider: boolean;
  customMode: boolean;
  selectedEntry: Pick<CatalogEntry, "slug" | "name" | "base_url" | "sample_models">;
  providerName: string;
  providerProtocol: GatewayProtocol;
  providerCurrency: string;
  providerBaseUrl: string;
  providerApiKey: string;
  providerIsLocal: boolean;
  providerModel: string;
  diagnosticsConsent?: boolean;
}): SetupBootstrapRequest {
  const trimmedUser = params.username.trim();
  return {
    org_name: params.resolvedOrgName,
    mode: params.mode,
    base_currency: params.baseCurrency,
    default_locale: params.locale,
    default_timezone: params.timezone.trim() || params.fallbackTimezone,
    username: trimmedUser,
    display_name: trimmedUser,
    password: params.password,
    ...(typeof params.diagnosticsConsent === "boolean"
      ? {
          crash_reporting_enabled: params.diagnosticsConsent,
          telemetry_enabled: params.diagnosticsConsent,
        }
      : {}),
    ...(params.setupTokenRequired && params.setupToken.trim()
      ? { setup_token: params.setupToken.trim() }
      : {}),
    ...(!params.omitProvider
      ? {
          provider: {
            preset_slug: params.customMode ? "custom" : params.selectedEntry.slug,
            name: params.providerName.trim() || params.selectedEntry.name,
            protocol: params.providerProtocol,
            auth_mode: params.providerIsLocal ? "none" : "api_key",
            pricing_currency: params.providerCurrency,
            base_url: params.providerBaseUrl.trim() || params.selectedEntry.base_url,
            api_key: params.providerIsLocal ? "" : params.providerApiKey.trim(),
            is_local: params.providerIsLocal,
            default_model:
              params.providerModel.trim() || params.selectedEntry.sample_models?.[0] || "",
          },
        }
      : {}),
  };
}
