import { Blocks, Database, Layers, Package, Palette, Plug, ShieldCheck } from "lucide-react";

import { hasBuiltinLogo } from "@/components/ProviderLogo";
import type { TranslationKey } from "@/lib/locales/zh-CN";
import type { ExtensionCatalogItem } from "@/types";

import {
  formatArtifactTargets,
  humanizeSlotKey,
  humanizeTierKey,
  localizedDesc,
  localizedTitle,
  matchesCatalogSearch,
  matchesCategoryFilter,
  type PluginCenterCategoryFilter,
  resolveCatalogStatusKind,
  resolvePluginLogoKey as resolvePluginLogoKeyWithChecker,
  SAMPLE_CHANNEL_MANIFEST,
  SAMPLE_PACK_MANIFEST,
} from "./plugin-center-utils";

export type CategoryFilter = PluginCenterCategoryFilter;
export {
  formatArtifactTargets,
  localizedDesc,
  localizedTitle,
  matchesCatalogSearch,
  matchesCategoryFilter,
  resolveCatalogStatusKind,
  SAMPLE_CHANNEL_MANIFEST,
  SAMPLE_PACK_MANIFEST,
};

export function resolvePluginLogoKey(item: ExtensionCatalogItem): string | null {
  return resolvePluginLogoKeyWithChecker(item, hasBuiltinLogo);
}

export function humanizeTier(
  tier: string,
  t: (key: TranslationKey, vars?: Record<string, string | number>) => string,
): string {
  const key = humanizeTierKey(tier);
  return key ? t(key) : tier;
}

export function humanizeSlot(
  slot: string,
  t: (key: TranslationKey, vars?: Record<string, string | number>) => string,
): string {
  const key = humanizeSlotKey(slot);
  return key ? t(key) : slot;
}

export function categoryIcon(category: string) {
  switch (category) {
    case "channel":
      return Plug;
    case "connector":
    case "sidecar":
      return Database;
    case "theme":
      return Palette;
    case "skill":
      return ShieldCheck;
    case "mcp":
      return Layers;
    case "pack":
      return Package;
    default:
      return Blocks;
  }
}

export function getWsEndpoint(slug: string): string {
  if (typeof window === "undefined") {
    return `ws://127.0.0.1:8080/api/v1/channels/plugins/${slug}/ws`;
  }
  const wsProto = window.location.protocol === "https:" ? "wss:" : "ws:";
  return `${wsProto}//${window.location.host}/api/v1/channels/plugins/${slug}/ws`;
}
