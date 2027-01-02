/**
 * ParentChildPluginGroupCard — Ultra-minimal two-layer host + nested sub-module card (ADR-0008 §2.1).
 *
 * Visual discipline:
 * - Zero redundant subtitles, zero explanatory footnotes, zero filler badges.
 * - Full details live inside PluginDetailView when clicked.
 * - Pure structural hierarchy: Host Header -> recessed 2-column sub-module tray.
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
        class={`flex-1 min-w-0 rounded-[11px] border border-border/80 bg-surface px-3.5 py-2.5 flex-row items-center gap-3 hover:border-outline ${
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
          <View class="flex-1 min-w-0 flex-row items-center gap-2">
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
      {/* 1. Clean Host Header: Icon + Title + Open + Master Switch */}
      <View class="px-5 py-3.5 flex-row items-center gap-3.5">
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
          <Text class="text-base font-semibold text-foreground truncate">
            {parent().title}
          </Text>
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

      {/* 2. Recessed Nested Sub-Modules Tray */}
      <If when={props.group.children.length > 0}>
        <View
          style={G2}
          class="mx-4 mb-4 rounded-[12px] border border-border/80 bg-background/70 overflow-hidden"
        >
          <View class="px-3.5 py-2 flex-row items-center justify-between gap-2 border-b border-border/60">
            <Text class="text-xs text-ink-tertiary tabular-nums">
              {`${activeChildCount()} / ${props.group.children.length}`}
            </Text>

            <Button
              testID={`plugin-parent-collapse-${parent().slug}`}
              accessibilityState={{ expanded: expanded() }}
              accessibilityLabel={parent().title}
              style={AGENT_MOTION.hover}
              onPress={() => expanded.update((v) => !v)}
              class="px-1.5 py-0.5 rounded-sm flex-row items-center gap-1 bg-transparent hover:bg-tint-field shrink-0"
            >
              <ToneIcon
                name={expanded() ? "chevron-up" : "chevron-down"}
                size={13}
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
                    class="px-3 py-1.5 rounded-[8px] bg-tint-field flex-row items-center gap-2"
                  >
                    <ToneIcon name="info" size={13} class="tint-ink-tertiary shrink-0" />
                    <Text class="text-xs text-ink-secondary">
                      {isZh() ? "主模块已关闭" : "Host module disabled"}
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
