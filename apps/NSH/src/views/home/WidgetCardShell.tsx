/**
 * WidgetCardShell — Apple G² continuous-corner card shell for Home Bento widgets.
 * Supports `default` / `inverted` Tone UI surfaces, `comfortable` / `compact` density,
 * monochrome ToneIcon header with restrained silent-refresh indicator,
 * inline `WidgetConfigPopover`, edit-mode duplicate/reorder/remove controls,
 * and explicit `loading` / `locked` / `unavailable` / `error` states.
 */
import { type JSX, Text, View } from "nsh";
import { Button } from "nsh/base";
import { resolvedLocale, t } from "../../lib/i18n";
import type {
  CanvasWidgetItem,
  ResolvedWidgetData,
  WidgetDensity,
  WidgetSize,
  WidgetSurface,
} from "../../lib/types";
import { G2, MOTION, ToneButton, ToneIcon } from "../../ui";
import { ALL_WIDGET_SIZES } from "./defaults";
import { WidgetConfigPopover } from "./WidgetConfigPopover";
import {
  dispatchWidgetAction,
  resolveIconName,
  type WidgetInteractionHandlers,
  WidgetPrimitiveRenderer,
} from "./WidgetPrimitives";

export interface WidgetCardShellProps {
  widget: CanvasWidgetItem;
  resolved?: ResolvedWidgetData | null;
  loading?: boolean;
  refreshing?: boolean;
  editMode?: boolean;
  dragging?: boolean;
  handlers?: WidgetInteractionHandlers;
  onQuickAdd?: () => void;
  /** Optional alias for `onQuickAdd` (renders `+` only when a handler is provided). */
  onAdd?: () => void;
  onRename?: (title: string) => void;
  onResize?: (size: WidgetSize) => void;
  onSurfaceChange?: (surface: WidgetSurface) => void;
  onDensityChange?: (density: WidgetDensity) => void;
  onDuplicate?: () => void;
  onRefreshWidget?: () => void;
  onRemove?: () => void;
  onRetry?: () => void;
  onShiftOrder?: (delta: -1 | 1) => void;
}

