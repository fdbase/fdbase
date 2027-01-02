/**
 * ExtensionSlotHost — ManifestV2 Declarative UI JSON Renderer across 6 fixed UI slots
 * (ROADMAP §7 P1-2, ADR-0002).
 *
 * Security Constitution (ADR-0002):
 * - NEVER executes arbitrary third-party JS, `eval`, HTML, or `javascript:` URLs.
 * - Strictly allowlists 6 declarative UI JSON node kinds:
 *   `card` | `metric` | `list` | `table` | `action_bar` | `alert`
 * - Enforces depth & node-count budgets before rendering with native Tone UI components.
 * - Covers 6 fixed ManifestV2 slots:
 *   `home_widget` | `sidebar_panel` | `chat_toolbar` | `detail_inspector`
 *   | `settings_section` | `command_palette`
 */
import { Clipboard, type JSX, Text, View } from "nsh";
import { Button } from "nsh/base";
import { resolvedLocale } from "../lib/i18n";
import { pushToast } from "../lib/store";
import { G2, MOTION } from "./motion";
import { ToneBadge, type ToneBadgeTone } from "./ToneBadge";
import { ToneButton, type ToneButtonVariant } from "./ToneButton";
import { ToneIcon } from "./ToneIcon";

export const EXTENSION_UI_SLOTS = [
  "home_widget",
  "sidebar_panel",
  "chat_toolbar",
  "detail_inspector",
  "settings_section",
  "command_palette",
] as const;

export type ExtensionUiSlotId = (typeof EXTENSION_UI_SLOTS)[number];

export type DeclarativeActionType = "command" | "navigate" | "copy" | "emit";

export interface DeclarativeUiAction {
  id: string;
  label: string;
  actionType: DeclarativeActionType;
  command?: string;
  route?: string;
  copyText?: string;
  payload?: Record<string, unknown>;
  variant?: ToneButtonVariant;
  requiresApproval?: boolean;
}

export interface DeclarativeCardNode {
  type: "card";
  title: string;
  subtitle?: string;
  badge?: string;
  badgeTone?: ToneBadgeTone;
  children?: DeclarativeUiNode[];
}

export interface DeclarativeMetricNode {
  type: "metric";
  label: string;
  value: string;
  unit?: string;
  delta?: string;
  deltaTone?: "up" | "down" | "flat";
  hint?: string;
}

export interface DeclarativeListItem {
  id?: string;
  title: string;
  subtitle?: string;
  meta?: string;
  badge?: string;
  badgeTone?: ToneBadgeTone;
  action?: DeclarativeUiAction;
}

export interface DeclarativeListNode {
  type: "list";
  title?: string;
  items: DeclarativeListItem[];
  emptyText?: string;
}

export interface DeclarativeTableColumn {
  key: string;
  label: string;
}

export interface DeclarativeTableNode {
  type: "table";
  title?: string;
  columns: DeclarativeTableColumn[];
  rows: Record<string, string | number | boolean | null>[];
  emptyText?: string;
}

export interface DeclarativeActionBarNode {
  type: "action_bar";
  actions: DeclarativeUiAction[];
  align?: "start" | "end";
}

export interface DeclarativeAlertNode {
  type: "alert";
  title: string;
  message?: string;
  severity?: "info" | "success" | "warning" | "danger";
}

export type DeclarativeUiNode =
  | DeclarativeCardNode
  | DeclarativeMetricNode
  | DeclarativeListNode
  | DeclarativeTableNode
  | DeclarativeActionBarNode
  | DeclarativeAlertNode;

export interface ExtensionSlotContribution {
  pluginId: string;
  pluginName: string;
  slot: ExtensionUiSlotId;
  version?: string;
  node: DeclarativeUiNode;
}

export interface ExtensionSlotActionEvent {
  pluginId: string;
  slot: ExtensionUiSlotId;
  action: DeclarativeUiAction;
}

export interface ExtensionSlotHostProps {
  slot: ExtensionUiSlotId;
  contributions: readonly ExtensionSlotContribution[];
  onAction?: (event: ExtensionSlotActionEvent) => void;
  testID?: string;
  class?: string;
}

const ALLOWED_NODE_TYPES = new Set<string>([
  "card",
  "metric",
  "list",
  "table",
  "action_bar",
  "alert",
]);

const ALLOWED_ACTION_TYPES = new Set<string>(["command", "navigate", "copy", "emit"]);
const MAX_TREE_DEPTH = 4;
const MAX_TOTAL_NODES = 64;

function isUnsafeScriptString(val: unknown): boolean {
  if (typeof val !== "string") return false;
  const lower = val.trim().toLowerCase();
  return (
    lower.startsWith("javascript:") ||
    lower.startsWith("data:text/html") ||
    lower.includes("<script") ||
    lower.includes("</script>")
  );
}

