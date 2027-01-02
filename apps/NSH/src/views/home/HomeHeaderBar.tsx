/**
 * HomeHeaderBar — Space title, soft date/greeting subtitle, single understated dropdown menu
 * (`Popover`) for all home customization actions, and multi-canvas page tabs (Tone UI 90/9/1).
 *
 * Clicking the single top-right icon (`home-actions-menu-btn`) opens a clean popover dropdown
 * without layout shift; entering layout-edit mode only reveals a compact `Done` button beside it.
 */
import { type JSX, signal, Text, View } from "nsh";
import { Button, Input, Popover } from "nsh/base";
import { resolvedLocale, t } from "../../lib/i18n";
import type { CanvasRecord } from "../../lib/types";
import { G2, MOTION, ToneButton, ToneIcon, ToneSegmented, ToneTooltip } from "../../ui";

export interface HomeHeaderBarProps {
  spaceName: string;
  greetingLine: string;
  editMode: boolean;
  canUndo: boolean;
  canvases: readonly CanvasRecord[];
  activeCanvasId: string;
  onToggleEdit: (editing: boolean) => void;
  onCompactLayout: () => void;
  onUndo: () => void;
  onResetDefault: () => void;
  onOpenGallery: () => void;
  onSwitchCanvas: (canvasId: string) => void;
  onOpenCreateCanvas: () => void;
  onRenameCanvas: (canvasId: string, title: string) => void;
  onDeleteCanvas: (canvasId: string) => void;
}

