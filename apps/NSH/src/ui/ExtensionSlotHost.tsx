/**
 * ExtensionSlotHost — ManifestV2 / ADR-0013 Declarative UI JSON Renderer across the
 * 9 canonical `snake_case` UI slots (with thin legacy slot alias compatibility).
 *
 * Security Constitution (ADR-0002 / ADR-0013):
 * - NEVER executes arbitrary third-party JS, `eval`, HTML, or `javascript:` URLs.
 * - Strictly allowlists 6 declarative UI JSON node kinds:
 *   `card` | `metric` | `list` | `table` | `action_bar` | `alert`
 * - Enforces depth & node-count budgets before rendering with native Tone UI components.
 */
import { Clipboard, type JSX, Text, View } from "nsh";
import { Button } from "nsh/base";
import { resolvedLocale } from "../lib/i18n";
import { pushToast } from "../lib/store";
import {
  type DeclarativeUiAction,
  type DeclarativeUiNode,
  type ExtensionSlotActionEvent,
  type ExtensionSlotContribution,
  type ExtensionUiSlotId,
  normalizeExtensionSlotId,
  sanitizeExtensionContributions,
} from "./extensionSlotSchema";
import { G2, MOTION } from "./motion";
import { ToneBadge } from "./ToneBadge";
import { ToneButton } from "./ToneButton";
import { ToneIcon } from "./ToneIcon";
import { ToneIRRenderer } from "./ToneIRRenderer";

export {
  type DeclarativeActionBarNode,
  type DeclarativeActionType,
  type DeclarativeAlertNode,
  type DeclarativeCardNode,
  type DeclarativeListItem,
  type DeclarativeListNode,
  type DeclarativeMetricNode,
  type DeclarativeTableColumn,
  type DeclarativeTableNode,
  type DeclarativeToneIRNode,
  type DeclarativeUiAction,
  type DeclarativeUiNode,
  EXTENSION_UI_SLOTS,
  type ExtensionSlotActionEvent,
  type ExtensionSlotContribution,
  type ExtensionSlotId,
  type ExtensionUiSlotId,
  isCanonicalExtensionSlotId,
  LEGACY_EXTENSION_SLOT_ALIASES,
  type LegacyExtensionUiSlotId,
  matchesExtensionSlot,
  normalizeExtensionSlotId,
  sanitizeExtensionContributions,
  validateDeclarativeUiNode,
} from "./extensionSlotSchema";

export interface ExtensionSlotHostProps {
  slot: ExtensionUiSlotId;
  contributions: readonly ExtensionSlotContribution[];
  onAction?: (event: ExtensionSlotActionEvent) => void;
  testID?: string;
  class?: string;
}