function sanitizeAction(raw: unknown): DeclarativeUiAction | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const id = typeof obj.id === "string" ? obj.id.trim() : "";
  const label = typeof obj.label === "string" ? obj.label.trim() : "";
  const actionType = typeof obj.actionType === "string" ? obj.actionType : "";
  if (!id || !label || !ALLOWED_ACTION_TYPES.has(actionType)) return null;
  if (
    isUnsafeScriptString(obj.command) ||
    isUnsafeScriptString(obj.route) ||
    isUnsafeScriptString(obj.copyText)
  ) {
    return null;
  }
  const variant =
    obj.variant === "primary" ||
    obj.variant === "secondary" ||
    obj.variant === "ghost" ||
    obj.variant === "danger"
      ? obj.variant
      : "secondary";
  return {
    id,
    label,
    actionType: actionType as DeclarativeActionType,
    command: typeof obj.command === "string" ? obj.command : undefined,
    route: typeof obj.route === "string" ? obj.route : undefined,
    copyText: typeof obj.copyText === "string" ? obj.copyText : undefined,
    payload:
      obj.payload && typeof obj.payload === "object" && !Array.isArray(obj.payload)
        ? (obj.payload as Record<string, unknown>)
        : undefined,
    variant,
    requiresApproval: Boolean(obj.requiresApproval),
  };
}

/**
 * Validates and sanitizes an untrusted declarative UI JSON node.
 * Rejects unknown/script nodes, functions, `javascript:` URIs, or overly deep trees.
 */
export function validateDeclarativeUiNode(
  raw: unknown,
  depth = 0,
  budget: { remaining: number } = { remaining: MAX_TOTAL_NODES },
): DeclarativeUiNode | null {
  if (depth > MAX_TREE_DEPTH || budget.remaining <= 0) return null;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const kind = typeof obj.type === "string" ? obj.type : "";
  if (!ALLOWED_NODE_TYPES.has(kind)) return null;
  // Block any executable handler keys injected into JSON objects
  for (const key of Object.keys(obj)) {
    const lk = key.toLowerCase();
    if (lk.startsWith("on") || lk === "script" || lk === "html" || lk === "dangerouslysetinnerhtml") {
      return null;
    }
    if (typeof obj[key] === "function") return null;
  }
  budget.remaining -= 1;

  switch (kind) {
    case "card": {
      const title = typeof obj.title === "string" ? obj.title : "";
      if (!title || isUnsafeScriptString(title)) return null;
      const children: DeclarativeUiNode[] = [];
      if (Array.isArray(obj.children)) {
        for (const child of obj.children) {
          const valid = validateDeclarativeUiNode(child, depth + 1, budget);
          if (valid) children.push(valid);
        }
      }
      return {
        type: "card",
        title,
        subtitle: typeof obj.subtitle === "string" ? obj.subtitle : undefined,
        badge: typeof obj.badge === "string" ? obj.badge : undefined,
        badgeTone: (obj.badgeTone as ToneBadgeTone | undefined) ?? "neutral",
        children,
      };
    }
    case "metric": {
      const label = typeof obj.label === "string" ? obj.label : "";
      const value =
        typeof obj.value === "string" || typeof obj.value === "number"
          ? String(obj.value)
          : "";
      if (!label || !value) return null;
      return {
        type: "metric",
        label,
        value,
        unit: typeof obj.unit === "string" ? obj.unit : undefined,
        delta: typeof obj.delta === "string" ? obj.delta : undefined,
        deltaTone:
          obj.deltaTone === "up" || obj.deltaTone === "down" || obj.deltaTone === "flat"
            ? obj.deltaTone
            : "flat",
        hint: typeof obj.hint === "string" ? obj.hint : undefined,
      };
    }
    case "list": {
      const rawItems = Array.isArray(obj.items) ? obj.items : [];
      const items: DeclarativeListItem[] = [];
      for (const it of rawItems.slice(0, 30)) {
        if (!it || typeof it !== "object") continue;
        const rec = it as Record<string, unknown>;
        const title = typeof rec.title === "string" ? rec.title : "";
        if (!title || isUnsafeScriptString(title)) continue;
        items.push({
          id: typeof rec.id === "string" ? rec.id : undefined,
          title,
          subtitle: typeof rec.subtitle === "string" ? rec.subtitle : undefined,
          meta: typeof rec.meta === "string" ? rec.meta : undefined,
          badge: typeof rec.badge === "string" ? rec.badge : undefined,
          badgeTone: (rec.badgeTone as ToneBadgeTone | undefined) ?? "neutral",
          action: rec.action ? sanitizeAction(rec.action) ?? undefined : undefined,
        });
      }
      return {
        type: "list",
        title: typeof obj.title === "string" ? obj.title : undefined,
        items,
        emptyText: typeof obj.emptyText === "string" ? obj.emptyText : undefined,
      };
    }
    case "table": {
      const rawCols = Array.isArray(obj.columns) ? obj.columns : [];
      const columns: DeclarativeTableColumn[] = [];
      for (const c of rawCols.slice(0, 12)) {
        if (!c || typeof c !== "object") continue;
        const col = c as Record<string, unknown>;
        if (typeof col.key === "string" && typeof col.label === "string") {
          columns.push({ key: col.key, label: col.label });
        }
      }
      const rawRows = Array.isArray(obj.rows) ? obj.rows : [];
      const rows: Record<string, string | number | boolean | null>[] = [];
      for (const r of rawRows.slice(0, 50)) {
        if (!r || typeof r !== "object" || Array.isArray(r)) continue;
        const cleanRow: Record<string, string | number | boolean | null> = {};
        for (const col of columns) {
          const v = (r as Record<string, unknown>)[col.key];
          if (v === null || typeof v === "string" || typeof v === "number" || typeof v === "boolean") {
            cleanRow[col.key] = v;
          } else {
            cleanRow[col.key] = v === undefined ? null : String(v);
          }
        }
        rows.push(cleanRow);
      }
      return {
        type: "table",
        title: typeof obj.title === "string" ? obj.title : undefined,
        columns,
        rows,
        emptyText: typeof obj.emptyText === "string" ? obj.emptyText : undefined,
      };
    }
    case "action_bar": {
      const rawActions = Array.isArray(obj.actions) ? obj.actions : [];
      const actions: DeclarativeUiAction[] = [];
      for (const a of rawActions.slice(0, 8)) {
        const clean = sanitizeAction(a);
        if (clean) actions.push(clean);
      }
      return {
        type: "action_bar",
        actions,
        align: obj.align === "end" ? "end" : "start",
      };
    }
    case "alert": {
      const title = typeof obj.title === "string" ? obj.title : "";
      if (!title || isUnsafeScriptString(title)) return null;
      const severity =
        obj.severity === "success" ||
        obj.severity === "warning" ||
        obj.severity === "danger" ||
        obj.severity === "info"
          ? obj.severity
          : "info";
      return {
        type: "alert",
        title,
        message: typeof obj.message === "string" ? obj.message : undefined,
        severity,
      };
    }
    default:
      return null;
  }
}

