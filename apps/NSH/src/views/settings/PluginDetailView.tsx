/**
 * PluginDetailView — Serene Notion-style Editorial Book Page for every plugin kind
 * (Core parent, Core child, Third-party extension, Theme pack, and Language pack).
 *
 * Editorial Anatomy:
 * 1. True Full-Bleed Top Cover (`h-[224px]`) for all 16 official plugins with crisp
 *    bookbinding hairline seam (`border-b border-border`), dark-mode calm veil on bright
 *    covers, floating translucent Back/Breadcrumb pill, optional Hot Reload pill, and
 *    bottom-right artistic colophon caption (serene `h-[96px]` surface band for 3rd-party).
 * 2. Overlapping Stamp Icon (`-mt-[36px]`, `zIndex: 10`) anchoring cover to reading page.
 * 3. Centered Book-Column (`max-w-[720px]`) with Title, ONE primary action + quiet
 *    Permissions ghost link, and single refined editorial metadata line.
 * 4. Frameless, Breathable Narrative: About & highlights, Locale book-quote specimen or
 *    Theme palette swatches, Included Sub-Plugins, Configuration (only when installed /
 *    relevant), and a dignified small-type Book Colophon at the bottom.
 *
 * Strictly obeys NSH fine-grained reactivity (never destructures `props`, zero nested Buttons)
 * and the Two-Tier Weight Charter (zero `font-semibold`/`font-bold`).
 */
