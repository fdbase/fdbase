/**
 * PluginDetailView — Editorial Apple Store × Craft book-page detail experience for every
 * plugin kind (Core parent, Core child, Third-party extension, Theme pack, Language pack).
 *
 * Visual & Emotional Anatomy:
 * 1. Ambient Header Band with crisp bookbinding hairline seam (`border-b border-border`):
 *    - 5 Official Language Packs: `h-[224px]` full-bleed cultural postcard cover + colophon.
 *    - Theme Packs: `h-[132px]` quiet theme-faithful matte band.
 *    - Core Modules & Extensions: `h-[136px]` serene `bg-surface` overlaid with a translucent
 *      Apple-style ambient radial aura SVG and whispering mood tag.
 * 2. Overlapping Stamp Icon (`-mt-[36px]`, `zIndex: 10`) anchoring header to reading column.
 * 3. Focused Action Header: Title, concise tagline, minimal metadata line, and direct
 *    primary CTA (`Open` / `Apply Theme` / `Use Now` / `Install`) + quiet `Uninstall`.
 * 4. Visual-First Story Flow: Natural overview prose, pure-native miniature product stage
 *    (`PluginDetailShowcase`), iconic 3-column Bento capability cards (`PluginDetailHighlights`),
 *    Locale book-quote specimen or Theme palette swatches, Included Sub-Plugins, iconic
 *    Configuration rows (`PluginDetailConfigSection`), and a whisper-quiet single-line Book
 *    Colophon (`PluginDetailColophon`).
 *
 * Strictly obeys NSH fine-grained reactivity (never destructures `props`, zero nested Buttons)
 * and the Strict Two-Tier UI Weight Charter (Regular 400 + Medium 500 only).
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
import {
  pickPluginCoverCaption,
  resolveHeaderPillPalette,
  resolvePluginAura,
  resolvePluginCover,
  resolvePluginHeaderBand,
} from "./pluginCovers";
import { PluginDetailColophon, PluginDetailPermissionModal } from "./PluginDetailColophon";
import { PluginDetailConfigSection } from "./PluginDetailConfigSection";
import { PluginDetailHighlights } from "./PluginDetailHighlights";
import { PluginDetailShowcase } from "./PluginDetailShowcase";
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
  const aura = () => (hasCover() ? null : resolvePluginAura(props.item));
  const headerBand = () => resolvePluginHeaderBand(props.item);
  const isDarkScheme = () => colorScheme() === "dark";
  const isDarkCover = () => cover()?.tone === "dark";
  const useDarkGlassPill = () =>
    hasCover() ? isDarkCover() : headerBand().forceDarkControls || isDarkScheme();

  const parentPlugin = () => resolveParentPlugin(props.item, props.allItems);
  const childPlugins = () => resolveChildPlugins(props.item, props.allItems);
  const installedChildCount = () => childPlugins().filter((c) => c.installed).length;
  const isInheritedOff = () => Boolean(props.item.inheritedDisabled);
  const isActivePack = () =>
    Boolean(props.item.isActiveTheme || props.item.localePack?.isActive);
  const showHeaderPermissionsBtn = () => props.item.kind === "plugin";

  const canOpenDirectly = () =>
    Boolean(
      props.item.installed &&
        !isInheritedOff() &&
        props.item.kind === "core" &&
        props.item.openRoute &&
        props.onOpenRoute,
    );
  const canApplyThemeDirectly = () =>
    Boolean(
      props.item.installed &&
        props.item.kind === "theme" &&
        !props.item.isActiveTheme &&
        props.onApplyTheme,
    );
  const canApplyLocaleDirectly = () =>
    Boolean(
      props.item.installed &&
        props.item.kind === "locale" &&
        props.item.localePack &&
        !props.item.localePack.isActive &&
        props.onApplyLocale,
    );

  const uninstallGuardTooltip = (): string | undefined => {
    if (props.item.canUninstall) return undefined;
    if (props.item.kind === "locale") return t("settings.plugins.locale.lastLocaleGuard");
    if (props.item.kind === "theme") {
      return isZh() ? "至少需保留一个已安装主题" : "Keep at least one installed theme";
    }
    return undefined;
  };

  const pill = () =>
    resolveHeaderPillPalette({
      hasCover: hasCover(),
      useDarkControls: useDarkGlassPill(),
      isDarkScheme: isDarkScheme(),
    });

  const coverBandStyle = () => {
    if (hasCover()) return undefined;
    const band = headerBand();
    const bg = isDarkScheme() ? band.darkBg : band.lightBg;
    return bg ? { backgroundColor: bg } : undefined;
  };

  const coverFrameClass = () => {
    const heightClass = hasCover()
      ? "h-[224px]"
      : aura() !== null
        ? "h-[136px]"
        : headerBand().heightClass;
    const edgeClass = props.fullBleed
      ? "border-b border-border"
      : "rounded-[14px] border border-border";
    return `relative w-full ${heightClass} ${edgeClass} overflow-hidden bg-surface`;
  };

  return (
    <View testID="plugin-detail-view" class="w-full">
      {/* 1. Full-Bleed Postcard Cover (5 official locales), Ambient Aura Band (Core/Ext), or Theme Matte Band */}
      <View
        testID="plugin-detail-cover"
        style={coverBandStyle()}
        class={coverFrameClass()}
      >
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

          {/* Restful uniform dark-mode veil on bright covers */}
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

        {/* Translucent Apple-Style Ambient Aura SVG Overlay (Core & Extensions) */}
        <If when={!hasCover() && aura() !== null}>
          <Image
            src={aura()!.image}
            style={{
              position: "absolute",
              top: 0,
              left: 0,
              width: "100%",
              height: "100%",
              objectFit: "cover",
              pointerEvents: "none",
            }}
          />
        </If>

        {/* Top-Left Translucent Glass Pill: Back + Breadcrumb */}
        <View
          style={{
            ...G2,
            ...pill().surfaceStyle,
            position: "absolute",
            top: 14,
            left: 16,
            zIndex: 15,
            maxWidth: "85%",
          }}
          class="flex-row items-center gap-1 h-8 px-2 rounded-full border"
        >
          <Button
            testID="plugin-detail-back"
            accessibilityLabel={t("settings.plugins.action.backToStore")}
            style={AGENT_MOTION.hover}
            onPress={() => props.onBack()}
            class={`flex-row items-center gap-1 px-1.5 h-6 rounded-full bg-transparent shrink-0 ${pill().btnHoverClass}`}
          >
            <ToneIcon name="chevron-left" size={14} class={pill().iconTintClass} />
            <Text style={{ color: pill().inkColor }} class="text-sm">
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
                <Text style={{ color: pill().dividerColor }} class="text-xs">
                  /
                </Text>
                <Text
                  testID="plugin-detail-breadcrumb-group"
                  style={{ color: pill().mutedInkColor }}
                  class="text-sm truncate"
                >
                  {categoryBreadcrumbLabel(props.item.kind)}
                </Text>
              </View>
            }
          >
            <View class="flex-row items-center gap-1 pr-1.5 min-w-0">
              <Text style={{ color: pill().dividerColor }} class="text-xs">
                /
              </Text>
              <Button
                testID="plugin-detail-breadcrumb-root"
                onPress={() => props.onBackToRoot()}
                class={`px-1.5 h-6 rounded-full items-center justify-center bg-transparent shrink-0 ${pill().btnHoverClass}`}
              >
                <Text style={{ color: pill().mutedInkColor }} class="text-sm">
                  {t("settings.plugins.storeTitle")}
                </Text>
              </Button>
              <Text style={{ color: pill().dividerColor }} class="text-xs">
                /
              </Text>
              <Button
                testID="plugin-detail-breadcrumb-parent"
                onPress={() => {
                  const p = parentPlugin();
                  if (p) props.onSelectPlugin(p);
                }}
                class={`px-1.5 h-6 rounded-full items-center justify-center bg-transparent shrink-0 ${pill().btnHoverClass}`}
              >
                <Text style={{ color: pill().mutedInkColor }} class="text-sm truncate">
                  {parentPlugin()?.title ?? ""}
                </Text>
              </Button>
              <Text style={{ color: pill().dividerColor }} class="text-xs">
                /
              </Text>
              <Text style={{ color: pill().inkColor }} class="text-sm truncate">
                {props.item.title}
              </Text>
            </View>
          </If>
        </View>

        {/* Bottom-Right Whisper-Quiet Artistic Colophon Caption (Official Language Packs Only) */}
        <If when={hasCover()}>
          <View
            testID="plugin-detail-locale-landmark"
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
            class="px-2.5 py-1 rounded-full border"
          >
            <Text
              testID="plugin-detail-cover-caption"
              style={{
                color: isDarkCover() ? "rgba(242, 242, 245, 0.80)" : "rgba(30, 34, 43, 0.68)",
              }}
              class="text-xs"
            >
              {pickPluginCoverCaption(cover()!, resolvedLocale())}
            </Text>
          </View>
        </If>

        {/* Bottom-Right Whispering Emotional Mood Pill (Core & Extensions) */}
        <If when={!hasCover() && aura() !== null}>
          <View
            testID="plugin-detail-aura-mood"
            style={{
              position: "absolute",
              bottom: 12,
              right: 16,
              zIndex: 10,
              backgroundColor: isDarkScheme()
                ? "rgba(255, 255, 255, 0.06)"
                : "rgba(255, 255, 255, 0.72)",
              borderColor: isDarkScheme()
                ? "rgba(255, 255, 255, 0.10)"
                : "rgba(30, 34, 43, 0.08)",
              pointerEvents: "none",
            }}
            class="px-2.5 py-1 rounded-full border flex-row items-center gap-1.5"
          >
            <View
              style={{ backgroundColor: aura()!.accentHex }}
              class="w-1.5 h-1.5 rounded-full"
            />
            <Text class="text-xs text-ink-secondary">
              {isZh() ? aura()!.moodZh : aura()!.moodEn}
            </Text>
          </View>
        </If>
      </View>

      {/* 2. Centered Editorial Book Column (`max-w-[720px]`) */}
      <View
        class={
          props.fullBleed
            ? "max-w-[720px] w-full self-center px-8 pb-16"
            : "max-w-[720px] w-full self-center px-6 pb-12"
        }
      >
        {/* Overlapping Stamp Icon anchoring cover seam to crisp reading page */}
        <View
          testID="plugin-detail-icon-stamp"
          style={{ marginTop: -36, zIndex: 10 }}
          class="self-start mb-3"
        >
          <View style={G2} class="p-1.5 rounded-[18px] bg-background border border-border">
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

        {/* 3. Title, Minimal Metadata Line & Direct Action Cluster */}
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

            {/* Clean Editorial Metadata Line (stripped of repetitive technical jargon) */}
            <View
              testID="plugin-detail-developer"
              class="flex-row items-center gap-1.5 flex-wrap pt-0.5"
            >
              <Text testID="plugin-detail-spec-developer" class="text-xs text-ink-tertiary">
                {props.item.developer}
              </Text>
              <Text class="text-xs text-ink-tertiary">·</Text>
              <Text class="text-xs text-ink-tertiary tabular-nums">
                {props.item.version}
              </Text>
              <Text class="text-xs text-ink-tertiary">·</Text>
              <Text class="text-xs text-ink-tertiary">
                {props.item.runtimeLabel}
              </Text>
              <If when={props.item.kind === "plugin"}>
                <Text class="text-xs text-ink-tertiary">·</Text>
                <Text class="text-xs text-ink-tertiary">
                  {props.item.securityLabel}
                </Text>
              </If>
              <If when={Boolean(props.item.localePack)}>
                <Text class="text-xs text-ink-tertiary">·</Text>
                <Text class="text-xs text-ink-tertiary tabular-nums">
                  {isZh()
                    ? `${props.item.localePack!.entriesCount.toLocaleString("en-US")} 词条`
                    : `${props.item.localePack!.entriesCount.toLocaleString("en-US")} strings`}
                </Text>
                <Text class="text-xs text-ink-tertiary">·</Text>
                <Text class="text-xs text-ink-tertiary tabular-nums">
                  {formatPackageBytes(props.item.localePack!.sizeBytes)}
                </Text>
              </If>
            </View>
          </View>

          {/* Right Action Cluster: Direct Primary Action (Open / Apply / Install) + Quiet Secondary */}
          <View class="shrink-0 flex-row items-center gap-2 pt-0.5">
            <If when={showHeaderPermissionsBtn()}>
              <ToneButton
                variant="ghost"
                size="sm"
                testID="plugin-detail-permissions-btn"
                label={isZh() ? "权限审查" : "Permissions"}
                onPress={() => permDialogOpen.set(true)}
              />
            </If>

            <If when={canOpenDirectly()}>
              <ToneButton
                variant="primary"
                testID="plugin-detail-open-btn"
                label={t("common.open")}
                onPress={() => props.onOpenRoute?.(props.item)}
              />
            </If>

            <If when={canApplyThemeDirectly()}>
              <ToneButton
                variant="primary"
                testID="plugin-detail-apply-theme-btn"
                label={t("settings.plugins.action.applyTheme")}
                onPress={() => props.onApplyTheme?.(props.item)}
              />
            </If>

            <If when={canApplyLocaleDirectly()}>
              <ToneButton
                variant="primary"
                testID="plugin-detail-apply-locale-btn"
                busy={Boolean(props.busy)}
                disabled={Boolean(props.busy)}
                label={t("settings.plugins.locale.useNow")}
                onPress={() => props.onApplyLocale?.(props.item)}
              />
            </If>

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

        {/* 4. Visual-First Editorial Story: Warm Overview, Mini Product Stage & Iconic Bento Cards */}
        <View class="mt-6 pt-5 border-t border-border gap-4">
          <Text class="text-base text-foreground/85 leading-relaxed">
            {props.item.summary}
          </Text>

          {/* Pure-Native Miniature Product Stage (Core Modules & Theme Packs) */}
          <PluginDetailShowcase item={props.item} />

          {/* Iconic 3-Column Bento Capability Cards */}
          <PluginDetailHighlights item={props.item} />

          {/* Locale Pack Editorial Book-Quote Specimen */}
          <If when={props.item.kind === "locale" && Boolean(props.item.localePack)}>
            <LocalePackDetailSection pack={props.item.localePack!} />
          </If>

          {/* Theme Palette Specimen Swatches */}
          <If
            when={
              props.item.kind === "theme" &&
              Boolean(props.item.paletteSwatches && props.item.paletteSwatches.length > 0)
            }
          >
            <View testID="plugin-detail-palette" class="flex-row gap-3 pt-1">
              <Each of={props.item.paletteSwatches ?? []} key={(s) => s.token}>
                {(swatch) => (
                  <View class="flex-1 min-w-0 gap-1.5">
                    <View
                      style={{ ...G2, backgroundColor: swatch().hex, height: 36 }}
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

        {/* 5. Included Sub-Plugins */}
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

        {/* 6. Iconic Configuration Section (only real actionable settings — zero filler rows) */}
        <PluginDetailConfigSection
          item={props.item}
          parentPlugin={parentPlugin()}
          onSelectPlugin={props.onSelectPlugin}
        />

        {/* 7. Whisper-Quiet Book Colophon */}
        <PluginDetailColophon
          item={props.item}
          showPermissionsTrigger={!showHeaderPermissionsBtn()}
          onOpenPermissions={() => permDialogOpen.set(true)}
        />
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
