/**
 * ParentChildPluginGroupCard — Clear visual mental model for ADR-0008 §2.1 two-layer core modules.
 *
 * Visual hierarchy:
 * 1. Top Host Workspace Header: prominent 40px icon, `Primary Workspace` pill badge, `Open` CTA,
 *    and master switch — immediately communicating it is a top-level sidebar host.
 * 2. Embedded Capability Dock: recessed rounded tray nested inside the host card with live
 *    `N/M enabled` counter, clean collapse control, and a 2-column grid of modular sub-capability
 *    cards. When the host is turned off, the entire dock dims and clearly states that child
 *    capabilities are paused while preserving their individual switches.
 *
 * Strictly obeys NSH fine-grained reactivity (never destructures `props`, zero nested Buttons).
 */
import { type JSX, signal, Text, View } from "nsh";
import { Button, Collapsible } from "nsh/base";
import { resolvedLocale, t } from "../../lib/i18n";
import type { StorePluginItem } from "../../lib/pluginCatalog";
import type { ParentChildPluginGroup } from "../../lib/pluginHierarchy";
import { PluginIcon, ToneIcon, ToneSwitch } from "../../ui";
import { AGENT_MOTION, COLLAPSIBLE_SPRING, G2 } from "../agent/motionPresets";

export interface ParentChildPluginGroupCardProps {
  group: ParentChildPluginGroup;
  isBusy: (id: string) => boolean;
  onSelect: (item: StorePluginItem) => void;
  onToggle: (item: StorePluginItem, enabled: boolean) => void;
  onOpenRoute: (item: StorePluginItem) => void;
}

interface ChildPairRow {
  key: string;
  left: StorePluginItem;
  right: StorePluginItem | null;
}

function pairChildren(children: StorePluginItem[]): ChildPairRow[] {
  const rows: ChildPairRow[] = [];
  for (let i = 0; i < children.length; i += 2) {
    const left = children[i];
    const right = children[i + 1] ?? null;
    rows.push({
      key: right ? `${left.id}::${right.id}` : `${left.id}::single`,
      left,
      right,
    });
  }
  return rows;
}

