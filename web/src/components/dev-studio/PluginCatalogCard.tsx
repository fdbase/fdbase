import { Link2, Lock } from "lucide-react";
import { createElement } from "react";

import type { BuiltinModuleItem } from "@/api/extensions-control";
import { ProviderLogo } from "@/components/ProviderLogo";
import { ToneBadge, type ToneBadgeTone } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneCard, ToneCardContent } from "@/components/ui/card";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneSwitch } from "@/components/ui/switch";
import { useI18n } from "@/lib/i18n";
import type { ExtensionCatalogItem } from "@/types";

import { canRegistryInstallItem, canRegistryUninstallItem } from "./extension-module-labels";
import {
  categoryIcon,
  humanizeSlot,
  humanizeTier,
  localizedDesc,
  localizedTitle,
  resolveCatalogStatusKind,
  resolvePluginLogoKey,
} from "./plugin-center-helpers";

export interface PluginCatalogCardProps {
  item: ExtensionCatalogItem;
  canManage: boolean;
  selectedSpaceSlug: string;
  builtinModule?: BuiltinModuleItem;
  togglingBuiltinSlug?: string | null;
  installingPackSlug: string | null;
  installingPluginSlug: string | null;
  uninstallingPluginSlug: string | null;
  onInspect: (item: ExtensionCatalogItem) => void;
  onConfigureChannel: (item: ExtensionCatalogItem) => void;
  onInstallPack: (item: ExtensionCatalogItem) => void;
  onInstallRegistryPlugin: (item: ExtensionCatalogItem) => void;
  onRequestUninstallPlugin: (item: ExtensionCatalogItem) => void;
  onToggleBuiltinModule?: (mod: BuiltinModuleItem, nextEnabled: boolean) => void;
  onOpenSkillsMcp: () => void;
}

