/**
 * WidgetConfigPopover — Inline configuration overlay for Home Bento cards.
 *
 * Tone UI 90/9/1 floating surface (`rounded-[14px]`, `bg-popover`, `border-outline`, `shadow-tone-m`):
 * - Inline card rename (`Input` with independent `signal("")` + CJK IME guard)
 * - Discrete size chip switcher (preserves `widget-menu-size-${widgetId}-${sz}` testID)
 * - Surface toggle: Default paper vs Inverted dark card (preserves `widget-menu-surface-${widgetId}`)
 * - Density toggle: Comfortable vs Compact (`onDensityChange`)
 * - Quick actions: Refresh card, Duplicate card, Remove from Home (preserves `widget-menu-remove-${widgetId}`)
 */
import { type JSX, signal, Text, View } from "nsh";
import { Button, Input, Popover } from "nsh/base";
import { resolvedLocale, t } from "../../lib/i18n";
import type { WidgetDensity, WidgetSize, WidgetSurface } from "../../lib/types";
import { G2, MOTION, ToneIcon } from "../../ui";

export interface WidgetConfigPopoverProps {
  widgetId: string;
  title: string;
  size: WidgetSize;
  allowedSizes: readonly WidgetSize[];
  surface: WidgetSurface;
  density: WidgetDensity;
  inverted?: boolean;
  onRename?: (title: string) => void;
  onResize?: (size: WidgetSize) => void;
  onSurfaceChange?: (surface: WidgetSurface) => void;
  onDensityChange?: (density: WidgetDensity) => void;
  onRefreshWidget?: () => void;
  onDuplicate?: () => void;
  onRemove?: () => void;
}