export function sanitizeExtensionContributions(
  slot: ExtensionUiSlotId,
  contributions: readonly ExtensionSlotContribution[],
): ExtensionSlotContribution[] {
  const valid: ExtensionSlotContribution[] = [];
  for (const contrib of contributions) {
    if (contrib.slot !== slot) continue;
    const cleanNode = validateDeclarativeUiNode(contrib.node);
    if (!cleanNode) continue;
    valid.push({ ...contrib, node: cleanNode });
  }
  return valid;
}

export function ExtensionSlotHost(props: ExtensionSlotHostProps): JSX.Element {
  const isZh = () => resolvedLocale() === "zh-CN";
  const safeContribs = () => sanitizeExtensionContributions(props.slot, props.contributions);

  const dispatchAction = async (pluginId: string, action: DeclarativeUiAction) => {
    if (action.actionType === "copy" && action.copyText) {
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
                <Text class="text-base font-semibold text-foreground truncate">{node.title}</Text>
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
              <Text class="text-xl font-semibold text-foreground tabular-nums">{node.value}</Text>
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
              <Text class="text-sm font-semibold text-ink-secondary">{node.title}</Text>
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
                        <Text class="text-base font-medium text-foreground truncate">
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
                            <Text class="text-base font-medium text-foreground">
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
              <Text class="text-sm font-semibold text-ink-secondary">{node.title}</Text>
            </If>
            <View class="rounded-[10px] bg-background border border-border overflow-hidden">
              {/* Header row */}
              <View class="flex-row bg-tint-field/60 border-b border-border px-3 py-1.5 gap-2">
                <Each of={node.columns} key={(col) => col.key}>
                  {(col) => (
                    <Text class="flex-1 text-sm font-medium text-ink-secondary truncate">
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
              <Text class="text-base font-semibold text-foreground">{node.title}</Text>
              <If when={Boolean(node.message)}>
                <Text class="text-sm text-ink-secondary">{node.message}</Text>
              </If>
            </View>
          </View>
        );
      }
    }
  };

  const isHorizontalSlot = () => props.slot === "chat_toolbar";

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