export function ParentChildPluginGroupCard(
  props: ParentChildPluginGroupCardProps,
): JSX.Element {
  const expanded = signal(true);
  const isZh = () => resolvedLocale() === "zh-CN";
  const parent = () => props.group.parent;
  const parentEffective = () => parent().effectiveEnabled ?? parent().enabled;
  const parentSelf = () => parent().selfEnabled ?? parent().enabled;

  const activeChildCount = () =>
    props.group.children.filter((c) => c.effectiveEnabled ?? c.enabled).length;

  const renderChildCard = (child: () => StorePluginItem) => {
    const inheritedOff = () => Boolean(child().inheritedDisabled || !parentEffective());
    const childSelf = () => child().selfEnabled ?? child().enabled;

    return (
      <View
        testID={`plugin-child-row-${child().slug}`}
        style={G2}
        class={`flex-1 min-w-0 rounded-[11px] border border-border/80 bg-surface px-3.5 py-3 flex-row items-center gap-3 hover:border-outline ${
          inheritedOff() ? "opacity-55" : ""
        }`}
      >
        <Button
          testID={`plugin-child-open-${child().slug}`}
          accessibilityLabel={child().title}
          onPress={() => props.onSelect(child())}
          class="flex-1 min-w-0 flex-row items-center gap-3 bg-transparent"
        >
          <PluginIcon
            id={child().id}
            slug={child().slug}
            moduleId={child().moduleId}
            iconKey={child().iconKey}
            category={child().kind}
            size="sm"
          />
          <View class="flex-1 min-w-0 gap-0.5">
            <View class="flex-row items-center gap-1.5 min-w-0">
              <Text class="text-sm font-semibold text-foreground truncate">
                {child().title}
              </Text>
              <If when={inheritedOff()}>
                <Text
                  testID={`plugin-inherited-off-${child().slug}`}
                  class="text-xs text-ink-tertiary shrink-0"
                >
                  {isZh() ? "随父插件停用" : "Inherited off"}
                </Text>
              </If>
            </View>
            <Text class="text-xs text-ink-secondary truncate">
              {child().tagline}
            </Text>
          </View>
        </Button>

        <ToneSwitch
          size="sm"
          checked={childSelf()}
          disabled={props.isBusy(child().id) || inheritedOff()}
          testID={`plugin-child-switch-${child().slug}`}
          accessibilityLabel={t("settings.plugins.toggleA11y", {
            name: child().title,
          })}
          onChange={(checked) => props.onToggle(child(), checked)}
        />
      </View>
    );
  };

  return (
    <View
      testID={`plugin-parent-group-${parent().slug}`}
      style={G2}
      class="w-full rounded-[16px] border border-border bg-panel overflow-hidden"
    >
      {/* 1. Host Workspace Header (Primary Top-Level Module) */}
      <View class="px-5 py-4 flex-row items-center gap-3.5">
        <Button
          testID={`plugin-parent-open-${parent().slug}`}
          accessibilityLabel={parent().title}
          onPress={() => props.onSelect(parent())}
          class="flex-1 min-w-0 flex-row items-center gap-3.5 bg-transparent"
        >
          <PluginIcon
            id={parent().id}
            slug={parent().slug}
            moduleId={parent().moduleId}
            iconKey={parent().iconKey}
            category={parent().kind}
            size="md"
          />
          <View class="flex-1 min-w-0 gap-1">
            <View class="flex-row items-center gap-2 min-w-0">
              <Text class="text-base font-semibold text-foreground truncate">
                {parent().title}
              </Text>
              <View class="px-2 py-0.5 rounded-full bg-tint-field shrink-0">
                <Text class="text-xs font-medium text-ink-secondary">
                  {isZh() ? "一级工作台" : "Primary Host"}
                </Text>
              </View>
            </View>
            <Text class="text-sm text-ink-secondary truncate">{parent().tagline}</Text>
          </View>
        </Button>

        <View class="shrink-0 flex-row items-center gap-2.5">
          <If when={Boolean(parentEffective() && parent().openRoute)}>
            <Button
              testID={`plugin-parent-route-${parent().slug}`}
              accessibilityLabel={`${t("common.open")} ${parent().title}`}
              style={AGENT_MOTION.hover}
              onPress={() => props.onOpenRoute(parent())}
              class="min-h-7 px-3 py-0.5 rounded-full bg-tint-field hover:bg-tint-strong items-center justify-center"
            >
              <Text class="text-xs font-medium text-foreground">{t("common.open")}</Text>
            </Button>
          </If>
          <ToneSwitch
            size="sm"
            checked={parentSelf()}
            disabled={props.isBusy(parent().id)}
            testID={`plugin-parent-switch-${parent().slug}`}
            accessibilityLabel={t("settings.plugins.toggleA11y", { name: parent().title })}
            onChange={(checked) => props.onToggle(parent(), checked)}
          />
        </View>
      </View>

      {/* 2. Embedded Capability Dock (Nested Sub-Capabilities) */}
      <If when={props.group.children.length > 0}>
        <View
          style={G2}
          class="mx-4 mb-4 rounded-[12px] border border-border/80 bg-background/70 overflow-hidden"
        >
          {/* Dock Header Bar */}
          <View class="px-3.5 py-2 flex-row items-center justify-between gap-2 border-b border-border/60">
            <View class="flex-row items-center gap-2 min-w-0">
              <ToneIcon
                name="layers"
                size={13}
                class={parentEffective() ? "tint-ink-secondary shrink-0" : "tint-ink-tertiary shrink-0"}
              />
              <Text class="text-xs font-medium text-ink-secondary truncate">
                {parentEffective()
                  ? isZh()
                    ? `内嵌子能力 · ${activeChildCount()}/${props.group.children.length} 已启用`
                    : `Embedded capabilities · ${activeChildCount()}/${props.group.children.length} active`
                  : isZh()
                    ? `主工作台已关闭 · ${props.group.children.length} 项子能力暂停中`
                    : `Host disabled · ${props.group.children.length} capabilities paused`}
              </Text>
            </View>

            <Button
              testID={`plugin-parent-collapse-${parent().slug}`}
              accessibilityState={{ expanded: expanded() }}
              accessibilityLabel={parent().title}
              style={AGENT_MOTION.hover}
              onPress={() => expanded.update((v) => !v)}
              class="px-2 py-0.5 rounded-sm flex-row items-center gap-1 bg-transparent hover:bg-tint-field shrink-0"
            >
              <Text class="text-xs text-ink-tertiary">
                {expanded()
                  ? isZh()
                    ? "收起"
                    : "Collapse"
                  : isZh()
                    ? "展开"
                    : "Expand"}
              </Text>
              <ToneIcon
                name={expanded() ? "chevron-up" : "chevron-down"}
                size={12}
                class="tint-ink-tertiary"
              />
            </Button>
          </View>

          <Collapsible
            open={expanded()}
            reveal={true}
            revealSpring={COLLAPSIBLE_SPRING}
            class="w-full"
            content={
              <View class="p-3 gap-2.5">
                <If when={!parentEffective()}>
                  <View
                    testID={`plugin-parent-off-banner-${parent().slug}`}
                    class="px-3 py-2 rounded-[8px] bg-tint-field flex-row items-center gap-2"
                  >
                    <ToneIcon name="info" size={13} class="tint-ink-secondary shrink-0" />
                    <Text class="text-xs text-ink-secondary">
                      {isZh()
                        ? `重新开启「${parent().title}」后，以下子能力将自动恢复各自的开关状态。`
                        : `Re-enabling "${parent().title}" restores each sub-capability's saved switch state.`}
                    </Text>
                  </View>
                </If>

                <View class="gap-2.5">
                  <Each of={pairChildren(props.group.children)} key={(row) => row.key}>
                    {(row) => (
                      <View class="flex-row gap-2.5 items-stretch">
                        {renderChildCard(() => row().left)}
                        <If
                          when={row().right !== null}
                          else={<View class="flex-1 min-w-0" />}
                        >
                          {renderChildCard(() => row().right!)}
                        </If>
                      </View>
                    )}
                  </Each>
                </View>

                <If when={parentEffective()}>
                  <Text class="text-xs text-ink-tertiary px-0.5 pt-0.5">
                    {isZh()
                      ? `这些能力随「${parent().title}」一同生效；关闭主工作台将统一暂停并保留各自开关。`
                      : `Active inside "${parent().title}"; disabling the host pauses them while preserving individual switches.`}
                  </Text>
                </If>
              </View>
            }
          >
            <View />
          </Collapsible>
        </View>
      </If>
    </View>
  );
}
