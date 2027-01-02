/**
 * ParentChildPluginGroupCard — ADR-0008 §2.1 two-layer parent-child plugin container card.
 *
 * Groups child plugins under their parent container (`core.chat`/`core.agent` or
 * `core.workspace`) with collapsible nested child rows. When a parent is toggled off,
 * children dim (`opacity-50`) and show an inherited-off hint while preserving each
 * child's own `self_enabled` switch state.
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

export function ParentChildPluginGroupCard(
  props: ParentChildPluginGroupCardProps,
): JSX.Element {
  const expanded = signal(true);
  const isZh = () => resolvedLocale() === "zh-CN";
  const parent = () => props.group.parent;
  const parentEffective = () => parent().effectiveEnabled ?? parent().enabled;
  const parentSelf = () => parent().selfEnabled ?? parent().enabled;

  return (
    <View
      testID={`plugin-parent-group-${parent().slug}`}
      style={G2}
      class="w-full rounded-[14px] border border-border bg-panel overflow-hidden"
    >
      {/* Parent Container Header Row */}
      <View class="px-3.5 py-3 flex-row items-center gap-3">
        <Button
          testID={`plugin-parent-collapse-${parent().slug}`}
          accessibilityState={{ expanded: expanded() }}
          accessibilityLabel={parent().title}
          style={AGENT_MOTION.hover}
          onPress={() => expanded.update((v) => !v)}
          class="w-6 h-6 rounded-sm items-center justify-center hover:bg-tint-field shrink-0"
        >
          <ToneIcon
            name={expanded() ? "chevron-down" : "chevron-right"}
            size={13}
            class="tint-ink-secondary"
          />
        </Button>

        <Button
          testID={`plugin-parent-open-${parent().slug}`}
          accessibilityLabel={parent().title}
          onPress={() => props.onSelect(parent())}
          class="flex-1 min-w-0 flex-row items-center gap-3 bg-transparent"
        >
          <PluginIcon
            id={parent().id}
            slug={parent().slug}
            moduleId={parent().moduleId}
            iconKey={parent().iconKey}
            category={parent().kind}
            size="md"
          />
          <View class="flex-1 min-w-0 gap-0.5">
            <View class="flex-row items-center gap-2 min-w-0">
              <Text class="text-base font-semibold text-foreground truncate">
                {parent().title}
              </Text>
              <Text class="text-xs text-ink-tertiary shrink-0 tabular-nums">
                {isZh()
                  ? `${props.group.children.length} 个子插件`
                  : `${props.group.children.length} sub-plugins`}
              </Text>
            </View>
            <Text class="text-sm text-ink-secondary truncate">{parent().tagline}</Text>
          </View>
        </Button>

        <View class="shrink-0 flex-row items-center gap-2">
          <If when={Boolean(parentEffective() && parent().openRoute)}>
            <Button
              testID={`plugin-parent-route-${parent().slug}`}
              accessibilityLabel={`${t("common.open")} ${parent().title}`}
              style={AGENT_MOTION.hover}
              onPress={() => props.onOpenRoute(parent())}
              class="min-h-7 px-2.5 py-0.5 rounded-[7px] bg-tint-field hover:bg-tint-strong items-center justify-center"
            >
              <Text class="text-base font-medium text-foreground">{t("common.open")}</Text>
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

      {/* Nested Child Plugins List */}
      <If when={props.group.children.length > 0}>
        <Collapsible
          open={expanded()}
          reveal={true}
          revealSpring={COLLAPSIBLE_SPRING}
          class="w-full"
          content={
            <View class="border-t border-border bg-surface/50 px-3.5 py-2 gap-1">
              <If when={!parentEffective()}>
                <View
                  testID={`plugin-parent-off-banner-${parent().slug}`}
                  class="px-2.5 py-1.5 mb-1 rounded-sm bg-tint-field flex-row items-center gap-1.5"
                >
                  <ToneIcon name="info" size={12} class="tint-ink-tertiary shrink-0" />
                  <Text class="text-sm text-ink-secondary">
                    {isZh()
                      ? "父插件已停用，以下子插件已级联静默（重新开启父插件后自动恢复各自开关状态）。"
                      : "Parent plugin is off. Child plugins below are inherited-off and preserve their own state."}
                  </Text>
                </View>
              </If>

              <Each of={props.group.children} key={(child) => child.id}>
                {(child) => {
                  const inheritedOff = () => Boolean(child().inheritedDisabled || !parentEffective());
                  const childSelf = () => child().selfEnabled ?? child().enabled;
                  return (
                    <View
                      testID={`plugin-child-row-${child().slug}`}
                      class={`flex-row items-center gap-2.5 rounded-[10px] px-2.5 py-2 hover:bg-tint-field ${
                        inheritedOff() ? "opacity-50" : ""
                      }`}
                    >
                      <View class="w-3 h-[1px] bg-border shrink-0" />
                      <Button
                        testID={`plugin-child-open-${child().slug}`}
                        accessibilityLabel={child().title}
                        onPress={() => props.onSelect(child())}
                        class="flex-1 min-w-0 flex-row items-center gap-2.5 bg-transparent"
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
                          <View class="flex-row items-center gap-2 min-w-0">
                            <Text class="text-base font-medium text-foreground truncate">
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
                          <Text class="text-sm text-ink-secondary truncate">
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
                }}
              </Each>
            </View>
          }
        >
          <View />
        </Collapsible>
      </If>
    </View>
  );
}