export function WidgetConfigPopover(props: WidgetConfigPopoverProps): JSX.Element {
  const open = signal<boolean>(false);
  const titleDraft = signal<string>("");
  const composing = signal<boolean>(false);

  const isZh = () => resolvedLocale() === "zh-CN";
  const isInverted = () => props.surface === "inverted";
  const isCompact = () => props.density === "compact";

  const headerIconTint = () =>
    props.inverted
      ? "tint-background/85 hover:tint-background"
      : "tint-ink-secondary hover:tint-foreground";
  const iconBtnHover = () =>
    props.inverted
      ? "hover:bg-background/15 active:bg-background/25"
      : "hover:bg-tint-field active:bg-tint-strong";

  const setOpenState = (next: boolean) => {
    if (next) {
      titleDraft.set(props.title);
      composing.set(false);
    }
    open.set(next);
  };

  const commitRename = () => {
    if (composing()) return;
    const trimmed = titleDraft().trim();
    if (!trimmed) return;
    props.onRename?.(trimmed);
    open.set(false);
  };

  const hasAppearanceSection = () =>
    Boolean(props.onSurfaceChange || props.onDensityChange);
  const hasQuickActions = () =>
    Boolean(props.onRefreshWidget || props.onDuplicate || props.onRemove);

  return (
    <Popover
      open={open()}
      onOpenChange={(e) => setOpenState(e.open)}
      placement="bottom"
      trigger={
        <Button
          testID={`widget-more-${props.widgetId}`}
          accessibilityLabel={t("widget.moreA11y", { title: props.title })}
          style={MOTION.press}
          class={`w-6 h-6 rounded-[8px] items-center justify-center ${iconBtnHover()}`}
        >
          <ToneIcon name="more-horizontal" size={13} class={headerIconTint()} />
        </Button>
      }
    >
      <View
        testID={`widget-config-popover-${props.widgetId}`}
        style={G2}
        class="w-[232px] rounded-[14px] bg-popover border border-outline p-2.5 gap-2 shadow-tone-m"
      >
        {/* 1. Inline Card Rename */}
        <If when={Boolean(props.onRename)}>
          <View class="gap-1">
            <Text class="text-[11px] font-medium text-ink-secondary px-1">
              {isZh() ? "卡片名称" : "Card title"}
            </Text>
            <View class="flex-row items-center gap-1">
              <View class="flex-1 h-7 px-2 rounded-[8px] bg-tint-field justify-center">
                <Input
                  testID={`widget-menu-rename-input-${props.widgetId}`}
                  value={titleDraft()}
                  placeholder={isZh() ? "输入新名称…" : "Enter title…"}
                  submitBehavior="submit"
                  autoCorrect={false}
                  spellCheck={false}
                  class="text-xs text-foreground placeholder:text-ink-tertiary"
                  onCompositionChange={({ composing: isComp }) => composing.set(isComp)}
                  onChange={({ value }) => titleDraft.set(value)}
                  onSubmit={commitRename}
                />
              </View>
              <Button
                testID={`widget-menu-rename-confirm-${props.widgetId}`}
                accessibilityLabel={isZh() ? "确认重命名" : "Confirm rename"}
                style={MOTION.press}
                class="w-7 h-7 rounded-[8px] bg-tint-group hover:bg-tint-field active:bg-tint-strong items-center justify-center shrink-0"
                onPress={commitRename}
              >
                <ToneIcon name="check" size={13} class="tint-foreground" />
              </Button>
            </View>
          </View>
        </If>

        {/* 2. Size Chip Selector */}
        <If when={Boolean(props.onResize)}>
          <View class="gap-1">
            <Text class="text-[11px] font-medium text-ink-secondary px-1">
              {t("widget.menu.resize")}
            </Text>
            <View class="flex-row flex-wrap gap-1">
              <Each of={props.allowedSizes} key={(sz) => sz}>
                {(sz) => (
                  <Button
                    testID={`widget-menu-size-${props.widgetId}-${sz()}`}
                    accessibilityLabel={`${t("widget.menu.resize")} ${sz()}`}
                    style={MOTION.press}
                    class={`px-2 py-1 rounded-[8px] ${
                      props.size === sz()
                        ? "bg-foreground"
                        : "bg-tint-group hover:bg-tint-field active:bg-tint-strong"
                    }`}
                    onPress={() => {
                      props.onResize?.(sz());
                      open.set(false);
                    }}
                  >
                    <Text
                      class={`text-[11px] font-medium tabular-nums ${
                        props.size === sz() ? "text-background" : "text-foreground"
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

        <If when={Boolean((props.onRename || props.onResize) && hasAppearanceSection())}>
          <View class="h-[1px] bg-border/60" />
        </If>

        {/* 3. Surface & Density Controls */}
        <If when={hasAppearanceSection()}>
          <View class="gap-1.5">
            <If when={Boolean(props.onSurfaceChange)}>
              <View class="gap-1">
                <Text class="text-[11px] font-medium text-ink-secondary px-1">
                  {isZh() ? "外观底面" : "Surface"}
                </Text>
                <Button
                  testID={`widget-menu-surface-${props.widgetId}`}
                  accessibilityLabel={
                    isInverted()
                      ? t("widget.menu.surfaceDefault")
                      : t("widget.menu.surfaceInverted")
                  }
                  style={MOTION.press}
                  class="flex-row items-center justify-between gap-2 px-2 py-1.5 rounded-[8px] bg-tint-group hover:bg-tint-field active:bg-tint-strong"
                  onPress={() => {
                    props.onSurfaceChange?.(isInverted() ? "default" : "inverted");
                    open.set(false);
                  }}
                >
                  <View class="flex-row items-center gap-2">
                    <ToneIcon
                      name={isInverted() ? "sun" : "moon"}
                      size={13}
                      class="tint-foreground"
                    />
                    <Text class="text-xs text-foreground">
                      {isInverted()
                        ? t("widget.menu.surfaceDefault")
                        : t("widget.menu.surfaceInverted")}
                    </Text>
                  </View>
                  <Text class="text-[11px] text-ink-tertiary">
                    {isInverted()
                      ? isZh()
                        ? "当前深卡"
                        : "Dark"
                      : isZh()
                        ? "当前纸面"
                        : "Paper"}
                  </Text>
                </Button>
              </View>
            </If>

            <If when={Boolean(props.onDensityChange)}>
              <View class="gap-1">
                <Text class="text-[11px] font-medium text-ink-secondary px-1">
                  {isZh() ? "排版密度" : "Density"}
                </Text>
                <View class="flex-row gap-1">
                  <Button
                    testID={`widget-menu-density-${props.widgetId}-comfortable`}
                    accessibilityLabel={isZh() ? "舒适密度" : "Comfortable density"}
                    style={MOTION.press}
                    class={`flex-1 py-1 rounded-[8px] items-center justify-center ${
                      !isCompact()
                        ? "bg-foreground"
                        : "bg-tint-group hover:bg-tint-field active:bg-tint-strong"
                    }`}
                    onPress={() => {
                      props.onDensityChange?.("comfortable");
                      open.set(false);
                    }}
                  >
                    <Text
                      class={`text-[11px] font-medium ${
                        !isCompact() ? "text-background" : "text-foreground"
                      }`}
                    >
                      {isZh() ? "舒适" : "Comfortable"}
                    </Text>
                  </Button>
                  <Button
                    testID={`widget-menu-density-${props.widgetId}-compact`}
                    accessibilityLabel={isZh() ? "紧凑密度" : "Compact density"}
                    style={MOTION.press}
                    class={`flex-1 py-1 rounded-[8px] items-center justify-center ${
                      isCompact()
                        ? "bg-foreground"
                        : "bg-tint-group hover:bg-tint-field active:bg-tint-strong"
                    }`}
                    onPress={() => {
                      props.onDensityChange?.("compact");
                      open.set(false);
                    }}
                  >
                    <Text
                      class={`text-[11px] font-medium ${
                        isCompact() ? "text-background" : "text-foreground"
                      }`}
                    >
                      {isZh() ? "紧凑" : "Compact"}
                    </Text>
                  </Button>
                </View>
              </View>
            </If>
          </View>
        </If>

        <If
          when={Boolean(
            (props.onRename || props.onResize || hasAppearanceSection()) && hasQuickActions(),
          )}
        >
          <View class="h-[1px] bg-border/60" />
        </If>

        {/* 4. Quick Actions */}
        <If when={hasQuickActions()}>
          <View class="gap-0.5">
            <If when={Boolean(props.onRefreshWidget)}>
              <Button
                testID={`widget-menu-refresh-${props.widgetId}`}
                accessibilityLabel={isZh() ? "刷新此卡片" : "Refresh card"}
                style={MOTION.press}
                class="flex-row items-center gap-2 px-2 py-1.5 rounded-[8px] hover:bg-tint-field active:bg-tint-strong"
                onPress={() => {
                  open.set(false);
                  props.onRefreshWidget?.();
                }}
              >
                <ToneIcon name="refresh-cw" size={13} class="tint-foreground" />
                <Text class="text-xs text-foreground">
                  {isZh() ? "刷新此卡片" : "Refresh card"}
                </Text>
              </Button>
            </If>

            <If when={Boolean(props.onDuplicate)}>
              <Button
                testID={`widget-menu-duplicate-${props.widgetId}`}
                accessibilityLabel={isZh() ? "复制一份" : "Duplicate card"}
                style={MOTION.press}
                class="flex-row items-center gap-2 px-2 py-1.5 rounded-[8px] hover:bg-tint-field active:bg-tint-strong"
                onPress={() => {
                  open.set(false);
                  props.onDuplicate?.();
                }}
              >
                <ToneIcon name="copy" size={13} class="tint-foreground" />
                <Text class="text-xs text-foreground">
                  {isZh() ? "复制一份" : "Duplicate"}
                </Text>
              </Button>
            </If>

            <If when={Boolean(props.onRemove)}>
              <Button
                testID={`widget-menu-remove-${props.widgetId}`}
                accessibilityLabel={t("widget.removeA11y", { title: props.title })}
                style={MOTION.press}
                class="flex-row items-center gap-2 px-2 py-1.5 rounded-[8px] hover:bg-tint-field active:bg-tint-strong"
                onPress={() => {
                  open.set(false);
                  props.onRemove?.();
                }}
              >
                <ToneIcon name="x" size={13} class="tint-destructive" />
                <Text class="text-xs text-destructive">{t("widget.menu.remove")}</Text>
              </Button>
            </If>
          </View>
        </If>
      </View>
    </Popover>
  );
}
