import type { RoutingCircuitNode } from "../../fabric-visuals/RoutingCircuitSvg.tsx";
import type { AliasTodayUsage } from "../../../lib/api-settings-ops.ts";
import { FALLBACK_GATEWAY_PRESETS } from "../../../lib/gateway-presets.ts";
import type { FallbackTarget, ModelAlias, ModelProvider, RoutingStrategy } from "../../../types.ts";

export const STANDARD_SLOTS = [
  "default",
  "fast",
  "code",
  "vision",
  "embedding",
  "asr",
  "local",
] as const;

export type StandardSlot = (typeof STANDARD_SLOTS)[number];

export const CUSTOM_MODEL_SENTINEL = "__custom__";

export interface AliasSlotDraft {
  alias: string;
  provider_id: string;
  upstream_model: string;
  routing_strategy: RoutingStrategy;
  fallback_chain: FallbackTarget[];
  rate_limit_rpm: string;
  rate_limit_tpm: string;
  daily_budget_units: string;
  pricing_currency: string;
}

export type SlotStatusTone = "unsaved" | "configured" | "unconfigured";

export interface RoutingSlotListItem {
  key: string;
  label: string;
  modelSummary: string;
  status: SlotStatusTone;
}

export interface UpsertAliasPayload {
  alias: string;
  provider_id: string;
  upstream_model: string;
  fallback_chain: FallbackTarget[];
  routing_strategy: RoutingStrategy;
  rate_limit_rpm: number | null;
  rate_limit_tpm: number | null;
  daily_budget_micros: number | null;
  pricing_currency: string;
}

export function isStandardSlot(key: string): key is StandardSlot {
  return (STANDARD_SLOTS as readonly string[]).includes(key);
}

export function normalizeStrategy(raw?: string): RoutingStrategy {
  if (
    raw === "priority" ||
    raw === "failover" ||
    raw === "latency" ||
    raw === "cost" ||
    raw === "round_robin"
  ) {
    return raw;
  }
  return "priority";
}

export function sanitizeCustomAliasKey(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, "");
}

export function buildDraftFromAlias(
  aliasKey: string,
  existing: ModelAlias | undefined,
  defaultCurrency: string,
  providers: ReadonlyArray<ModelProvider> = [],
): AliasSlotDraft {
  const resolveHopProviderId = (hop: FallbackTarget): string => {
    if (hop.provider_id) return hop.provider_id;
    if (hop.provider_slug) {
      const matched = providers.find((p) => p.slug === hop.provider_slug);
      if (matched) return matched.id;
    }
    return "";
  };
  const chain: FallbackTarget[] = Array.isArray(existing?.fallback_chain)
    ? existing.fallback_chain.map((hop) => ({
        provider_id: resolveHopProviderId(hop),
        provider_slug: hop.provider_slug || "",
        model: hop.model || "",
      }))
    : existing?.fallback_provider_id && existing?.fallback_model
      ? [{ provider_id: existing.fallback_provider_id, model: existing.fallback_model }]
      : [];

  return {
    alias: aliasKey,
    provider_id: existing?.provider_id ?? "",
    upstream_model: existing?.upstream_model ?? "",
    routing_strategy: normalizeStrategy(existing?.routing_strategy),
    fallback_chain: chain,
    rate_limit_rpm:
      typeof existing?.rate_limit_rpm === "number" && existing.rate_limit_rpm > 0
        ? String(existing.rate_limit_rpm)
        : "",
    rate_limit_tpm:
      typeof existing?.rate_limit_tpm === "number" && existing.rate_limit_tpm > 0
        ? String(existing.rate_limit_tpm)
        : "",
    daily_budget_units:
      typeof existing?.daily_budget_micros === "number" && existing.daily_budget_micros > 0
        ? String(existing.daily_budget_micros / 1_000_000)
        : "",
    pricing_currency: existing?.pricing_currency || defaultCurrency || "USD",
  };
}

export function isDraftDirty(
  draft: AliasSlotDraft,
  persisted: ModelAlias | undefined,
  defaultCurrency: string,
  providers: ReadonlyArray<ModelProvider> = [],
): boolean {
  const baseline = buildDraftFromAlias(draft.alias, persisted, defaultCurrency, providers);
  if (draft.provider_id !== baseline.provider_id) return true;
  if (draft.upstream_model.trim() !== baseline.upstream_model.trim()) return true;
  if (draft.routing_strategy !== baseline.routing_strategy) return true;
  if (draft.rate_limit_rpm.trim() !== baseline.rate_limit_rpm.trim()) return true;
  if (draft.rate_limit_tpm.trim() !== baseline.rate_limit_tpm.trim()) return true;
  if (draft.daily_budget_units.trim() !== baseline.daily_budget_units.trim()) return true;
  if (draft.pricing_currency !== baseline.pricing_currency) return true;
  if (draft.fallback_chain.length !== baseline.fallback_chain.length) return true;
  for (let i = 0; i < draft.fallback_chain.length; i += 1) {
    const a = draft.fallback_chain[i];
    const b = baseline.fallback_chain[i];
    if (
      (a.provider_id || "") !== (b.provider_id || "") ||
      (a.provider_slug || "") !== (b.provider_slug || "") ||
      a.model.trim() !== b.model.trim()
    ) {
      return true;
    }
  }
  return false;
}

export function countActiveLimits(draft: AliasSlotDraft): number {
  let count = 0;
  if (draft.rate_limit_rpm.trim()) count += 1;
  if (draft.rate_limit_tpm.trim()) count += 1;
  if (draft.daily_budget_units.trim()) count += 1;
  return count;
}

export function resolveSlotStatusTone(
  dirty: boolean,
  persisted: ModelAlias | undefined,
): SlotStatusTone {
  if (dirty) return "unsaved";
  if (persisted) return "configured";
  return "unconfigured";
}

