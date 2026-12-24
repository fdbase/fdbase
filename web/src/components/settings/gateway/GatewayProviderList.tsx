import { Activity, ChevronRight, Plus, Search, X } from "lucide-react";

import { ProviderLogo } from "@/components/ProviderLogo";
import { ToneButton } from "@/components/ui/button";
import { ToneCard } from "@/components/ui/card";
import { TONE_ICON_STROKE, ToneStatusIcon } from "@/components/ui/icons";
import { ToneInput } from "@/components/ui/input";
import {
  ToneInputGroup,
  ToneInputGroupAddon,
  ToneInputGroupText,
} from "@/components/ui/input-group";
import { ToneListCell } from "@/components/ui/list-cell";
import { useOpsT } from "@/lib/api-ops";
import { useI18n } from "@/lib/i18n";
import { toneCn } from "@/lib/tone-cn";
import { isImeComposing } from "@/lib/tone-runtime";
import type { CatalogEntry, ModelProvider } from "@/types";

import { healthLabelKey, healthStatusTone, lookupCatalogLogoMeta } from "./gateway-utils";

export interface GatewayProviderListProps {
  sortedProviders: ReadonlyArray<ModelProvider>;
  visibleProviders: ReadonlyArray<ModelProvider>;
  providerFilter: string;
  onProviderFilterChange: (value: string) => void;
  effectiveSelectedId: string | null;
  hasNewDraft: boolean;
  mobileView: "list" | "detail";
  catalogMap: ReadonlyMap<string, CatalogEntry>;
  probingAllProviders: { done: number; total: number } | null;
  onSelectProvider: (providerId: string, alreadySelected: boolean) => void;
  onProbeAllProviders: () => void;
  onAddProvider: () => void;
}

export function GatewayProviderList({
  sortedProviders,
  visibleProviders,
  providerFilter,
  onProviderFilterChange,
  effectiveSelectedId,
  hasNewDraft,
  mobileView,
  catalogMap,
  probingAllProviders,
  onSelectProvider,
  onProbeAllProviders,
  onAddProvider,
}: GatewayProviderListProps) {
  const { locale, t } = useI18n();
  const isZh = locale === "zh-CN";
  const tOps = useOpsT();

  return (
    <ToneCard
      className={toneCn(
        "min-w-0 flex-col lg:col-span-4 lg:flex",
        mobileView === "detail" || hasNewDraft ? "hidden" : "flex",
      )}
    >
      {(sortedProviders.length >= 6 || providerFilter.trim().length > 0) && (
        <div className="border-b border-[var(--tone-border-subtle)] p-2.5">
          <ToneInputGroup size="sm">
            <ToneInputGroupAddon align="inline-start">
              <Search className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
            </ToneInputGroupAddon>
            <ToneInput
              size="sm"
              value={providerFilter}
              onChange={(e) => onProviderFilterChange(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape" && !isImeComposing(e) && providerFilter) {
                  e.preventDefault();
                  onProviderFilterChange("");
                }
              }}
              placeholder={tOps("ops.settings.providers.filterPlaceholder")}
              aria-label={tOps("ops.settings.providers.filterPlaceholder")}
            />
            {providerFilter.trim() && (
              <ToneInputGroupAddon align="inline-end" className="px-1.5">
                <ToneInputGroupText className="tone-tabular px-1 text-[length:var(--tone-text-xs)]">
                  {visibleProviders.length}
                </ToneInputGroupText>
                <ToneButton
                  variant="ghost"
                  size="icon-sm"
                  className="h-6 w-6"
                  aria-label={tOps("ops.settings.providers.clearFilter")}
                  onClick={() => onProviderFilterChange("")}
                >
                  <X className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                </ToneButton>
              </ToneInputGroupAddon>
            )}
          </ToneInputGroup>
        </div>
      )}

      <div className="divide-y divide-[var(--tone-border-subtle)] overflow-hidden rounded-t-[var(--tone-radius-lg)]">
        {visibleProviders.length === 0 ? (
          <div className="space-y-2 px-3 py-6 text-center">
            <p className="text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
              {tOps("ops.settings.providers.filterEmpty")}
            </p>
            {providerFilter.trim() && (
              <ToneButton variant="ghost" size="xs" onClick={() => onProviderFilterChange("")}>
                {tOps("ops.settings.providers.clearFilter")}
              </ToneButton>
            )}
          </div>
        ) : (
          visibleProviders.map((provider) => {
            const selected = !hasNewDraft && provider.id === effectiveSelectedId;
            const meta = lookupCatalogLogoMeta(provider, catalogMap);
            const displayName = provider.name || provider.slug;
            const healthLabel = t(healthLabelKey(provider.health_status));
            return (
              <ToneListCell
                key={provider.id}
                showChevron={false}
                onClick={() => onSelectProvider(provider.id, selected)}
                leadingIcon={
                  <ProviderLogo
                    providerKey={provider.provider_preset || provider.slug}
                    name={displayName}
                    iconPath={meta?.icon_path}
                    iconTone={meta?.icon_tone}
                    iconFrame={meta?.icon_frame}
                    size={20}
                    variant="duotone"
                  />
                }
                title={
                  <span
                    className={toneCn(
                      "text-[length:var(--tone-text-caption)] font-medium",
                      provider.enabled ? "text-[var(--tone-ink)]" : "text-[var(--tone-ink-muted)]",
                    )}
                  >
                    {displayName}
                  </span>
                }
                trailing={
                  <span className="inline-flex shrink-0 items-center gap-1.5">
                    <span
                      title={healthLabel}
                      aria-label={healthLabel}
                      className="inline-flex shrink-0 items-center"
                    >
                      <ToneStatusIcon tone={healthStatusTone(provider.health_status)} size={13} />
                    </span>
                    <ChevronRight
                      className="h-3.5 w-3.5 shrink-0 text-[var(--tone-ink-faint)] lg:hidden"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                      aria-hidden="true"
                    />
                  </span>
                }
                className={toneCn(
                  "min-h-[46px] px-3 py-2",
                  selected && "bg-[var(--tone-bg-selected)]",
                )}
              />
            );
          })
        )}
      </div>

      <div className="mt-auto space-y-2 border-t border-[var(--tone-border-subtle)] p-2.5">
        {sortedProviders.some((p) => p.enabled) && (
          <ToneButton
            variant="ghost"
            size="sm"
            className="tone-tabular w-full"
            loading={probingAllProviders !== null}
            onClick={onProbeAllProviders}
          >
            <Activity className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
            {probingAllProviders
              ? isZh
                ? `巡检中 ${probingAllProviders.done}/${probingAllProviders.total}`
                : `Checking ${probingAllProviders.done}/${probingAllProviders.total}`
              : isZh
                ? "全部提供商一键巡检"
                : "Check All Providers"}
          </ToneButton>
        )}
        <ToneButton variant="secondary" size="sm" className="w-full" onClick={onAddProvider}>
          <Plus className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
          {t("fabric.gw.addProvider")}
        </ToneButton>
      </div>
    </ToneCard>
  );
}
