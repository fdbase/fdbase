/**
 * PluginStoreCard — ZCode-style borderless 2-column hover row for a single marketplace item.
 *
 * Visual discipline:
 * - Default state: transparent background, zero border (`bg-transparent rounded-[12px] px-3 py-2.5`).
 * - Hover state: soft rounded tint surface (`hover:bg-tint-field`).
 * - Left interactive `<Button>` wraps the 40×40 saturated `<PluginIcon size="md" />` + strictly 2 lines
 *   (title + optional 6px health dot + single-line truncated tagline; zero developer text noise).
 * - Right sibling action slot holds optional `打开` button, `···` detail trigger, and kind-aware
 *   `<ToneSwitch />`, one-click deploy/apply button, or compact status — zero nested Buttons.
 */
import { type JSX, Text, View } from "nsh";
import { Button } from "nsh/base";
import { resolvedLocale, t } from "../../lib/i18n";
import type { StorePluginItem } from "../../lib/pluginCatalog";
import { PluginIcon, ToneIcon, ToneSwitch } from "../../ui";
import { AGENT_MOTION } from "../agent/motionPresets";

export interface PluginStoreCardProps {
  item: StorePluginItem;
  busy?: boolean;
  onSelect: (item: StorePluginItem) => void;
  onToggle?: (item: StorePluginItem, enabled: boolean) => void;
  onOpenRoute?: (item: StorePluginItem) => void;
  onDeployTemplate?: (item: StorePluginItem) => void;
  onApplyTheme?: (item: StorePluginItem) => void;
}

export function PluginStoreCard(props: PluginStoreCardProps): JSX.Element {
  const isInheritedOff = () => Boolean(props.item.inheritedDisabled);
  const effectiveOn = () => props.item.effectiveEnabled ?? props.item.enabled;
  const switchChecked = () => props.item.selfEnabled ?? props.item.enabled;
  const canOpenWorkspace = () => Boolean(effectiveOn() && props.item.openRoute);
  const hasHealthWarning = () => Boolean(props.item.healthWarning);
  const healthDotClass = () =>
    props.item.mcpServer?.circuit_open_until
      ? "w-1.5 h-1.5 rounded-full shrink-0 bg-warning"
      : "w-1.5 h-1.5 rounded-full shrink-0 bg-destructive";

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
            <If when={isInheritedOff()}>
              <Text class="text-xs text-ink-tertiary shrink-0">
                {resolvedLocale() === "zh-CN" ? "随父插件停用" : "Inherited off"}
              </Text>
            </If>
          </View>
          <Text class="text-sm text-ink-secondary truncate">
            {props.item.tagline}
          </Text>
        </View>
      </Button>

      <View class="shrink-0 flex-row items-center gap-1.5">
        <If when={canOpenWorkspace()}>
          <Button
            testID={`plugin-open-route-${props.item.slug}`}
            accessibilityLabel={`${t("common.open")} ${props.item.title}`}
            style={AGENT_MOTION.hover}
            onPress={() => props.onOpenRoute?.(props.item)}
            class="min-h-7 px-2.5 py-0.5 rounded-[7px] bg-tint-field hover:bg-tint-strong items-center justify-center"
          >
            <Text class="text-sm font-medium text-foreground">{t("common.open")}</Text>
          </Button>
        </If>

        <Button
          testID={`plugin-more-${props.item.slug}`}
          accessibilityLabel={t("settings.plugins.action.detailsA11y", { name: props.item.title })}
          style={AGENT_MOTION.hover}
          onPress={() => props.onSelect(props.item)}
          class="h-7 w-7 rounded-[7px] bg-transparent hover:bg-tint-strong items-center justify-center"
        >
          <ToneIcon name="more-horizontal" size={15} class="tint-ink-tertiary" />
        </Button>

        {/* Toggleable items: Core modules, MCP servers, Space AI Skills */}
        <If when={props.item.toggleable}>
          <ToneSwitch
            size="sm"
            checked={switchChecked()}
            disabled={Boolean(props.busy) || isInheritedOff()}
            testID={`plugin-switch-${props.item.slug}`}
            accessibilityLabel={t("settings.plugins.toggleA11y", { name: props.item.title })}
            onChange={(checked) => props.onToggle?.(props.item, checked)}
          />
        </If>

        {/* Declarative Template: one-click deploy or quiet deployed indicator */}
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
                class="min-h-7 px-2.5 py-0.5 rounded-[7px] bg-tint-field hover:bg-tint-strong items-center justify-center"
              >
                <Text class="text-sm font-medium text-foreground">
                  {props.busy
                    ? t("settings.plugins.action.deploying")
                    : t("settings.plugins.action.deploy")}
                </Text>
              </Button>
            }
          >
            <Text class="text-sm text-ink-tertiary px-1">
              {t("settings.plugins.action.deployed")}
            </Text>
          </If>
        </If>

        {/* Tone Theme: one-click apply or quiet active indicator */}
        <If when={!props.item.toggleable && props.item.kind === "theme"}>
          <If
            when={Boolean(props.item.isActiveTheme)}
            else={
              <Button
                testID={`plugin-apply-theme-${props.item.slug}`}
                accessibilityLabel={`${t("settings.plugins.action.applyTheme")} ${props.item.title}`}
                style={AGENT_MOTION.hover}
                onPress={() => props.onApplyTheme?.(props.item)}
                class="min-h-7 px-2.5 py-0.5 rounded-[7px] bg-tint-field hover:bg-tint-strong items-center justify-center"
              >
                <Text class="text-sm font-medium text-foreground">
                  {t("settings.plugins.action.applyTheme")}
                </Text>
              </Button>
            }
          >
            <Text
              testID={`plugin-theme-active-${props.item.slug}`}
              class="text-sm font-medium text-ink-secondary px-1"
            >
              {t("settings.plugins.action.activeTheme")}
            </Text>
          </If>
        </If>

        {/* Sidecar Plugin: preserve Get / Connected switch behavior */}
        <If when={!props.item.toggleable && props.item.kind === "plugin"}>
          <If
            when={props.item.status === "connected"}
            else={
              <Button
                testID={`plugin-action-${props.item.slug}`}
                accessibilityLabel={`${t("settings.plugins.action.get")} ${props.item.title}`}
                style={AGENT_MOTION.hover}
                onPress={() => props.onSelect(props.item)}
                class="min-h-7 px-2.5 py-0.5 rounded-[7px] bg-tint-field hover:bg-tint-strong items-center justify-center"
              >
                <Text class="text-sm font-medium text-foreground">
                  {t("settings.plugins.action.get")}
                </Text>
              </Button>
            }
          >
            <ToneSwitch
              size="sm"
              checked={true}
              disabled={true}
              testID={`plugin-connected-${props.item.slug}`}
              accessibilityLabel={t("settings.plugins.status.connected")}
              onChange={() => undefined}
            />
          </If>
        </If>
      </View>
    </View>
  );
}