export function PluginCatalogCard({
  item,
  canManage,
  selectedSpaceSlug,
  builtinModule,
  togglingBuiltinSlug,
  installingPackSlug,
  installingPluginSlug,
  uninstallingPluginSlug,
  onInspect,
  onConfigureChannel,
  onInstallPack,
  onInstallRegistryPlugin,
  onRequestUninstallPlugin,
  onToggleBuiltinModule,
  onOpenSkillsMcp,
}: PluginCatalogCardProps) {
  const { toneLocale, t } = useI18n();
  const logoKey = resolvePluginLogoKey(item);
  const title = localizedTitle(item, toneLocale);
  const desc = localizedDesc(item, toneLocale);
  const secretCount = item.secret_fields?.length ?? 0;
  const requiresPlugins = item.requires_plugins ?? [];
  const resolvedStatus = resolveCatalogStatusKind(item);
  const statusTone: ToneBadgeTone = resolvedStatus.tone;
  const statusText =
    resolvedStatus.kind === "connected"
      ? t("ext.center.statusConnected")
      : resolvedStatus.kind === "configured"
        ? t("ext.center.statusConfigured", { count: resolvedStatus.configuredCount })
        : resolvedStatus.kind === "available"
          ? t("ext.center.statusAvailable")
          : resolvedStatus.kind === "healthy"
            ? t("ext.center.statusHealthy")
            : resolvedStatus.kind === "degraded"
              ? t("ext.center.statusDegraded")
              : resolvedStatus.kind === "pack"
                ? "SQPKG"
                : resolvedStatus.kind === "theme"
                  ? t("ext.center.themeBadge")
                  : resolvedStatus.kind === "enabled"
                    ? t("common.enabled")
                    : t("common.disabled");
  const certLabel =
    item.certification === "gold"
      ? t("ext.center.certGold")
      : item.certification === "silver"
        ? t("ext.center.certSilver")
        : item.certification === "community"
          ? t("ext.center.certCommunity")
          : null;

  const showRegistryInstall = canManage && canRegistryInstallItem(item);
  const showRegistryUninstall = canManage && canRegistryUninstallItem(item);
  const isInstalling = installingPluginSlug === item.slug;
  const isUninstalling = uninstallingPluginSlug === item.slug;

  return (
    <ToneCard className="tone-card-interactive h-full min-w-0">
      <ToneCardContent className="flex h-full min-w-0 flex-col justify-between gap-3 p-4">
        <div className="space-y-2">
          <div className="flex items-start justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2">
              {logoKey ? (
                <ProviderLogo providerKey={logoKey} name={title} size={18} variant="duotone" />
              ) : (
                createElement(categoryIcon(item.category), {
                  className: "h-4 w-4 shrink-0 text-[var(--tone-ink-secondary)]",
                  strokeWidth: TONE_ICON_STROKE,
                  absoluteStrokeWidth: true,
                })
              )}
              <span className="truncate text-[length:var(--tone-text-caption)] font-semibold text-[var(--tone-ink)]">
                {title}
              </span>
            </div>
            <span className="inline-flex shrink-0 items-center">
              <ToneBadge tone={statusTone}>{statusText}</ToneBadge>
            </span>
          </div>

          {desc && (
            <p className="tn-prose-cjk line-clamp-2 text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
              {desc}
            </p>
          )}

          <div className="flex flex-wrap items-center gap-1.5">
            <ToneBadge tone="neutral" className="font-mono">
              {item.slug}
            </ToneBadge>
            {item.version && (
              <ToneBadge tone="neutral" className="tone-tabular font-mono">
                v{item.version}
              </ToneBadge>
            )}
            {item.tier && <ToneBadge tone="neutral">{humanizeTier(item.tier, t)}</ToneBadge>}
            {certLabel && (
              <ToneBadge tone={item.certification === "gold" ? "success" : "neutral"}>
                {certLabel}
              </ToneBadge>
            )}
            {(item.slots ?? []).slice(0, 3).map((slot) => (
              <ToneBadge key={slot} tone="neutral">
                {humanizeSlot(slot, t)}
              </ToneBadge>
            ))}
            {requiresPlugins.length > 0 && (
              <ToneBadge
                tone="warning"
                icon={<Link2 strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />}
              >
                {t("ext.center.requiresPluginsLabel", { deps: requiresPlugins.join(", ") })}
              </ToneBadge>
            )}
            {secretCount > 0 && (
              <ToneBadge tone="neutral" className="inline-flex items-center gap-1">
                <Lock className="h-3 w-3" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                {t("ext.center.secretCount", { count: secretCount })}
              </ToneBadge>
            )}
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-end gap-1.5 border-t border-[var(--tone-border-subtle)] pt-2.5">
          {(item.config_schema || item.manifest) && (
            <ToneButton variant="ghost" size="xs" onClick={() => onInspect(item)}>
              {t("ext.center.inspectBtn")}
            </ToneButton>
          )}

          {item.category === "channel" && (
            <ToneButton variant="secondary" size="xs" onClick={() => onConfigureChannel(item)}>
              {t("ext.center.configureChannelBtn")}
            </ToneButton>
          )}

          {item.category === "pack" && (
            <ToneButton
              variant="secondary"
              size="xs"
              loading={installingPackSlug === item.slug}
              disabled={!selectedSpaceSlug || Boolean(installingPackSlug)}
              onClick={() => onInstallPack(item)}
            >
              {installingPackSlug === item.slug
                ? t("ext.center.installingPack")
                : t("ext.center.installPackBtn")}
            </ToneButton>
          )}

          {showRegistryInstall && item.category !== "pack" && (
            <ToneButton
              variant="primary"
              size="xs"
              loading={isInstalling}
              disabled={Boolean(installingPluginSlug) || Boolean(uninstallingPluginSlug)}
              onClick={() => onInstallRegistryPlugin(item)}
            >
              {isInstalling ? t("ext.center.installingPlugin") : t("ext.center.installPluginBtn")}
            </ToneButton>
          )}

          {showRegistryUninstall && (
            <ToneButton
              variant="ghost"
              size="xs"
              loading={isUninstalling}
              disabled={Boolean(installingPluginSlug) || Boolean(uninstallingPluginSlug)}
              onClick={() => onRequestUninstallPlugin(item)}
            >
              {isUninstalling
                ? t("ext.center.uninstallingPlugin")
                : t("ext.center.uninstallPluginBtn")}
            </ToneButton>
          )}

          {(item.category === "skill" || item.category === "mcp") && (
            <ToneButton variant="secondary" size="xs" onClick={onOpenSkillsMcp}>
              {t("ext.center.manageInTabBtn")}
            </ToneButton>
          )}

          {builtinModule && onToggleBuiltinModule && (
            <div className="inline-flex items-center gap-2">
              {builtinModule.core_locked && (
                <ToneBadge tone="neutral">{t("ext.center.builtinCoreLocked")}</ToneBadge>
              )}
              <ToneSwitch
                size="sm"
                locale={toneLocale}
                checked={builtinModule.enabled}
                disabled={
                  builtinModule.core_locked ||
                  !canManage ||
                  togglingBuiltinSlug === builtinModule.slug
                }
                aria-label={t("ext.center.builtinToggleAria", { name: title })}
                onCheckedChange={(checked) => onToggleBuiltinModule(builtinModule, checked)}
              />
            </div>
          )}
        </div>
      </ToneCardContent>
    </ToneCard>
  );
}