import { colorScheme, Image, type JSX, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { resolvedLocale, t } from "../../lib/i18n";
import {
  formatPackageBytes,
  resolveChildPlugins,
  resolveParentPlugin,
  type StorePluginItem,
  type StorePluginKind,
} from "../../lib/pluginCatalog";
import { PluginIcon, ToneBadge, ToneButton, ToneIcon } from "../../ui";
import { AGENT_MOTION, G2 } from "../agent/motionPresets";
import { LocalePackDetailSection } from "./LocalePackDetailSection";
import { pickPluginCoverCaption, resolvePluginCover } from "./pluginCovers";
import { PluginDetailColophon, PluginDetailPermissionModal } from "./PluginDetailColophon";
import { PluginDetailConfigSection } from "./PluginDetailConfigSection";
import { PluginStoreCard } from "./PluginStoreCard";

export interface PluginDetailViewProps {
  item: StorePluginItem;
  allItems: StorePluginItem[];
  /** True when mounted edge-to-edge in top-level `PluginsView`; false when embedded inside Settings. */
  fullBleed?: boolean;
  busy?: boolean;
  isBusy: (id: string) => boolean;
  onBack: () => void;
  onBackToRoot: () => void;
  onSelectPlugin: (item: StorePluginItem) => void;
  onInstall: (item: StorePluginItem) => void;
  onUninstall: (item: StorePluginItem) => void;
  onOpenRoute?: (item: StorePluginItem) => void;
  onHotReload?: () => void;
  hotReloading?: boolean;
  hotReloadStatus?: string;
  onApplyTheme?: (item: StorePluginItem) => void;
  onApplyLocale?: (item: StorePluginItem) => void;
}

function categoryBreadcrumbLabel(kind: StorePluginKind): string {
  switch (kind) {
    case "core":
      return t("settings.plugins.tab.core");
    case "plugin":
      return t("settings.plugins.tab.plugin");
    case "theme":
      return t("settings.plugins.tab.theme");
    case "locale":
      return t("settings.plugins.tab.locale");
  }
}

export function PluginDetailView(props: PluginDetailViewProps): JSX.Element {
  const isZh = () => resolvedLocale().toLowerCase().startsWith("zh");
  const permDialogOpen = signal(false);

  const cover = () => resolvePluginCover(props.item);
  const hasCover = () => cover() !== null;
  const isDarkScheme = () => colorScheme() === "dark";
  const isDarkCover = () => cover()?.tone === "dark";
  const useDarkGlassPill = () => (hasCover() ? isDarkCover() : isDarkScheme());

  const parentPlugin = () => resolveParentPlugin(props.item, props.allItems);
  const childPlugins = () => resolveChildPlugins(props.item, props.allItems);
  const installedChildCount = () => childPlugins().filter((c) => c.installed).length;
  const isInheritedOff = () => Boolean(props.item.inheritedDisabled);
  const isActivePack = () =>
    Boolean(props.item.isActiveTheme || props.item.localePack?.isActive);

  const uninstallGuardTooltip = (): string | undefined => {
    if (props.item.canUninstall) return undefined;
    if (props.item.kind === "locale") return t("settings.plugins.locale.lastLocaleGuard");
    if (props.item.kind === "theme") {
      return isZh() ? "至少需保留一个已安装主题" : "Keep at least one installed theme";
    }
    return undefined;
  };

  // Translucent floating glass styling tuned for warm/cool watercolor vs obsidian-dark covers
  const pillSurfaceStyle = () =>
    useDarkGlassPill()
      ? {
          backgroundColor: "rgba(18, 20, 26, 0.68)",
          borderColor: "rgba(255, 255, 255, 0.14)",
        }
      : {
          backgroundColor: "rgba(255, 253, 249, 0.78)",
          borderColor: "rgba(30, 34, 43, 0.10)",
        };

  const pillInkColor = () => (useDarkGlassPill() ? "#F2F2F5" : "#1E222B");
  const pillMutedInkColor = () =>
    useDarkGlassPill() ? "rgba(242, 242, 245, 0.72)" : "rgba(30, 34, 43, 0.64)";
  const pillDividerColor = () =>
    useDarkGlassPill() ? "rgba(242, 242, 245, 0.36)" : "rgba(30, 34, 43, 0.32)";
  const pillIconTintClass = () =>
    useDarkGlassPill()
      ? isDarkScheme()
        ? "tint-foreground"
        : "tint-background"
      : isDarkScheme()
        ? "tint-background"
        : "tint-foreground";
  const pillBtnHoverClass = () =>
    useDarkGlassPill() ? "hover:bg-white/15" : "hover:bg-black/5";

  const coverFrameClass = () => {
    const heightClass = hasCover() ? "h-[224px]" : "h-[96px]";
    const edgeClass = props.fullBleed
      ? "border-b border-border"
      : "rounded-[14px] border border-border";
    return `relative w-full ${heightClass} ${edgeClass} overflow-hidden bg-surface`;
  };

  return (
    <View testID="plugin-detail-view" class="w-full">
      {/* 1. Full-Bleed Watercolor Cover (16 official plugins) or Serene Quiet Band (3rd-party) */}
      <View testID="plugin-detail-cover" class={coverFrameClass()}>
        <If when={hasCover()}>
          <Image
            src={cover()!.image}
            style={{
              position: "absolute",
              top: 0,
              left: 0,
              width: "100%",
              height: "100%",
              objectFit: "cover",
            }}
          />

          {/* Restful uniform dark-mode veil on bright covers (zero gradient clash) */}
          <If when={isDarkScheme() && !isDarkCover()}>
            <View
              testID="plugin-detail-cover-dark-veil"
              style={{
                position: "absolute",
                top: 0,
                left: 0,
                right: 0,
                bottom: 0,
                backgroundColor: "rgba(7, 7, 8, 0.24)",
                pointerEvents: "none",
              }}
            />
          </If>
        </If>

        {/* Top-Left Translucent Glass Pill: Back + Breadcrumb */}
        <View
          style={{
            ...G2,
            ...pillSurfaceStyle(),
            position: "absolute",
            top: 14,
            left: 16,
            zIndex: 15,
            maxWidth: "70%",
          }}
          class="flex-row items-center gap-1 h-8 px-2 rounded-full border"
        >
          <Button
            testID="plugin-detail-back"
            accessibilityLabel={t("settings.plugins.action.backToStore")}
            style={AGENT_MOTION.hover}
            onPress={() => props.onBack()}
            class={`flex-row items-center gap-1 px-1.5 h-6 rounded-full bg-transparent shrink-0 ${pillBtnHoverClass()}`}
          >
            <ToneIcon name="chevron-left" size={14} class={pillIconTintClass()} />
            <Text style={{ color: pillInkColor() }} class="text-sm">
              {parentPlugin()
                ? isZh()
                  ? "返回上级"
                  : "Back"
                : t("settings.plugins.action.backToStore")}
            </Text>
          </Button>

          <If
            when={parentPlugin() !== null}
            else={
              <View class="flex-row items-center gap-1.5 pr-1.5 min-w-0">
                <Text style={{ color: pillDividerColor() }} class="text-xs">
                  /
                </Text>
                <Text
                  testID="plugin-detail-breadcrumb-group"
                  style={{ color: pillMutedInkColor() }}
                  class="text-sm truncate"
                >
                  {categoryBreadcrumbLabel(props.item.kind)}
                </Text>
              </View>
            }
          >
            <View class="flex-row items-center gap-1 pr-1.5 min-w-0">
              <Text style={{ color: pillDividerColor() }} class="text-xs">
                /
              </Text>
              <Button
                testID="plugin-detail-breadcrumb-root"
                onPress={() => props.onBackToRoot()}
                class={`px-1.5 h-6 rounded-full items-center justify-center bg-transparent shrink-0 ${pillBtnHoverClass()}`}
              >
                <Text style={{ color: pillMutedInkColor() }} class="text-sm">
                  {t("settings.plugins.storeTitle")}
                </Text>
              </Button>
              <Text style={{ color: pillDividerColor() }} class="text-xs">
                /
              </Text>
              <Button
                testID="plugin-detail-breadcrumb-parent"
                onPress={() => {
                  const p = parentPlugin();
                  if (p) props.onSelectPlugin(p);
                }}
                class={`px-1.5 h-6 rounded-full items-center justify-center bg-transparent shrink-0 ${pillBtnHoverClass()}`}
              >
                <Text style={{ color: pillMutedInkColor() }} class="text-sm truncate">
                  {parentPlugin()?.title ?? ""}
                </Text>
              </Button>
              <Text style={{ color: pillDividerColor() }} class="text-xs">
                /
              </Text>
              <Text style={{ color: pillInkColor() }} class="text-sm truncate">
                {props.item.title}
              </Text>
            </View>
          </If>
        </View>

        {/* Top-Right Compact Hot Reload Glass Pill (only when onHotReload is provided) */}
        <If when={Boolean(props.onHotReload)}>
          <View
            style={{
              position: "absolute",
              top: 14,
              right: 16,
              zIndex: 15,
            }}
            class="flex-row items-center gap-2"
          >
            <If when={Boolean(props.hotReloadStatus)}>
              <View
                style={{ ...G2, ...pillSurfaceStyle() }}
                class="h-8 px-2.5 rounded-full border items-center justify-center"
              >
                <Text
                  testID="plugin-detail-hot-reload-status"
                  style={{ color: pillMutedInkColor() }}
                  class="text-xs font-mono"
                >
                  {props.hotReloadStatus}
                </Text>
              </View>
            </If>
            <Button
              testID="plugin-detail-hot-reload-btn"
              disabled={Boolean(props.hotReloading)}
              accessibilityLabel={isZh() ? "热重载" : "Hot Reload"}
              style={{ ...G2, ...pillSurfaceStyle(), ...AGENT_MOTION.hover }}
              onPress={() => props.onHotReload?.()}
              class={`h-8 px-3 rounded-full border items-center justify-center ${pillBtnHoverClass()}`}
            >
              <Text style={{ color: pillInkColor() }} class="text-xs">
                {props.hotReloading
                  ? isZh()
                    ? "重载中…"
                    : "Reloading…"
                  : isZh()
                    ? "热重载"
                    : "Hot Reload"}
              </Text>
            </Button>
          </View>
        </If>

        {/* Bottom-Right Whisper-Quiet Artistic Colophon Caption */}
        <If when={hasCover()}>
          <View
            style={{
              position: "absolute",
              bottom: 12,
              right: 16,
              zIndex: 10,
              backgroundColor: isDarkCover()
                ? "rgba(18, 20, 26, 0.56)"
                : "rgba(255, 253, 249, 0.72)",
              borderColor: isDarkCover()
                ? "rgba(255, 255, 255, 0.12)"
                : "rgba(30, 34, 43, 0.08)",
              pointerEvents: "none",
            }}
            class="px-2.5 py-0.5 rounded-full border"
          >
            <Text
              testID={
                props.item.kind === "locale"
                  ? "plugin-detail-locale-landmark"
                  : "plugin-detail-cover-caption"
              }
              style={{
                color: isDarkCover()
                  ? "rgba(242, 242, 245, 0.84)"
                  : "rgba(30, 34, 43, 0.72)",
              }}
              class="text-xs tracking-wide"
            >
              {pickPluginCoverCaption(cover()!, resolvedLocale())}
            </Text>
          </View>
        </If>
      </View>

      {/* 2. Centered Book-Column Reading Flow */}
      <View
        class={
          props.fullBleed
            ? "max-w-[720px] w-full self-center px-8 pb-16"
            : "max-w-[720px] w-full self-center px-6 pb-12"
        }
      >
        {/* Notion Overlapping Stamp Icon anchoring cover seam to crisp reading page */}
        <View
          testID="plugin-detail-icon-stamp"
          style={{ marginTop: -36, zIndex: 10 }}
          class="self-start mb-3"
        >
          <View style={G2} class="p-1.5 rounded-[16px] bg-background border border-border">
            <PluginIcon
              id={props.item.id}
              slug={props.item.slug}
              moduleId={props.item.moduleId}
              iconKey={props.item.iconKey}
              category={props.item.kind}
              glyph={props.item.localePack?.scriptGlyph}
              active={isActivePack()}
              size="lg"
            />
          </View>
        </View>

        {/* 3. Title, Refined Metadata Line & Single Primary Action Row */}
        <View class="flex-row items-start justify-between gap-5">
          <View class="flex-1 min-w-0 gap-1.5">
            <View class="flex-row items-center gap-2 flex-wrap">
              <Text testID="plugin-detail-title" class="text-2xl font-medium text-foreground">
                {props.item.title}
              </Text>
              <If when={isActivePack()}>
                <ToneBadge label={isZh() ? "使用中" : "Active"} tone="accent" />
              </If>
              <If when={props.item.installed && !isActivePack() && !isInheritedOff()}>
                <ToneBadge label={t("settings.plugins.tab.installed")} tone="success" />
              </If>
              <If when={isInheritedOff()}>
                <ToneBadge label={isZh() ? "随父插件卸载" : "Parent uninstalled"} tone="warning" />
              </If>
            </View>

            <Text class="text-base text-ink-secondary leading-relaxed">
              {props.item.tagline}
            </Text>

            {/* Single Refined Editorial Metadata Line (replaces bulky 4-column Specs Box) */}
            <View
              testID="plugin-detail-developer"
              class="flex-row items-center gap-1.5 flex-wrap pt-1"
            >
              <Text testID="plugin-detail-spec-developer" class="text-sm text-ink-tertiary">
                {props.item.developer}
              </Text>
              <Text class="text-sm text-ink-tertiary">·</Text>
              <Text class="text-sm text-ink-tertiary tabular-nums">
                {props.item.version}
              </Text>
              <Text class="text-sm text-ink-tertiary">·</Text>
              <Text class="text-sm text-ink-tertiary">
                {props.item.runtimeLabel}
              </Text>
              <Text class="text-sm text-ink-tertiary">·</Text>
              <Text class="text-sm text-ink-tertiary">
                {props.item.securityLabel}
              </Text>
              <If when={Boolean(props.item.localePack)}>
                <Text class="text-sm text-ink-tertiary">·</Text>
                <Text class="text-sm text-ink-tertiary tabular-nums">
                  {isZh()
                    ? `${props.item.localePack!.entriesCount.toLocaleString("en-US")} 词条`
                    : `${props.item.localePack!.entriesCount.toLocaleString("en-US")} strings`}
                </Text>
                <Text class="text-sm text-ink-tertiary">·</Text>
                <Text class="text-sm text-ink-tertiary tabular-nums">
                  {formatPackageBytes(props.item.localePack!.sizeBytes)}
                </Text>
              </If>
            </View>
          </View>

          {/* Right Action Cluster: Quiet Ghost Permissions + ONE Primary Action Button */}
          <View class="shrink-0 flex-row items-center gap-1.5 pt-0.5">
            <ToneButton
              variant="ghost"
              size="sm"
              testID="plugin-detail-permissions-btn"
              label={isZh() ? "权限审查" : "Permissions"}
              onPress={() => permDialogOpen.set(true)}
            />

            <If
              when={props.item.installed}
              else={
                <ToneButton
                  variant="primary"
                  testID="plugin-detail-install-btn"
                  busy={Boolean(props.busy)}
                  disabled={Boolean(props.busy) || isInheritedOff()}
                  tooltip={
                    isInheritedOff()
                      ? isZh()
                        ? "请先安装父插件"
                        : "Install the parent plugin first"
                      : undefined
                  }
                  label={t("settings.plugins.locale.install")}
                  onPress={() => props.onInstall(props.item)}
                />
              }
            >
              <ToneButton
                variant="secondary"
                testID="plugin-detail-uninstall-btn"
                busy={Boolean(props.busy)}
                disabled={Boolean(props.busy) || !props.item.canUninstall}
                tooltip={uninstallGuardTooltip()}
                label={t("settings.plugins.locale.uninstall")}
                onPress={() => props.onUninstall(props.item)}
              />
            </If>
          </View>
        </View>

        {/* 4. Frameless Book Narrative: About / Overview, Highlights, Locale Specimen, Theme Palette */}
        <View class="mt-6 pt-5 border-t border-border gap-3.5">
          <Text class="text-base font-medium text-foreground">
            {t("settings.plugins.detail.overview")}
          </Text>
          <Text class="text-base text-foreground/85 leading-relaxed">
            {props.item.summary}
          </Text>

          <If when={Boolean(props.item.highlights && props.item.highlights.length > 0)}>
            <View class="gap-2.5 pt-1">
              <Each of={props.item.highlights ?? []} key={(h) => h}>
                {(bullet) => (
                  <View class="flex-row items-start gap-2.5">
                    <View class="pt-1">
                      <ToneIcon name="check" size={13} class="tint-ink-tertiary" />
                    </View>
                    <Text class="flex-1 text-base text-foreground/85 leading-relaxed">
                      {bullet()}
                    </Text>
                  </View>
                )}
              </Each>
            </View>
          </If>

          {/* Locale Pack Editorial Book-Quote Specimen */}
          <If when={props.item.kind === "locale" && Boolean(props.item.localePack)}>
            <LocalePackDetailSection pack={props.item.localePack!} />
          </If>

          {/* Theme Palette Specimen Swatches (unconditional preview directly on the open page) */}
          <If
            when={
              props.item.kind === "theme" &&
              Boolean(props.item.paletteSwatches && props.item.paletteSwatches.length > 0)
            }
          >
            <View testID="plugin-detail-palette" class="flex-row gap-3 pt-2">
              <Each of={props.item.paletteSwatches ?? []} key={(s) => s.token}>
                {(swatch) => (
                  <View class="flex-1 min-w-0 gap-1.5">
                    <View
                      style={{ ...G2, backgroundColor: swatch().hex, height: 40 }}
                      class="w-full rounded-[8px] border border-border"
                    />
                    <View class="gap-0.5">
                      <Text class="text-xs text-foreground truncate">{swatch().label}</Text>
                      <Text class="text-xs font-mono text-ink-tertiary truncate">
                        {swatch().token}
                      </Text>
                    </View>
                  </View>
                )}
              </Each>
            </View>
          </If>
        </View>

        {/* 5. Included Sub-Plugins (frameless list with subtle dividers reusing PluginStoreCard) */}
        <If when={childPlugins().length > 0}>
          <View testID="plugin-detail-children" class="mt-6 pt-5 border-t border-border gap-3">
            <View class="flex-row items-baseline justify-between gap-2">
              <Text class="text-base font-medium text-foreground">
                {isZh() ? "包含的子插件" : "Included Sub-Plugins"}
              </Text>
              <Text class="text-xs text-ink-tertiary tabular-nums">
                {isZh()
                  ? `已安装 ${installedChildCount()} / ${childPlugins().length}`
                  : `${installedChildCount()} / ${childPlugins().length} installed`}
              </Text>
            </View>

            <If when={!props.item.installed}>
              <View class="border-l-2 border-border pl-3.5 py-0.5">
                <Text class="text-sm text-ink-secondary">
                  {isZh()
                    ? "此父插件当前未安装；安装后以下已安装的子插件将一并恢复生效。"
                    : "This parent plugin is not installed; once installed, its sub-plugins become active."}
                </Text>
              </View>
            </If>

            <View class="-mx-4">
              <Each of={childPlugins()} key={(child) => child.id}>
                {(child, idx) => (
                  <PluginStoreCard
                    item={child()}
                    isLast={idx() === childPlugins().length - 1}
                    busy={props.isBusy(child().id)}
                    onSelect={props.onSelectPlugin}
                    onInstall={props.onInstall}
                    onUninstall={props.onUninstall}
                  />
                )}
              </Each>
            </View>
          </View>
        </If>

        {/* 6. Configuration Section (only when installed / parent guard / sidecar CLI command) */}
        <PluginDetailConfigSection
          item={props.item}
          parentPlugin={parentPlugin()}
          busy={props.busy}
          onSelectPlugin={props.onSelectPlugin}
          onInstall={props.onInstall}
          onOpenRoute={props.onOpenRoute}
          onApplyTheme={props.onApplyTheme}
          onApplyLocale={props.onApplyLocale}
        />

        {/* 7. Quiet Book Colophon (书尾版权页) */}
        <PluginDetailColophon item={props.item} />
      </View>

      {/* Sandbox Permission Review Modal */}
      <PluginDetailPermissionModal
        item={props.item}
        open={permDialogOpen()}
        inheritedDisabled={isInheritedOff()}
        onClose={() => permDialogOpen.set(false)}
        onApproveInstall={props.onInstall}
      />
    </View>
  );
}