export function WidgetCardShell(props: WidgetCardShellProps): JSX.Element {
  const isZh = () => resolvedLocale() === "zh-CN";
  const surface = (): WidgetSurface => props.widget.appearance?.surface ?? "default";
  const density = (): WidgetDensity => props.widget.appearance?.density ?? "comfortable";
  const isInverted = () => surface() === "inverted";
  const isCompact = () => density() === "compact";

  const title = () => props.resolved?.title || props.widget.title || props.widget.source_id;
  const iconName = () => resolveIconName(props.resolved?.icon || props.widget.icon, "blocks");
  const targetUri = () => props.resolved?.uri || props.widget.uri;
  const quickAddHandler = () => props.onQuickAdd ?? props.onAdd;
  const hasMenuActions = () =>
    Boolean(
      props.onRename ||
        props.onResize ||
        props.onSurfaceChange ||
        props.onDensityChange ||
        props.onRefreshWidget ||
        props.onDuplicate ||
        props.onRemove,
    );
  const allowedSizes = () =>
    props.widget.supported_sizes?.length ? props.widget.supported_sizes : ALL_WIDGET_SIZES;

  // Tone UI: Fill or border, never both (only dashed frame in edit mode or elevated ring while dragging)
  const surfaceClass = () => {
    if (isInverted()) {
      if (props.dragging) return "bg-foreground border border-ring shadow-tone-m";
      if (props.editMode) return "bg-foreground border border-dashed border-background/35";
      return "bg-foreground";
    }
    if (props.dragging) return "bg-surface border border-ring shadow-tone-m";
    if (props.editMode) return "bg-surface border border-dashed border-outline";
    return "bg-surface";
  };

  const densityClass = () => (isCompact() ? "p-3 gap-2" : "p-4 gap-3");
  const titleColor = () => (isInverted() ? "text-background" : "text-foreground");
  // WCAG AA compliant secondary text in both light & dark modes (and inverted surfaces)
  const secondaryColor = () => (isInverted() ? "text-background/80" : "text-ink-secondary");
  const refreshHintColor = () => (isInverted() ? "text-background/75" : "text-ink-tertiary");
  const headerIconTint = () =>
    isInverted()
      ? "tint-background/85 hover:tint-background"
      : "tint-ink-secondary hover:tint-foreground";
  const iconBtnHover = () =>
    isInverted()
      ? "hover:bg-background/15 active:bg-background/25"
      : "hover:bg-tint-field active:bg-tint-strong";
  const editIconBtnFill = () =>
    isInverted()
      ? "bg-background/15 hover:bg-background/25 active:bg-background/30"
      : "bg-tint-group hover:bg-tint-field active:bg-tint-strong";

  const status = () => {
    if (props.loading && !props.resolved) return "loading" as const;
    return props.resolved?.status ?? "loading";
  };

  return (
    <View
      testID={`widget-card-${props.widget.id}`}
      style={G2}
      class={`flex-1 h-full rounded-[20px] overflow-hidden ${densityClass()} ${surfaceClass()}`}
    >
      {/* Header Row: Monochrome Icon + Title + Silent Refresh Hint + Right Actions */}
      <View class="flex-row items-center justify-between gap-2">
        <View class="flex-row items-center gap-2 flex-1 min-w-0">
          <ToneIcon
            name={iconName()}
            size={15}
            class={isInverted() ? "tint-background/85" : "tint-ink-secondary"}
          />
          <Text class={`text-sm font-medium truncate ${titleColor()}`}>{title()}</Text>
          <If when={Boolean(props.refreshing)}>
            <View
              testID={`widget-refreshing-${props.widget.id}`}
              class="flex-row items-center gap-1 shrink-0"
            >
              <ToneIcon
                name="refresh-cw"
                size={11}
                class={isInverted() ? "tint-background/75" : "tint-ink-tertiary"}
              />
              <Text class={`text-[11px] leading-none ${refreshHintColor()}`}>
                {isZh() ? "更新中" : "Syncing"}
              </Text>
            </View>
          </If>
        </View>

        <If when={!props.editMode}>
          <View class="flex-row items-center gap-0.5 shrink-0">
            <If when={Boolean(quickAddHandler())}>
              <Button
                testID={`widget-quick-add-${props.widget.id}`}
                accessibilityLabel={t("common.add")}
                style={MOTION.press}
                class={`w-6 h-6 rounded-[8px] items-center justify-center ${iconBtnHover()}`}
                onPress={() => quickAddHandler()?.()}
              >
                <ToneIcon name="plus" size={13} class={headerIconTint()} />
              </Button>
            </If>
            <If when={Boolean(targetUri())}>
              <Button
                testID={`widget-open-${props.widget.id}`}
                accessibilityLabel={t("widget.menu.open")}
                style={MOTION.press}
                class={`w-6 h-6 rounded-[8px] items-center justify-center ${iconBtnHover()}`}
                onPress={() => dispatchWidgetAction(targetUri(), undefined, props.handlers)}
              >
                <ToneIcon name="chevron-right" size={13} class={headerIconTint()} />
              </Button>
            </If>
            <If when={hasMenuActions()}>
              <WidgetConfigPopover
                widgetId={props.widget.id}
                title={title()}
                size={props.widget.size}
                allowedSizes={allowedSizes()}
                surface={surface()}
                density={density()}
                inverted={isInverted()}
                onRename={props.onRename}
                onResize={props.onResize}
                onSurfaceChange={props.onSurfaceChange}
                onDensityChange={props.onDensityChange}
                onRefreshWidget={props.onRefreshWidget}
                onDuplicate={props.onDuplicate}
                onRemove={props.onRemove}
              />
            </If>
          </View>
        </If>

        {/* Edit-Mode Quick Controls (Duplicate + Keyboard-accessible Reorder + Remove) */}
        <If when={Boolean(props.editMode)}>
          <View class="flex-row items-center gap-1 shrink-0">
            <If when={Boolean(props.onDuplicate)}>
              <Button
                testID={`widget-duplicate-${props.widget.id}`}
                accessibilityLabel={isZh() ? `复制 ${title()}` : `Duplicate ${title()}`}
                style={MOTION.press}
                class={`w-6 h-6 rounded-[8px] items-center justify-center ${editIconBtnFill()}`}
                onPress={() => props.onDuplicate?.()}
              >
                <ToneIcon
                  name="copy"
                  size={12}
                  class={isInverted() ? "tint-background" : "tint-foreground"}
                />
              </Button>
            </If>
            <If when={Boolean(props.onShiftOrder)}>
              <Button
                testID={`widget-shift-prev-${props.widget.id}`}
                accessibilityLabel={t("widget.moveUpA11y", { title: title() })}
                style={MOTION.press}
                class={`w-6 h-6 rounded-[8px] items-center justify-center ${editIconBtnFill()}`}
                onPress={() => props.onShiftOrder?.(-1)}
              >
                <ToneIcon
                  name="chevron-left"
                  size={13}
                  class={isInverted() ? "tint-background" : "tint-foreground"}
                />
              </Button>
              <Button
                testID={`widget-shift-next-${props.widget.id}`}
                accessibilityLabel={t("widget.moveDownA11y", { title: title() })}
                style={MOTION.press}
                class={`w-6 h-6 rounded-[8px] items-center justify-center ${editIconBtnFill()}`}
                onPress={() => props.onShiftOrder?.(1)}
              >
                <ToneIcon
                  name="chevron-right"
                  size={13}
                  class={isInverted() ? "tint-background" : "tint-foreground"}
                />
              </Button>
            </If>
            <If when={Boolean(props.onRemove)}>
              <Button
                testID={`widget-remove-${props.widget.id}`}
                accessibilityLabel={t("widget.removeA11y", { title: title() })}
                style={MOTION.press}
                class={`w-6 h-6 rounded-[8px] items-center justify-center ${
                  isInverted()
                    ? "bg-background/15 hover:bg-background/25 active:bg-background/30"
                    : "bg-destructive/10 hover:bg-destructive/20"
                }`}
                onPress={() => props.onRemove?.()}
              >
                <ToneIcon
                  name="x"
                  size={13}
                  class={isInverted() ? "tint-background" : "tint-destructive"}
                />
              </Button>
            </If>
          </View>
        </If>
      </View>

      {/* Body Area: 4 explicit states + standard primitive renderer */}
      <View class="flex-1 min-h-0">
        <If when={status() === "loading"}>
          <View class="flex-1 gap-2 justify-center" testID={`widget-loading-${props.widget.id}`}>
            <View
              style={G2}
              class={`h-[22px] w-3/4 rounded-[8px] ${
                isInverted() ? "bg-background/15" : "bg-tint-group"
              }`}
            />
            <View
              style={G2}
              class={`h-[22px] w-full rounded-[8px] ${
                isInverted() ? "bg-background/15" : "bg-tint-group"
              }`}
            />
            <View
              style={G2}
              class={`h-[22px] w-2/3 rounded-[8px] ${
                isInverted() ? "bg-background/15" : "bg-tint-group"
              }`}
            />
          </View>
        </If>

        <If when={status() === "locked"}>
          <View
            class="flex-1 relative justify-center overflow-hidden"
            testID={`widget-locked-${props.widget.id}`}
          >
            {/* Subtle blurred-data skeleton silhouette (Tone UI 90/9/1 monochrome) */}
            <View class="gap-2.5 px-1">
              <View
                style={G2}
                class={`h-[14px] w-3/4 rounded-[6px] ${
                  isInverted() ? "bg-background/15" : "bg-tint-group"
                }`}
              />
              <View
                style={G2}
                class={`h-[14px] w-full rounded-[6px] ${
                  isInverted() ? "bg-background/15" : "bg-tint-group"
                }`}
              />
              <View
                style={G2}
                class={`h-[14px] w-2/3 rounded-[6px] ${
                  isInverted() ? "bg-background/15" : "bg-tint-group"
                }`}
              />
              <View
                style={G2}
                class={`h-[14px] w-5/6 rounded-[6px] ${
                  isInverted() ? "bg-background/15" : "bg-tint-group"
                }`}
              />
            </View>

            {/* Centered monochrome permission lock scrim (high contrast in Light & Dark) */}
            <View class="absolute inset-0 items-center justify-center px-2">
              <View
                style={G2}
                class={`items-center justify-center gap-1.5 px-3.5 py-2.5 rounded-[14px] border max-w-[260px] shadow-tone-s ${
                  isInverted()
                    ? "bg-foreground/95 border-background/25"
                    : "bg-panel/95 border-outline"
                }`}
              >
                <View
                  style={G2}
                  class={`w-7 h-7 rounded-[9px] items-center justify-center ${
                    isInverted() ? "bg-background/15" : "bg-tint-group"
                  }`}
                >
                  <ToneIcon
                    name="lock"
                    size={14}
                    class={isInverted() ? "tint-background/85" : "tint-foreground"}
                  />
                </View>
                <Text class={`text-xs font-semibold text-center ${titleColor()}`}>
                  {t("widget.state.lockedTitle")}
                </Text>
                <Text class={`text-[11px] leading-snug text-center ${secondaryColor()}`}>
                  {props.resolved?.reason || t("widget.state.lockedDesc")}
                </Text>
              </View>
            </View>
          </View>
        </If>

        <If when={status() === "unavailable"}>
          <View
            class="flex-1 items-center justify-center gap-2 px-2"
            testID={`widget-unavailable-${props.widget.id}`}
          >
            <View
              style={G2}
              class={`w-7 h-7 rounded-[9px] items-center justify-center ${
                isInverted() ? "bg-background/15" : "bg-tint-group"
              }`}
            >
              <ToneIcon
                name="blocks"
                size={14}
                class={isInverted() ? "tint-background/85" : "tint-ink-secondary"}
              />
            </View>
            <Text class={`text-sm font-medium text-center ${titleColor()}`}>
              {t("widget.state.unavailableTitle")}
            </Text>
            <Text class={`text-xs text-center ${secondaryColor()}`}>
              {props.resolved?.reason || t("widget.state.unavailableDesc")}
            </Text>
            <If when={Boolean(props.onRemove)}>
              <If
                when={!isInverted()}
                else={
                  <Button
                    testID={`widget-unavailable-remove-${props.widget.id}`}
                    accessibilityLabel={t("common.remove")}
                    style={MOTION.press}
                    class="px-3 py-1 rounded-[9px] bg-background/15 hover:bg-background/25"
                    onPress={() => props.onRemove?.()}
                  >
                    <Text class="text-xs font-medium text-background">{t("common.remove")}</Text>
                  </Button>
                }
              >
                <ToneButton
                  testID={`widget-unavailable-remove-${props.widget.id}`}
                  label={t("common.remove")}
                  variant="ghost"
                  size="sm"
                  onPress={() => props.onRemove?.()}
                />
              </If>
            </If>
          </View>
        </If>

        <If when={status() === "error"}>
          <View
            class="flex-1 items-center justify-center gap-2 px-2"
            testID={`widget-error-${props.widget.id}`}
          >
            <Text
              class={`text-sm font-medium text-center ${
                isInverted() ? "text-background" : "text-destructive"
              }`}
            >
              {t("widget.state.errorTitle")}
            </Text>
            <If when={Boolean(props.resolved?.error)}>
              <Text class={`text-xs text-center ${secondaryColor()}`}>
                {props.resolved?.error ?? ""}
              </Text>
            </If>
            <If when={Boolean(props.onRetry)}>
              <If
                when={!isInverted()}
                else={
                  <Button
                    testID={`widget-error-retry-${props.widget.id}`}
                    accessibilityLabel={t("common.retry")}
                    style={MOTION.press}
                    class="px-3 py-1 rounded-[9px] bg-background/15 hover:bg-background/25"
                    onPress={() => props.onRetry?.()}
                  >
                    <Text class="text-xs font-medium text-background">{t("common.retry")}</Text>
                  </Button>
                }
              >
                <ToneButton
                  testID={`widget-error-retry-${props.widget.id}`}
                  label={t("common.retry")}
                  variant="ghost"
                  size="sm"
                  onPress={() => props.onRetry?.()}
                />
              </If>
            </If>
          </View>
        </If>

        <If when={status() === "ok" && Boolean(props.resolved?.spec)}>
          <WidgetPrimitiveRenderer
            spec={props.resolved!.spec!}
            widgetId={props.widget.id}
            inverted={isInverted()}
            compact={isCompact()}
            handlers={props.handlers}
          />
        </If>
      </View>

      {/* Edit-Mode Bottom Resize Strip (Constrained to supported_sizes) */}
      <If when={Boolean(props.editMode && props.onResize)}>
        <View
          class={`flex-row items-center justify-between gap-1 pt-2 border-t ${
            isInverted() ? "border-background/20" : "border-border/50"
          }`}
        >
          <View class="flex-row items-center gap-1">
            <Each of={allowedSizes()} key={(sz) => sz}>
              {(sz) => (
                <Button
                  testID={`widget-edit-size-${props.widget.id}-${sz()}`}
                  accessibilityLabel={`${t("widget.menu.resize")} ${sz()}`}
                  style={MOTION.press}
                  class={`px-2 py-0.5 rounded-[7px] ${
                    props.widget.size === sz()
                      ? isInverted()
                        ? "bg-background"
                        : "bg-foreground"
                      : isInverted()
                        ? "bg-background/15 hover:bg-background/25"
                        : "bg-tint-group hover:bg-tint-field"
                  }`}
                  onPress={() => props.onResize?.(sz())}
                >
                  <Text
                    class={`text-[11px] font-medium tabular-nums ${
                      props.widget.size === sz()
                        ? isInverted()
                          ? "text-foreground"
                          : "text-background"
                        : titleColor()
                    }`}
                  >
                    {sz()}
                  </Text>
                </Button>
              )}
            </Each>
          </View>
        </View>
      </If>
    </View>
  );
}