export function buildSlotKeys(
  aliases: ReadonlyArray<Pick<ModelAlias, "alias">>,
  customSlots: ReadonlyArray<string>,
): string[] {
  const keys: string[] = [...STANDARD_SLOTS];
  for (const a of aliases) {
    if (!keys.includes(a.alias)) keys.push(a.alias);
  }
  for (const k of customSlots) {
    if (!keys.includes(k)) keys.push(k);
  }
  return keys;
}

export function resolveModelsForProvider(
  providerId: string,
  providers: ReadonlyArray<ModelProvider>,
): string[] {
  const provider = providers.find((p) => p.id === providerId);
  if (!provider) return [];
  const set = new Set<string>();
  for (const m of provider.discovered_models ?? []) {
    if (m.id) set.add(m.id);
  }
  const fallback = FALLBACK_GATEWAY_PRESETS.find(
    (pr) =>
      pr.slug === provider.provider_preset ||
      pr.slug === provider.slug ||
      provider.slug.startsWith(`${pr.slug}-`),
  );
  for (const id of fallback?.sample_models ?? []) {
    set.add(id);
  }
  return [...set];
}

export function buildRoutingCircuitNodes(
  draft: AliasSlotDraft,
  providers: ReadonlyArray<ModelProvider>,
  providersById: ReadonlyMap<string, ModelProvider>,
): {
  primaryProvider: ModelProvider | undefined;
  primaryCircuitNode: RoutingCircuitNode | null;
  fallbackCircuitNodes: RoutingCircuitNode[];
} {
  const primaryModelLabel = draft.upstream_model.trim();
  const hasPrimary = Boolean(draft.provider_id && primaryModelLabel);
  const primaryProvider = hasPrimary ? providersById.get(draft.provider_id) : undefined;
  const primaryCircuitNode: RoutingCircuitNode | null = hasPrimary
    ? {
        id: `${draft.provider_id}:${primaryModelLabel}`,
        label: primaryModelLabel,
        provider: primaryProvider?.name || primaryProvider?.slug,
        healthy: primaryProvider ? primaryProvider.health_status !== "unhealthy" : true,
      }
    : null;
  const fallbackCircuitNodes: RoutingCircuitNode[] = hasPrimary
    ? draft.fallback_chain
        .filter((hop) => hop.model.trim().length > 0)
        .map((hop, idx) => {
          const hopProvider = hop.provider_id
            ? providersById.get(hop.provider_id)
            : hop.provider_slug
              ? providers.find((p) => p.slug === hop.provider_slug)
              : undefined;
          return {
            id: `${hop.provider_id || hop.provider_slug || idx}:${hop.model.trim()}`,
            label: hop.model.trim(),
            provider: hopProvider?.name || hopProvider?.slug || hop.provider_slug,
            healthy: hopProvider ? hopProvider.health_status !== "unhealthy" : true,
          };
        })
    : [];
  return { primaryProvider, primaryCircuitNode, fallbackCircuitNodes };
}

export function buildUpsertAliasPayload(
  aliasKey: string,
  draft: AliasSlotDraft,
): UpsertAliasPayload {
  const rpm = Number(draft.rate_limit_rpm);
  const tpm = Number(draft.rate_limit_tpm);
  const budget = Number(draft.daily_budget_units);
  const cleanChain: FallbackTarget[] = draft.fallback_chain
    .filter((hop) => (hop.provider_id || hop.provider_slug) && hop.model.trim())
    .map((hop) => ({
      ...(hop.provider_id ? { provider_id: hop.provider_id } : {}),
      ...(hop.provider_slug ? { provider_slug: hop.provider_slug } : {}),
      model: hop.model.trim(),
    }));

  return {
    alias: aliasKey,
    provider_id: draft.provider_id,
    upstream_model: draft.upstream_model.trim(),
    fallback_chain: cleanChain,
    routing_strategy: draft.routing_strategy,
    rate_limit_rpm:
      draft.rate_limit_rpm.trim() && Number.isFinite(rpm) && rpm > 0 ? Math.round(rpm) : null,
    rate_limit_tpm:
      draft.rate_limit_tpm.trim() && Number.isFinite(tpm) && tpm > 0 ? Math.round(tpm) : null,
    daily_budget_micros:
      draft.daily_budget_units.trim() && Number.isFinite(budget) && budget > 0
        ? Math.round(budget * 1_000_000)
        : null,
    pricing_currency: draft.pricing_currency || "USD",
  };
}

export function reorderFallbackChain(
  chain: ReadonlyArray<FallbackTarget>,
  index: number,
  direction: "up" | "down",
): FallbackTarget[] {
  const targetIdx = direction === "up" ? index - 1 : index + 1;
  if (index < 0 || index >= chain.length || targetIdx < 0 || targetIdx >= chain.length) {
    return [...chain];
  }
  const next = [...chain];
  const tmp = next[targetIdx];
  next[targetIdx] = next[index];
  next[index] = tmp;
  return next;
}

export function removeFallbackHop(
  chain: ReadonlyArray<FallbackTarget>,
  index: number,
): FallbackTarget[] {
  return chain.filter((_, i) => i !== index);
}

export function formatBudgetMeterValue(
  todayUsage: Pick<AliasTodayUsage, "cost_micros" | "daily_budget_micros" | "pricing_currency">,
  fallbackCurrency: string,
): string {
  const sym = (todayUsage.pricing_currency || fallbackCurrency) === "CNY" ? "¥" : "$";
  const used = (todayUsage.cost_micros / 1_000_000).toFixed(4);
  const cap = ((todayUsage.daily_budget_micros ?? 0) / 1_000_000).toFixed(2);
  return `${sym}${used} / ${sym}${cap}`;
}
