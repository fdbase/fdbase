/**
 * PluginStoreCard — App Store-inspired borderless 2-column hover row for a single marketplace item.
 *
 * Visual discipline:
 * - Default state: transparent background, zero border (`bg-transparent rounded-[12px] px-3 py-2.5`).
 * - Hover state: soft rounded tint surface (`hover:bg-tint-field`).
 * - Clicking the whole left body opens the detail page — zero redundant per-row `···` buttons.
 * - Right sibling action slot keeps a single crisp action tailored to `mode`:
 *   - `discover` (default): Open / Enable / Deploy / Apply / Get pill button (switches for MCP/Skills).
 *   - `manage`: high-contrast `<ToneSwitch />` + optional quiet `Open` button.
 *
 * Strictly obeys NSH fine-grained reactivity (never destructures `props`, zero nested Buttons).
 */
import { type JSX, Text, View } from "nsh";
import { Button } from "nsh/base";
import { resolvedLocale, t } from "../../lib/i18n";
import type { StorePluginItem } from "../../lib/pluginCatalog";
import { PluginIcon, ToneSwitch } from "../../ui";
import { AGENT_MOTION } from "../agent/motionPresets";

export interface PluginStoreCardProps {
  item: StorePluginItem;
  mode?: "discover" | "manage";
  busy?: boolean;
  onSelect: (item: StorePluginItem) => void;
  onToggle?: (item: StorePluginItem, enabled: boolean) => void;
  onOpenRoute?: (item: StorePluginItem) => void;
  onDeployTemplate?: (item: StorePluginItem) => void;
  onApplyTheme?: (item: StorePluginItem) => void;
  onInstallLocale?: (item: StorePluginItem) => void;
  onUninstallLocale?: (item: StorePluginItem) => void;
  onApplyLocale?: (item: StorePluginItem) => void;
}

