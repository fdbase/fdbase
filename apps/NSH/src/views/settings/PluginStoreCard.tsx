/**
 * PluginStoreCard — ZCode-style borderless 2-column hover row for a single marketplace item.
 *
 * Visual discipline:
 * - Default state: transparent background, zero border (`bg-transparent rounded-[12px] px-3 py-2.5`).
 * - Hover state: soft rounded tint surface (`hover:bg-tint-field`).
 * - Left interactive `<Button>` wraps the 40×40 saturated `<PluginIcon size="md" />` + strictly 2 lines
 *   (title + single-line truncated tagline; zero version/tag/developer noise in the list).
 * - Right sibling action slot holds optional `打开` button (when enabled with `openRoute`),
 *   `···` detail trigger, and `<ToneSwitch />` or compact `获取` button — zero nested Buttons.
 */
import { type JSX, Text, View } from "nsh";
import { Button } from "nsh/base";
import { t } from "../../lib/i18n";
import type { StorePluginItem } from "../../lib/pluginCatalog";
import { PluginIcon, ToneIcon, ToneSwitch } from "../../ui";
import { AGENT_MOTION } from "../agent/motionPresets";

export interface PluginStoreCardProps {
  item: StorePluginItem;
  onSelect: (item: StorePluginItem) => void;
  onToggle?: (item: StorePluginItem, enabled: boolean) => void;
  onOpenRoute?: (item: StorePluginItem) => void;
}

export function PluginStoreCard(props: PluginStoreCardProps): JSX.Element {
  const canOpenWorkspace = () => Boolean(props.item.enabled && props.item.openRoute);

  return (
    <View
      style={AGENT_MOTION.hover}
      testID={`plugin-card-${props.item.slug}`}
      class="flex-1 min-w-0 rounded-[12px] bg-transparent hover:bg-tint-field px-3 py-2.5 flex-row items-center gap-3"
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
          <Text class="text-sm font-semibold text-foreground truncate">
            {props.item.title}
          </Text>
          <Text class="text-xs text-ink-tertiary truncate">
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
            class="h-7 px-2.5 rounded-[7px] bg-tint-field hover:bg-tint-strong items-center justify-center"
          >
            <Text class="text-xs font-medium text-foreground">{t("common.open")}</Text>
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

        <If when={props.item.toggleable}>
          <ToneSwitch
            size="sm"
            checked={props.item.enabled}
            testID={`plugin-switch-${props.item.slug}`}
            accessibilityLabel={t("settings.plugins.toggleA11y", { name: props.item.title })}
            onChange={(checked) => props.onToggle?.(props.item, checked)}
          />
        </If>

        <If when={!props.item.toggleable && props.item.kind !== "harness"}>
          <If
            when={props.item.status === "connected"}
            else={
              <Button
                testID={`plugin-action-${props.item.slug}`}
                accessibilityLabel={`${t("settings.plugins.action.get")} ${props.item.title}`}
                style={AGENT_MOTION.hover}
                onPress={() => props.onSelect(props.item)}
                class="h-7 px-2.5 rounded-[7px] bg-tint-field hover:bg-tint-strong items-center justify-center"
              >
                <Text class="text-xs font-medium text-foreground">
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
