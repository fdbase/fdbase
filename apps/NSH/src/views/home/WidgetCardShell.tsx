/**
 * WidgetCardShell — Apple G² continuous-corner card shell for Home Bento widgets.
 * Supports `default` / `inverted` Tone UI surfaces, monochrome ToneIcon header,
 * silent right-side actions (+ / ↗ / ... Popover menu), and explicit
 * `loading` / `locked` / `unavailable` / `error` states.
 */
import { type JSX, signal, Text, View } from "nsh";
import { Button, Popover } from "nsh/base";
import { t } from "../../lib/i18n";
import type {
  CanvasWidgetItem,
  ResolvedWidgetData,
  WidgetSize,
  WidgetSurface,
} from "../../lib/types";
import { G2, MOTION, ToneButton, ToneIcon } from "../../ui";
import { ALL_WIDGET_SIZES } from "./defaults";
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
  editMode?: boolean;
  dragging?: boolean;
  handlers?: WidgetInteractionHandlers;
  onQuickAdd?: () => void;
  onResize?: (size: WidgetSize) => void;
  onSurfaceChange?: (surface: WidgetSurface) => void;
  onRemove?: () => void;
  onRetry?: () => void;
  onShiftOrder?: (delta: -1 | 1) => void;
}

export function WidgetCardShell(props: WidgetCardShellProps): JSX.Element {
  const menuOpen = signal<boolean>(false);

  const isInverted = () => props.widget.appearance?.surface === "inverted";
  const title = () => props.resolved?.title || props.widget.title || props.widget.source_id;
  const iconName = () => resolveIconName(props.resolved?.icon || props.widget.icon, "blocks");
  const targetUri = () => props.resolved?.uri || props.widget.uri;
  const allowedSizes = () =>
    props.widget.supported_sizes?.length ? props.widget.supported_sizes : ALL_WIDGET_SIZES;

  const surfaceClass = () =>
    isInverted()
      ? "bg-foreground border border-foreground"
      : "bg-surface border border-border/60";
  const titleColor = () => (isInverted() ? "text-background" : "text-foreground");
  const mutedColor = () => (isInverted() ? "text-background/70" : "text-ink-tertiary");
  const iconBtnHover = () =>
    isInverted()
      ? "hover:bg-background/15 active:bg-background/25"
      : "hover:bg-tint-field active:bg-tint-strong";

  const status = () => {
    if (props.loading && !props.resolved) return "loading" as const;
    return props.resolved?.status ?? "loading";
  };

  return (
    <View
      testID={`widget-card-${props.widget.id}`}
      style={G2}
      class={`flex-1 h-full rounded-[20px] p-4 gap-3 overflow-hidden ${surfaceClass()} ${
        props.dragging ? "border-ring shadow-md" : ""
      } ${props.editMode ? "border-dashed" : ""}`}
    >
      {/* Header Row: Monochrome Icon + Title + Silent Right Actions */}
      <View class="flex-row items-center justify-between gap-2">
        <View class="flex-row items-center gap-2 flex-1 min-w-0">
          <ToneIcon name={iconName()} size={15} />
          <Text class={`text-sm font-medium truncate flex-1 ${titleColor()}`}>{title()}</Text>
        </View>

        <If when={!props.editMode}>
          <View class="flex-row items-center gap-0.5">
            <If when={Boolean(props.onQuickAdd)}>
              <Button
                testID={`widget-quick-add-${props.widget.id}`}
                accessibilityLabel={t("common.add")}
                style={MOTION.press}
                class={`w-6 h-6 rounded-[8px] items-center justify-center ${iconBtnHover()}`}
                onPress={() => props.onQuickAdd?.()}
              >
                <ToneIcon name="plus" size={13} />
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
                <ToneIcon name="chevron-right" size={13} />
              </Button>
            </If>
            <Popover
              open={menuOpen()}
              onOpenChange={(e) => menuOpen.set(e.open)}
              placement="bottom"
              trigger={
                <Button
                  testID={`widget-more-${props.widget.id}`}
                  accessibilityLabel={t("widget.moreA11y", { title: title() })}
                  style={MOTION.press}
                  class={`w-6 h-6 rounded-[8px] items-center justify-center ${iconBtnHover()}`}
                  onPress={() => menuOpen.set(!menuOpen())}
                >
                  <ToneIcon name="more-horizontal" size={13} />
                </Button>
              }
            >
              <View
                style={G2}
                class="min-w-[180px] rounded-[14px] bg-popover border border-border/70 p-2 gap-1.5 shadow-md"
              >
                <Text class="text-[11px] font-medium text-ink-tertiary px-2 pt-0.5">
                  {t("widget.menu.resize")}
                </Text>
                <View class="flex-row flex-wrap gap-1 px-1">
                  <Each of={allowedSizes()} key={(sz) => sz}>
                    {(sz) => (
                      <Button
                        testID={`widget-menu-size-${props.widget.id}-${sz()}`}
                        class={`px-2 py-1 rounded-[8px] ${
                          props.widget.size === sz()
                            ? "bg-foreground"
                            : "bg-tint-group hover:bg-tint-field"
                        }`}
                        onPress={() => {
                          props.onResize?.(sz());
                          menuOpen.set(false);
                        }}
                      >
                        <Text
                          class={`text-[11px] font-medium ${
                            props.widget.size === sz() ? "text-background" : "text-foreground"
                          }`}
                        >
                          {sz()}
                        </Text>
                      </Button>
                    )}
                  </Each>
                </View>

                <View class="h-[1px] bg-border/60 my-0.5" />

                <Button
                  testID={`widget-menu-surface-${props.widget.id}`}
                  class="flex-row items-center gap-2 px-2 py-1.5 rounded-[8px] hover:bg-tint-field"
                  onPress={() => {
                    props.onSurfaceChange?.(isInverted() ? "default" : "inverted");
                    menuOpen.set(false);
                  }}
                >
                  <ToneIcon name={isInverted() ? "sun" : "moon"} size={13} />
                  <Text class="text-xs text-foreground">
                    {isInverted()
                      ? t("widget.menu.surfaceDefault")
                      : t("widget.menu.surfaceInverted")}
                  </Text>
                </Button>

                <Button
                  testID={`widget-menu-remove-${props.widget.id}`}
                  class="flex-row items-center gap-2 px-2 py-1.5 rounded-[8px] hover:bg-tint-field"
                  onPress={() => {
                    menuOpen.set(false);
                    props.onRemove?.();
                  }}
                >
                  <ToneIcon name="x" size={13} />
                  <Text class="text-xs text-destructive">{t("widget.menu.remove")}</Text>
                </Button>
              </View>
            </Popover>
          </View>
        </If>

        {/* Edit-Mode Quick Controls (Keyboard-accessible Reorder + Remove) */}
        <If when={Boolean(props.editMode)}>
          <View class="flex-row items-center gap-1">
            <Button
              testID={`widget-shift-prev-${props.widget.id}`}
              accessibilityLabel={t("widget.moveUpA11y", { title: title() })}
              class={`w-6 h-6 rounded-[8px] items-center justify-center ${iconBtnHover()}`}
              onPress={() => props.onShiftOrder?.(-1)}
            >
              <ToneIcon name="chevron-left" size={13} />
            </Button>
            <Button
              testID={`widget-shift-next-${props.widget.id}`}
              accessibilityLabel={t("widget.moveDownA11y", { title: title() })}
              class={`w-6 h-6 rounded-[8px] items-center justify-center ${iconBtnHover()}`}
              onPress={() => props.onShiftOrder?.(1)}
            >
              <ToneIcon name="chevron-right" size={13} />
            </Button>
            <Button
              testID={`widget-remove-${props.widget.id}`}
              accessibilityLabel={t("widget.removeA11y", { title: title() })}
              class="w-6 h-6 rounded-[8px] items-center justify-center bg-destructive/10 hover:bg-destructive/20"
              onPress={() => props.onRemove?.()}
            >
              <ToneIcon name="x" size={13} />
            </Button>
          </View>
        </If>
      </View>

      {/* Body Area: 4 explicit states + standard primitive renderer */}
      <View class="flex-1 min-h-0">
        <If when={status() === "loading"}>
          <View class="flex-1 gap-2 justify-center" testID={`widget-loading-${props.widget.id}`}>
            <View style={G2} class="h-[22px] w-3/4 rounded-[8px] bg-tint-group" />
            <View style={G2} class="h-[22px] w-full rounded-[8px] bg-tint-group" />
            <View style={G2} class="h-[22px] w-2/3 rounded-[8px] bg-tint-group" />
          </View>
        </If>

        <If when={status() === "locked"}>
          <View
            class="flex-1 relative justify-center overflow-hidden"
            testID={`widget-locked-${props.widget.id}`}
          >
            {/* Subtle blurred-data skeleton silhouette (Tone UI 90/9/1 monochrome) */}
            <View class="gap-2.5 opacity-45 px-1">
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

            {/* Centered monochrome permission lock scrim */}
            <View class="absolute inset-0 items-center justify-center px-2">
              <View
                style={G2}
                class={`items-center justify-center gap-1.5 px-3.5 py-2.5 rounded-[14px] border max-w-[260px] ${
                  isInverted()
                    ? "bg-foreground/95 border-background/20"
                    : "bg-surface/95 border-border/70"
                }`}
              >
                <View
                  style={G2}
                  class={`w-7 h-7 rounded-[9px] items-center justify-center ${
                    isInverted() ? "bg-background/12" : "bg-tint-group"
                  }`}
                >
                  <ToneIcon name="lock" size={14} />
                </View>
                <Text class={`text-xs font-semibold text-center ${titleColor()}`}>
                  {t("widget.state.lockedTitle")}
                </Text>
                <Text class={`text-[11px] leading-snug text-center ${mutedColor()}`}>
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
            <Text class={`text-sm font-medium text-center ${titleColor()}`}>
              {t("widget.state.unavailableTitle")}
            </Text>
            <Text class={`text-xs text-center ${mutedColor()}`}>
              {props.resolved?.reason || t("widget.state.unavailableDesc")}
            </Text>
            <If when={Boolean(props.onRemove)}>
              <ToneButton
                label={t("common.remove")}
                variant="ghost"
                size="sm"
                onPress={() => props.onRemove?.()}
              />
            </If>
          </View>
        </If>

        <If when={status() === "error"}>
          <View
            class="flex-1 items-center justify-center gap-2 px-2"
            testID={`widget-error-${props.widget.id}`}
          >
            <Text class="text-sm font-medium text-destructive text-center">
              {t("widget.state.errorTitle")}
            </Text>
            <If when={Boolean(props.resolved?.error)}>
              <Text class={`text-xs text-center ${mutedColor()}`}>
                {props.resolved?.error ?? ""}
              </Text>
            </If>
            <If when={Boolean(props.onRetry)}>
              <ToneButton
                label={t("common.retry")}
                variant="ghost"
                size="sm"
                onPress={() => props.onRetry?.()}
              />
            </If>
          </View>
        </If>

        <If when={status() === "ok" && Boolean(props.resolved?.spec)}>
          <WidgetPrimitiveRenderer
            spec={props.resolved!.spec!}
            inverted={isInverted()}
            handlers={props.handlers}
          />
        </If>
      </View>

      {/* Edit-Mode Bottom Resize Strip (Constrained to supported_sizes) */}
      <If when={Boolean(props.editMode)}>
        <View class="flex-row items-center justify-between gap-1 pt-2 border-t border-border/50">
          <View class="flex-row items-center gap-1">
            <Each of={allowedSizes()} key={(sz) => sz}>
              {(sz) => (
                <Button
                  testID={`widget-edit-size-${props.widget.id}-${sz()}`}
                  class={`px-2 py-0.5 rounded-[7px] ${
                    props.widget.size === sz()
                      ? isInverted()
                        ? "bg-background"
                        : "bg-foreground"
                      : isInverted()
                        ? "bg-background/15"
                        : "bg-tint-group hover:bg-tint-field"
                  }`}
                  onPress={() => props.onResize?.(sz())}
                >
                  <Text
                    class={`text-[11px] font-medium ${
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