export function PluginStoreCard(props: PluginStoreCardProps): JSX.Element {
  const isManageMode = () => props.mode === "manage";
  const isInheritedOff = () => Boolean(props.item.inheritedDisabled);
  const effectiveOn = () => props.item.effectiveEnabled ?? props.item.enabled;
  const switchChecked = () => props.item.selfEnabled ?? props.item.enabled;
  const canOpenWorkspace = () => Boolean(effectiveOn() && props.item.openRoute);
  const hasHealthWarning = () => Boolean(props.item.healthWarning);
  const modelCount = () => props.item.dataModels?.length ?? 0;
  const healthDotClass = () =>
    props.item.mcpServer?.circuit_open_until
      ? "w-1.5 h-1.5 rounded-full shrink-0 bg-warning"
      : "w-1.5 h-1.5 rounded-full shrink-0 bg-destructive";
  const cardTagline = () => {
    const pack = props.item.localePack;
    if (pack && pack.installed && !pack.canUninstall) {
      return `${props.item.tagline} · ${t("settings.plugins.locale.lastLocaleGuard")}`;
    }
    return props.item.tagline;
  };

  const showSwitch = () => {
    if (!props.item.toggleable) return false;
    if (isManageMode()) return true;
    // In Discover / browse channels, MCP & Skills keep inline switches; Core uses a single pill CTA.
    return props.item.kind === "mcp" || props.item.kind === "skill";
  };

  return (
    <View
      style={AGENT_MOTION.hover}
      testID={`plugin-card-${props.item.slug}`}
      class={`flex-1 min-w-0 rounded-[12px] bg-transparent hover:bg-tint-field px-3 py-2.5 flex-row items-center gap-3 ${
        isInheritedOff() ? "opacity-50" : ""
      }`}
    >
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
          active={props.item.localePack?.isActive}
          size="md"
        />
        <View class="flex-1 min-w-0 gap-0.5">
          <View class="flex-row items-center gap-1.5 min-w-0">
            <Text class="text-base font-semibold text-foreground truncate">
              {props.item.title}
            </Text>
            <If when={hasHealthWarning()}>
              <View class={healthDotClass()} />
            </If>
            <If when={props.item.kind === "template" && modelCount() > 0}>
              <Text class="text-xs text-ink-tertiary shrink-0 tabular-nums">
                {t("settings.plugins.templateTablesCount", { count: modelCount() })}
              </Text>
            </If>
            <If when={isInheritedOff()}>
              <Text class="text-xs text-ink-tertiary shrink-0">
                {resolvedLocale() === "zh-CN" ? "随父模块停用" : "Inherited off"}
              </Text>
            </If>
          </View>
          <Text class="text-sm text-ink-secondary truncate">
            {cardTagline()}
          </Text>
        </View>
      </Button>

      <View class="shrink-0 flex-row items-center gap-2">
        {/* Core module in Discover mode: single clean Open / Enable pill */}
        <If when={props.item.kind === "core" && !showSwitch()}>
          <If
            when={effectiveOn()}
            else={
              <Button
                testID={`plugin-enable-${props.item.slug}`}
                accessibilityLabel={`${t("settings.plugins.action.enable")} ${props.item.title}`}
                disabled={Boolean(props.busy) || isInheritedOff()}
                style={AGENT_MOTION.hover}
                onPress={() => props.onToggle?.(props.item, true)}
                class="min-h-7 px-3 py-0.5 rounded-full bg-tint-field hover:bg-tint-strong items-center justify-center"
              >
                <Text class="text-sm font-medium text-foreground">
                  {t("settings.plugins.action.get")}
                </Text>
              </Button>
            }
          >
            <If
              when={Boolean(props.item.openRoute)}
              else={
                <Text class="text-xs font-medium text-ink-tertiary px-1.5">
                  {t("settings.plugins.status.enabled")}
                </Text>
              }
            >
              <Button
                testID={`plugin-open-route-${props.item.slug}`}
                accessibilityLabel={`${t("common.open")} ${props.item.title}`}
                style={AGENT_MOTION.hover}
                onPress={() => props.onOpenRoute?.(props.item)}
                class="min-h-7 px-3 py-0.5 rounded-full bg-tint-field hover:bg-tint-strong items-center justify-center"
              >
                <Text class="text-sm font-medium text-foreground">{t("common.open")}</Text>
              </Button>
            </If>
          </If>
        </If>

        {/* Manage mode or MCP/Skill: optional quiet Open + ToneSwitch */}
        <If when={showSwitch()}>
          <If when={canOpenWorkspace()}>
            <Button
              testID={`plugin-open-route-${props.item.slug}`}
              accessibilityLabel={`${t("common.open")} ${props.item.title}`}
              style={AGENT_MOTION.hover}
              onPress={() => props.onOpenRoute?.(props.item)}
              class="min-h-7 px-2.5 py-0.5 rounded-full bg-tint-field hover:bg-tint-strong items-center justify-center"
            >
              <Text class="text-sm font-medium text-foreground">{t("common.open")}</Text>
            </Button>
          </If>
          <ToneSwitch
            size="sm"
            checked={switchChecked()}
            disabled={Boolean(props.busy) || isInheritedOff()}
            testID={`plugin-switch-${props.item.slug}`}
            accessibilityLabel={t("settings.plugins.toggleA11y", { name: props.item.title })}
            onChange={(checked) => props.onToggle?.(props.item, checked)}
          />
        </If>

        {/* Local CLI Harness: single Open pill */}
        <If when={props.item.kind === "harness" && canOpenWorkspace()}>
          <Button
            testID={`plugin-open-route-${props.item.slug}`}
            accessibilityLabel={`${t("common.open")} ${props.item.title}`}
            style={AGENT_MOTION.hover}
            onPress={() => props.onOpenRoute?.(props.item)}
            class="min-h-7 px-3 py-0.5 rounded-full bg-tint-field hover:bg-tint-strong items-center justify-center"
          >
            <Text class="text-sm font-medium text-foreground">{t("common.open")}</Text>
          </Button>
        </If>

        {/* Declarative Template: single Deploy / Open / Deployed pill */}
        <If when={!props.item.toggleable && props.item.kind === "template"}>
          <If
            when={props.item.status === "installed"}
            else={
              <Button
                testID={`plugin-deploy-${props.item.slug}`}
                accessibilityLabel={`${t("settings.plugins.action.deploy")} ${props.item.title}`}
                disabled={Boolean(props.busy)}
                style={AGENT_MOTION.hover}
                onPress={() => props.onDeployTemplate?.(props.item)}
                class="min-h-7 px-3 py-0.5 rounded-full bg-tint-field hover:bg-tint-strong items-center justify-center"
              >
                <Text class="text-sm font-medium text-foreground">
                  {props.busy
                    ? t("settings.plugins.action.deploying")
                    : t("settings.plugins.action.deploy")}
                </Text>
              </Button>
            }
          >
            <If
              when={Boolean(props.item.openRoute)}
              else={
                <Text class="text-xs font-medium text-ink-tertiary px-1.5">
                  {t("settings.plugins.action.deployed")}
                </Text>
              }
            >
              <Button
                testID={`plugin-open-route-${props.item.slug}`}
                accessibilityLabel={`${t("common.open")} ${props.item.title}`}
                style={AGENT_MOTION.hover}
                onPress={() => props.onOpenRoute?.(props.item)}
                class="min-h-7 px-3 py-0.5 rounded-full bg-tint-field hover:bg-tint-strong items-center justify-center"
              >
                <Text class="text-sm font-medium text-foreground">{t("common.open")}</Text>
              </Button>
            </If>
          </If>
        </If>

        {/* Tone Theme (fallback row when shown in search results) */}
        <If when={!props.item.toggleable && props.item.kind === "theme"}>
          <If
            when={Boolean(props.item.isActiveTheme)}
            else={
              <Button
                testID={`plugin-apply-theme-${props.item.slug}`}
                accessibilityLabel={`${t("settings.plugins.action.applyTheme")} ${props.item.title}`}
                style={AGENT_MOTION.hover}
                onPress={() => props.onApplyTheme?.(props.item)}
                class="min-h-7 px-3 py-0.5 rounded-full bg-tint-field hover:bg-tint-strong items-center justify-center"
              >
                <Text class="text-sm font-medium text-foreground">
                  {t("settings.plugins.action.applyTheme")}
                </Text>
              </Button>
            }
          >
            <Text
              testID={`plugin-theme-active-${props.item.slug}`}
              class="text-xs font-medium text-ink-secondary px-1.5"
            >
              {t("settings.plugins.action.activeTheme")}
            </Text>
          </If>
        </If>

        {/* Declarative Language Pack: equal Install / Use Language / Active / Uninstall */}
        <If when={!props.item.toggleable && props.item.kind === "locale" && Boolean(props.item.localePack)}>
          <If
            when={Boolean(props.item.localePack?.installed)}
            else={
              <Button
                testID={`plugin-install-locale-${props.item.slug}`}
                accessibilityLabel={`${t("settings.plugins.locale.install")} ${props.item.title}`}
                style={AGENT_MOTION.hover}
                onPress={() => props.onInstallLocale?.(props.item)}
                class="min-h-7 px-3 py-0.5 rounded-full bg-tint-field hover:bg-tint-strong items-center justify-center"
              >
                <Text class="text-sm font-medium text-foreground">
                  {t("settings.plugins.locale.install")}
                </Text>
              </Button>
            }
          >
            <View class="flex-row items-center gap-1.5">
              <If
                when={Boolean(props.item.localePack?.isActive)}
                else={
                  <Button
                    testID={`plugin-apply-locale-${props.item.slug}`}
                    accessibilityLabel={`${t("settings.plugins.locale.useNow")} ${props.item.title}`}
                    style={AGENT_MOTION.hover}
                    onPress={() => props.onApplyLocale?.(props.item)}
                    class="min-h-7 px-3 py-0.5 rounded-full bg-tint-field hover:bg-tint-strong items-center justify-center"
                  >
                    <Text class="text-sm font-medium text-foreground">
                      {t("settings.plugins.locale.useNow")}
                    </Text>
                  </Button>
                }
              >
                <Text
                  testID={`plugin-locale-active-${props.item.slug}`}
                  class="text-xs font-medium text-ink-secondary px-1.5"
                >
                  {t("settings.plugins.locale.active")}
                </Text>
              </If>
              <Button
                testID={`plugin-uninstall-locale-${props.item.slug}`}
                accessibilityLabel={
                  props.item.localePack?.canUninstall
                    ? `${t("settings.plugins.locale.uninstall")} ${props.item.title}`
                    : t("settings.plugins.locale.lastLocaleGuard")
                }
                disabled={!props.item.localePack?.canUninstall}
                style={AGENT_MOTION.hover}
                onPress={() => props.onUninstallLocale?.(props.item)}
                class={`min-h-7 px-2.5 py-0.5 rounded-full items-center justify-center ${
                  props.item.localePack?.canUninstall
                    ? "bg-transparent hover:bg-tint-field"
                    : "bg-transparent opacity-40"
                }`}
              >
                <Text class="text-sm text-ink-secondary">
                  {t("settings.plugins.locale.uninstall")}
                </Text>
              </Button>
            </View>
          </If>
        </If>

        {/* Sidecar Plugin: Get / Connected */}
        <If when={!props.item.toggleable && props.item.kind === "plugin"}>
          <If
            when={props.item.status === "connected"}
            else={
              <Button
                testID={`plugin-action-${props.item.slug}`}
                accessibilityLabel={`${t("settings.plugins.action.get")} ${props.item.title}`}
                style={AGENT_MOTION.hover}
                onPress={() => props.onSelect(props.item)}
                class="min-h-7 px-3 py-0.5 rounded-full bg-tint-field hover:bg-tint-strong items-center justify-center"
              >
                <Text class="text-sm font-medium text-foreground">
                  {t("settings.plugins.action.get")}
                </Text>
              </Button>
            }
          >
            <Text
              testID={`plugin-connected-${props.item.slug}`}
              class="text-xs font-medium text-ink-secondary px-1.5"
            >
              {t("settings.plugins.status.connected")}
            </Text>
          </If>
        </If>
      </View>
    </View>
  );
}