export function ExtensionSlotHost(props: ExtensionSlotHostProps): JSX.Element {
  const isZh = () => resolvedLocale() === "zh-CN";
  const safeContribs = () => sanitizeExtensionContributions(props.slot, props.contributions);

  const dispatchAction = async (pluginId: string, action: DeclarativeUiAction) => {
    if (action.actionType === "copy" && action.copyText && !action.requiresApproval) {
      try {
        await Clipboard.write({ text: action.copyText });
      } catch {
        // headless fallback
      }
      pushToast({
        title: isZh() ? "已复制到剪贴板" : "Copied to clipboard",
        severity: "success",
      });
    }
    props.onAction?.({
      pluginId,
      slot: props.slot,
      action,
    });
  };

  const renderNode = (
    pluginId: string,
    node: DeclarativeUiNode,
    pathKey: string,
  ): JSX.Element => {
    switch (node.type) {
      case "card":
        return (
          <View
            testID={`ext-node-card-${pathKey}`}
            style={G2}
            class="rounded-[14px] bg-surface border border-border p-3.5 gap-2.5"
          >
            <View class="flex-row items-center justify-between gap-2">
              <View class="flex-1 min-w-0 gap-0.5">
                <Text class="text-base font-medium text-foreground truncate">{node.title}</Text>
                <If when={Boolean(node.subtitle)}>
                  <Text class="text-sm text-ink-secondary truncate">{node.subtitle}</Text>
                </If>
              </View>
              <If when={Boolean(node.badge)}>
                <ToneBadge label={node.badge} tone={node.badgeTone ?? "neutral"} />
              </If>
            </View>
            <If when={Boolean(node.children && node.children.length > 0)}>
              <View class="gap-2">
                <Each of={node.children ?? []} key={(_c, idx) => `${pathKey}-c-${idx}`}>
                  {(child, idx) => renderNode(pluginId, child(), `${pathKey}-${idx()}`)}
                </Each>
              </View>
            </If>
          </View>
        );

      case "metric":
        return (
          <View
            testID={`ext-node-metric-${pathKey}`}
            class="rounded-[12px] bg-background border border-border px-3.5 py-2.5 gap-1"
          >
            <Text class="text-sm text-ink-tertiary">{node.label}</Text>
            <View class="flex-row items-baseline gap-1.5">
              <Text class="text-xl font-medium text-foreground tabular-nums">{node.value}</Text>
              <If when={Boolean(node.unit)}>
                <Text class="text-sm text-ink-secondary">{node.unit}</Text>
              </If>
              <If when={Boolean(node.delta)}>
                <ToneBadge
                  label={node.delta}
                  tone={
                    node.deltaTone === "up"
                      ? "success"
                      : node.deltaTone === "down"
                        ? "danger"
                        : "neutral"
                  }
                />
              </If>
            </View>
            <If when={Boolean(node.hint)}>
              <Text class="text-sm text-ink-tertiary">{node.hint}</Text>
            </If>
          </View>
        );

      case "list":
        return (
          <View testID={`ext-node-list-${pathKey}`} class="gap-1.5">
            <If when={Boolean(node.title)}>
              <Text class="text-sm font-medium text-ink-secondary">{node.title}</Text>
            </If>
            <If
              when={node.items.length > 0}
              else={
                <Text class="text-sm text-ink-tertiary">
                  {node.emptyText ?? (isZh() ? "暂无条目" : "No items")}
                </Text>
              }
            >
              <View class="gap-1.5">
                <Each of={node.items} key={(it, idx) => it.id ?? `${pathKey}-li-${idx}`}>
                  {(item) => (
                    <View class="flex-row items-center justify-between gap-2 rounded-[10px] bg-background border border-border px-3 py-2">
                      <View class="flex-1 min-w-0 gap-0.5">
                        <Text class={`text-base text-foreground truncate ${item().subtitle ? "font-medium" : ""}`}>
                          {item().title}
                        </Text>
                        <If when={Boolean(item().subtitle)}>
                          <Text class="text-sm text-ink-tertiary truncate">
                            {item().subtitle}
                          </Text>
                        </If>
                      </View>
                      <View class="flex-row items-center gap-1.5 shrink-0">
                        <If when={Boolean(item().meta)}>
                          <Text class="text-xs font-mono text-ink-tertiary tabular-nums">
                            {item().meta}
                          </Text>
                        </If>
                        <If when={Boolean(item().badge)}>
                          <ToneBadge label={item().badge} tone={item().badgeTone ?? "neutral"} />
                        </If>
                        <If when={Boolean(item().action)}>
                          <Button
                            testID={`ext-action-${pluginId}-${item().action!.id}`}
                            style={MOTION.press}
                            onPress={() => void dispatchAction(pluginId, item().action!)}
                            class="min-h-7 px-2.5 rounded-[6px] bg-tint-field hover:bg-tint-strong items-center justify-center"
                          >
                            <Text class="text-base text-foreground">
                              {item().action!.label}
                            </Text>
                          </Button>
                        </If>
                      </View>
                    </View>
                  )}
                </Each>
              </View>
            </If>
          </View>
        );

      case "table":
        return (
          <View testID={`ext-node-table-${pathKey}`} class="gap-1.5">
            <If when={Boolean(node.title)}>
              <Text class="text-sm font-medium text-ink-secondary">{node.title}</Text>
            </If>
            <View class="rounded-[10px] bg-background border border-border overflow-hidden">
              <View class="flex-row bg-tint-field/60 border-b border-border px-3 py-1.5 gap-2">
                <Each of={node.columns} key={(col) => col.key}>
                  {(col) => (
                    <Text class="flex-1 text-sm text-ink-secondary truncate">
                      {col().label}
                    </Text>
                  )}
                </Each>
              </View>
              <If
                when={node.rows.length > 0}
                else={
                  <View class="px-3 py-2">
                    <Text class="text-sm text-ink-tertiary">
                      {node.emptyText ?? (isZh() ? "暂无数据" : "No rows")}
                    </Text>
                  </View>
                }
              >
                <Each of={node.rows} key={(_r, idx) => `${pathKey}-row-${idx}`}>
                  {(row, rIdx) => (
                    <View
                      class={`flex-row px-3 py-1.5 gap-2 ${
                        rIdx() < node.rows.length - 1 ? "border-b border-border/60" : ""
                      }`}
                    >
                      <Each of={node.columns} key={(col) => col.key}>
                        {(col) => (
                          <Text class="flex-1 text-base text-foreground truncate tabular-nums">
                            {row()[col().key] === null || row()[col().key] === undefined
                              ? "—"
                              : String(row()[col().key])}
                          </Text>
                        )}
                      </Each>
                    </View>
                  )}
                </Each>
              </If>
            </View>
          </View>
        );

      case "action_bar":
        return (
          <View
            testID={`ext-node-action-bar-${pathKey}`}
            class={`flex-row items-center gap-2 flex-wrap ${
              node.align === "end" ? "justify-end" : "justify-start"
            }`}
          >
            <Each of={node.actions} key={(act) => act.id}>
              {(act) => (
                <ToneButton
                  testID={`ext-action-${pluginId}-${act().id}`}
                  variant={act().variant ?? "secondary"}
                  size="sm"
                  label={act().label}
                  onPress={() => void dispatchAction(pluginId, act())}
                />
              )}
            </Each>
          </View>
        );

      case "alert": {
        const bg =
          node.severity === "danger"
            ? "bg-destructive/10 border-destructive/25"
            : node.severity === "warning"
              ? "bg-warning/15 border-warning/30"
              : node.severity === "success"
                ? "bg-added/12 border-added/25"
                : "bg-cobalt/10 border-cobalt/25";
        return (
          <View
            testID={`ext-node-alert-${pathKey}`}
            class={`flex-row items-start gap-2 rounded-[10px] border px-3 py-2 ${bg}`}
          >
            <ToneIcon
              name={node.severity === "success" ? "check" : "alert-circle"}
              size={14}
              class="tint-foreground shrink-0 mt-0.5"
            />
            <View class="flex-1 min-w-0 gap-0.5">
              <Text class="text-base font-medium text-foreground">{node.title}</Text>
              <If when={Boolean(node.message)}>
                <Text class="text-sm text-ink-secondary">{node.message}</Text>
              </If>
            </View>
          </View>
        );
      }
      case "tone_ir":
        return (
          <ToneIRRenderer
            pluginId={pluginId}
            slot={props.slot}
            document={node.document}
            onAction={props.onAction}
          />
        );
    }
  };

  const isHorizontalSlot = () => {
    const canonical = normalizeExtensionSlotId(props.slot);
    return props.slot === "chat_toolbar" || canonical === "chat_artifact" || canonical === "context_action";
  };

  return (
    <If when={safeContribs().length > 0}>
      <View
        testID={props.testID ?? `extension-slot-${props.slot}`}
        class={`${isHorizontalSlot() ? "flex-row items-center gap-2 flex-wrap" : "gap-3"} ${props.class ?? ""}`}
      >
        <Each of={safeContribs()} key={(c) => `${c.pluginId}:${c.slot}`}>
          {(contrib) => (
            <View testID={`ext-contrib-${contrib().pluginId}`} class="gap-1">
              {renderNode(contrib().pluginId, contrib().node, `${contrib().pluginId}-${props.slot}`)}
            </View>
          )}
        </Each>
      </View>
    </If>
  );
}

export default ExtensionSlotHost;