export function HomeHeaderBar(props: HomeHeaderBarProps): JSX.Element {
  const actionsOpen = signal<boolean>(false);
  const manageOpen = signal<boolean>(false);
  const renameDraft = signal<string>("");
  const composing = signal<boolean>(false);

  const isZh = () => resolvedLocale() === "zh-CN";
  const activeCanvas = () =>
    props.canvases.find((c) => c.id === props.activeCanvasId) ?? props.canvases[0] ?? null;

  const runAction = (fn: () => void) => {
    actionsOpen.set(false);
    fn();
  };

  const setManageOpen = (next: boolean) => {
    if (next) {
      renameDraft.set(activeCanvas()?.title ?? "");
      composing.set(false);
    }
    manageOpen.set(next);
  };

  const commitRename = () => {
    if (composing()) return;
    const target = activeCanvas();
    const trimmed = renameDraft().trim();
    if (!target || !trimmed) return;
    props.onRenameCanvas(target.id, trimmed);
    manageOpen.set(false);
  };

  return (
    <View class="gap-3">
      {/* Top Row: Space Title + Soft Date / Greeting Subtitle + Controls */}
      <View class="flex-row items-center justify-between gap-4 flex-wrap">
        <View class="gap-0.5">
          <Text class="text-2xl font-semibold text-foreground" testID="home-space-title">
            {props.spaceName}
          </Text>
          <Text class="text-sm text-ink-tertiary tabular-nums" testID="home-greeting">
            {props.greetingLine}
          </Text>
        </View>

        <View class="flex-row items-center gap-2">
          <If when={props.editMode}>
            <ToneButton
              label={t("home.doneEditing")}
              variant="primary"
              size="sm"
              testID="home-done-edit-btn"
              onPress={() => props.onToggleEdit(false)}
            />
          </If>

          <Popover
            open={actionsOpen()}
            onOpenChange={(e) => actionsOpen.set(e.open)}
            placement="bottom"
            align="end"
            offset={6}
            popupStyle={MOTION.popover}
            popupStartingClass="opacity-0 scale-[0.97] -translate-y-1"
            trigger={
              <Button
                testID="home-actions-menu-btn"
                accessibilityLabel={isZh() ? "自定义主页" : "Customize home"}
                tooltip={
                  actionsOpen() ? undefined : (
                    <ToneTooltip
                      label={isZh() ? "自定义主页" : "Customize home"}
                      placement="bottom"
                    />
                  )
                }
                style={MOTION.press}
                class={`w-7 h-7 rounded-[8px] items-center justify-center hover:bg-tint-field active:scale-[0.96] focus-visible:outline-2 focus-visible:outline-ring ${
                  actionsOpen() ? "bg-tint-field" : ""
                }`}
              >
                <ToneIcon
                  name="sliders-horizontal"
                  size={15}
                  class={actionsOpen() ? "tint-foreground" : "tint-ink-secondary"}
                />
              </Button>
            }
          >
            <View
              testID="home-actions-popover"
              style={G2}
              class="w-[192px] rounded-[14px] bg-popover border border-outline p-1.5 gap-0.5 shadow-tone-m"
            >
              <Button
                testID="home-add-widget-btn"
                style={MOTION.press}
                class="flex-row items-center gap-2.5 px-2.5 py-1.5 rounded-[8px] hover:bg-tint-field active:bg-tint-strong"
                onPress={() => runAction(() => props.onOpenGallery())}
              >
                <ToneIcon name="plus" size={14} class="tint-ink-secondary" />
                <Text class="text-sm text-foreground">{t("home.addWidget")}</Text>
              </Button>

              <Button
                testID="home-edit-layout-btn"
                style={MOTION.press}
                class="flex-row items-center gap-2.5 px-2.5 py-1.5 rounded-[8px] hover:bg-tint-field active:bg-tint-strong"
                onPress={() => runAction(() => props.onToggleEdit(!props.editMode))}
              >
                <ToneIcon
                  name={props.editMode ? "check" : "sliders-horizontal"}
                  size={14}
                  class="tint-ink-secondary"
                />
                <Text class="text-sm text-foreground">
                  {props.editMode ? t("home.doneEditing") : t("home.editLayout")}
                </Text>
              </Button>

              <Button
                testID="home-compact-layout-btn"
                style={MOTION.press}
                class="flex-row items-center gap-2.5 px-2.5 py-1.5 rounded-[8px] hover:bg-tint-field active:bg-tint-strong"
                onPress={() => runAction(() => props.onCompactLayout())}
              >
                <ToneIcon name="minimize-2" size={14} class="tint-ink-secondary" />
                <Text class="text-sm text-foreground">
                  {isZh() ? "自动整理" : "Compact layout"}
                </Text>
              </Button>

              <Button
                testID="home-new-canvas-btn"
                style={MOTION.press}
                class="flex-row items-center gap-2.5 px-2.5 py-1.5 rounded-[8px] hover:bg-tint-field active:bg-tint-strong"
                onPress={() => runAction(() => props.onOpenCreateCanvas())}
              >
                <ToneIcon name="layout-dashboard" size={14} class="tint-ink-secondary" />
                <Text class="text-sm text-foreground">
                  {isZh() ? "新建桌面页" : "New home page"}
                </Text>
              </Button>

              <View class="h-[1px] bg-border/60 my-1" />

              <If when={props.canUndo}>
                <Button
                  testID="home-undo-layout-btn"
                  style={MOTION.press}
                  class="flex-row items-center gap-2.5 px-2.5 py-1.5 rounded-[8px] hover:bg-tint-field active:bg-tint-strong"
                  onPress={() => runAction(() => props.onUndo())}
                >
                  <ToneIcon name="undo-2" size={14} class="tint-ink-secondary" />
                  <Text class="text-sm text-foreground">{t("common.undo")}</Text>
                </Button>
              </If>

              <Button
                testID="home-reset-default-btn"
                style={MOTION.press}
                class="flex-row items-center gap-2.5 px-2.5 py-1.5 rounded-[8px] hover:bg-tint-field active:bg-tint-strong"
                onPress={() => runAction(() => props.onResetDefault())}
              >
                <ToneIcon name="rotate-ccw" size={14} class="tint-ink-secondary" />
                <Text class="text-sm text-foreground">{t("home.resetDefault")}</Text>
              </Button>
            </View>
          </Popover>
        </View>
      </View>

      {/* Multi-Canvas Page Tabs (only shown when >1 home page exists; zero edit-mode shift) */}
      <If when={props.canvases.length > 1}>
        <View class="flex-row items-center gap-2 flex-wrap" testID="home-canvas-tabs">
          <ToneSegmented
            value={() => props.activeCanvasId}
            items={props.canvases.map((c) => ({ value: c.id, label: c.title }))}
            onChange={(id) => props.onSwitchCanvas(id)}
          />

          <Button
            testID="home-tabs-new-canvas-btn"
            accessibilityLabel={isZh() ? "新建桌面页" : "New home page"}
            style={{ ...G2, ...MOTION.press }}
            class="w-7 h-7 rounded-[9px] bg-tint-group hover:bg-tint-field active:bg-tint-strong items-center justify-center"
            onPress={() => props.onOpenCreateCanvas()}
          >
            <ToneIcon name="plus" size={13} class="tint-ink-secondary" />
          </Button>

          <If when={Boolean(activeCanvas())}>
            <Popover
              open={manageOpen()}
              onOpenChange={(e) => setManageOpen(e.open)}
              placement="bottom"
              trigger={
                <Button
                  testID="home-canvas-manage-btn"
                  accessibilityLabel={isZh() ? "管理当前桌面页" : "Manage current page"}
                  style={{ ...G2, ...MOTION.press }}
                  class="w-7 h-7 rounded-[9px] bg-tint-group hover:bg-tint-field active:bg-tint-strong items-center justify-center"
                >
                  <ToneIcon name="more-horizontal" size={13} class="tint-ink-secondary" />
                </Button>
              }
            >
              <View
                testID="home-canvas-manage-popover"
                style={G2}
                class="w-[224px] rounded-[14px] bg-popover border border-outline p-2.5 gap-2 shadow-tone-m"
              >
                <View class="gap-1">
                  <Text class="text-sm font-medium text-ink-secondary px-1">
                    {isZh() ? "重命名当前桌面页" : "Rename page"}
                  </Text>
                  <View class="flex-row items-center gap-1">
                    <View class="flex-1 min-h-8 px-2 rounded-[8px] bg-tint-field justify-center">
                      <Input
                        testID="home-canvas-rename-input"
                        value={renameDraft()}
                        placeholder={isZh() ? "输入桌面页名称…" : "Enter page name…"}
                        submitBehavior="submit"
                        autoCorrect={false}
                        spellCheck={false}
                        class="text-base text-foreground placeholder:text-ink-tertiary"
                        onCompositionChange={({ composing: isComp }) => composing.set(isComp)}
                        onChange={({ value }) => renameDraft.set(value)}
                        onSubmit={commitRename}
                      />
                    </View>
                    <Button
                      testID="home-canvas-rename-confirm"
                      accessibilityLabel={isZh() ? "确认重命名" : "Confirm rename"}
                      style={MOTION.press}
                      class="w-8 h-8 rounded-[8px] bg-tint-group hover:bg-tint-field active:bg-tint-strong items-center justify-center shrink-0"
                      onPress={commitRename}
                    >
                      <ToneIcon name="check" size={13} class="tint-foreground" />
                    </Button>
                  </View>
                </View>

                <View class="h-[1px] bg-border/60" />

                <Button
                  testID="home-canvas-delete-btn"
                  accessibilityLabel={isZh() ? "删除此桌面页" : "Delete page"}
                  style={MOTION.press}
                  class="flex-row items-center gap-2 px-2 py-1.5 rounded-[8px] hover:bg-tint-field active:bg-tint-strong"
                  onPress={() => {
                    const target = activeCanvas();
                    manageOpen.set(false);
                    if (target) props.onDeleteCanvas(target.id);
                  }}
                >
                  <ToneIcon name="x" size={13} class="tint-destructive" />
                  <Text class="text-base text-destructive">
                    {isZh() ? "删除此桌面页" : "Delete page"}
                  </Text>
                </Button>
              </View>
            </Popover>
          </If>
        </View>
      </If>
    </View>
  );
}
