/**
 * PluginStoreCard — Single unified VS Code-inspired plugin card used everywhere across
 * the Plugin Marketplace (All, category tabs, Installed, Search results, and recursive
 * sub-plugin lists inside a parent plugin's detail page).
 *
 * Strict Plugin Contract:
 * - Identical facade for every plugin (Core parent, Core child, Extension, Theme, Language Pack):
 *   Icon + Title (+ subtle meta) + One-line description + Single Install / Uninstall button.
 * - Zero per-kind layout overrides, zero inline switches, zero bespoke action verbs.
 * - Clicking the card opens the unified `PluginDetailView` for inspection and configuration.
 *
 * Strictly obeys NSH fine-grained reactivity (never destructures `props`, zero nested Buttons).
 */
import { type JSX, Text, View } from "nsh";
import { Button } from "nsh/base";
import { resolvedLocale, t } from "../../lib/i18n";
import type { StorePluginItem } from "../../lib/pluginCatalog";
import { PluginIcon, ToneBadge, ToneButton } from "../../ui";
import { AGENT_MOTION, G2 } from "../agent/motionPresets";

export interface PluginStoreCardProps {
  item: StorePluginItem;
  childCount?: number;
  installedChildCount?: number;
  busy?: boolean;
  onSelect: (item: StorePluginItem) => void;
  onInstall: (item: StorePluginItem) => void;
  onUninstall: (item: StorePluginItem) => void;
}

export function PluginStoreCard(props: PluginStoreCardProps): JSX.Element {
  const isZh = () => resolvedLocale() === "zh-CN";
  const isInheritedOff = () => Boolean(props.item.inheritedDisabled);
  const isInstalled = () => Boolean(props.item.installed);
  const isActivePack = () =>
    Boolean(props.item.isActiveTheme || props.item.localePack?.isActive);
  const hasChildren = () => (props.childCount ?? 0) > 0;

  const uninstallGuardTooltip = (): string | undefined => {
    if (props.item.canUninstall) return undefined;
    if (props.item.kind === "locale") {
      return t("settings.plugins.locale.lastLocaleGuard");
    }
    if (props.item.kind === "theme") {
      return isZh() ? "至少需保留一个已安装主题" : "Keep at least one installed theme";
    }
    return undefined;
  };

  return (
    <View
      style={{ ...G2, ...AGENT_MOTION.hover }}
      testID={`plugin-card-${props.item.slug}`}
      class={`flex-1 min-w-0 rounded-[12px] border border-border bg-surface/55 hover:bg-tint-field px-3.5 py-3 flex-row items-center gap-3 ${
        isInheritedOff() ? "opacity-55" : ""
      }`}
    >
      {/* Clickable Plugin Facade -> Opens Unified Detail View */}
      <Button
        testID={`plugin-card-open-${props.item.slug}`}
        accessibilityLabel={props.item.title}
        onPress={() => props.onSelect(props.item)}
        class="flex-1 min-w-0 flex-row items-center gap-3 bg-transparent"
      >
        <PluginIcon
          id={props.item.id}
          slug={props.item.slug}
          moduleId={props.item.moduleId}
          iconKey={props.item.iconKey}
          category={props.item.kind}
          glyph={props.item.localePack?.scriptGlyph}
          active={isActivePack()}
          size="md"
        />

        <View class="flex-1 min-w-0 gap-0.5">
          <View class="flex-row items-center gap-1.5 min-w-0">
            <Text class="text-base font-medium text-foreground truncate">
              {props.item.title}
            </Text>
            <If when={isActivePack()}>
              <ToneBadge
                label={isZh() ? "使用中" : "Active"}
                tone="accent"
              />
            </If>
            <If when={hasChildren()}>
              <Text
                testID={`plugin-card-children-count-${props.item.slug}`}
                class="text-xs text-ink-tertiary shrink-0 tabular-nums"
              >
                {isZh()
                  ? `${props.installedChildCount ?? 0}/${props.childCount} 子插件`
                  : `${props.installedChildCount ?? 0}/${props.childCount} sub-plugins`}
              </Text>
            </If>
            <If when={isInheritedOff()}>
              <Text class="text-xs text-ink-tertiary shrink-0">
                {isZh() ? "随父插件卸载" : "Parent uninstalled"}
              </Text>
            </If>
          </View>
          <Text class="text-xs text-ink-tertiary truncate">
            {props.item.tagline || props.item.runtimeLabel}
          </Text>
        </View>
      </Button>

      {/* Single Uniform Lifecycle Button: Install / Uninstall */}
      <View class="shrink-0">
        <If
          when={isInstalled()}
          else={
            <ToneButton
              variant="primary"
              size="sm"
              testID={`plugin-install-${props.item.slug}`}
              busy={Boolean(props.busy)}
              disabled={Boolean(props.busy) || isInheritedOff()}
              tooltip={
                isInheritedOff()
                  ? isZh()
                    ? "请先安装父插件"
                    : "Install the parent plugin first"
                  : undefined
              }
              accessibilityLabel={`${t("settings.plugins.locale.install")} ${props.item.title}`}
              label={t("settings.plugins.locale.install")}
              onPress={() => props.onInstall(props.item)}
            />
          }
        >
          <ToneButton
            variant="secondary"
            size="sm"
            testID={`plugin-uninstall-${props.item.slug}`}
            busy={Boolean(props.busy)}
            disabled={Boolean(props.busy) || !props.item.canUninstall}
            tooltip={uninstallGuardTooltip()}
            accessibilityLabel={`${t("settings.plugins.locale.uninstall")} ${props.item.title}`}
            label={t("settings.plugins.locale.uninstall")}
            onPress={() => props.onUninstall(props.item)}
          />
        </If>
      </View>
    </View>
  );
}
