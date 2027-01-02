/**
 * HomeHeaderBar — Space title, soft date/greeting subtitle, edit/action controls,
 * and multi-canvas page tabs with lightweight management popover (Tone UI 90/9/1).
 *
 * Strictly preserves all legacy testIDs:
 * `home-space-title`, `home-greeting`, `home-create-page-btn`, `home-edit-layout-btn`,
 * `home-reset-default-btn`, `home-done-edit-btn`, `home-add-widget-btn`, `home-canvas-tabs`.
 */
import { type JSX, signal, Text, View } from "nsh";
import { Button, Input, Popover } from "nsh/base";
import { resolvedLocale, t } from "../../lib/i18n";
import { getWorkbenchShortcutLabel } from "../../lib/shortcuts";
import { commandPaletteOpen } from "../../lib/store";
import type { CanvasRecord } from "../../lib/types";
import { openCompanionChatInSidePane } from "../../shell/sidepane";
import { G2, MOTION, ToneButton, ToneIcon, ToneSegmented } from "../../ui";

export interface HomeHeaderBarProps {
  spaceName: string;
  greetingLine: string;
  editMode: boolean;
  canUndo: boolean;
  canvases: readonly CanvasRecord[];
  activeCanvasId: string;
  onCreatePage: () => void;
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
  const manageOpen = signal<boolean>(false);
  const renameDraft = signal<string>("");
  const composing = signal<boolean>(false);

  const isZh = () => resolvedLocale() === "zh-CN";
  const commandPaletteShortcut = () => getWorkbenchShortcutLabel("command_palette.toggle");
  const activeCanvas = () =>
    props.canvases.find((c) => c.id === props.activeCanvasId) ?? props.canvases[0] ?? null;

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

        <View class="flex-row items-center gap-2 flex-wrap">
          <If when={!props.editMode}>
            <Button
              testID="home-open-command-palette-btn"
              accessibilityLabel={t("nav.searchAndCommand")}
              style={{ ...G2, ...MOTION.press }}
              class="min-h-7 px-2.5 py-0.5 rounded-sm bg-tint-group hover:bg-tint-field active:bg-tint-strong border border-border/60 flex-row items-center gap-1.5 focus-visible:outline-2 focus-visible:outline-ring"
              onPress={() => commandPaletteOpen.set(true)}
            >
              <ToneIcon name="search" size={13} class="tint-ink-secondary" />
              <Text class="text-sm text-ink-secondary">
                {isZh() ? "搜索" : "Search"}
              </Text>
              <If when={Boolean(commandPaletteShortcut())}>
                <Text class="text-xs text-ink-tertiary tabular-nums">
                  {commandPaletteShortcut()}
                </Text>
              </If>
            </Button>
            <ToneButton
              label={t("sidepane.launcher.chat")}
              variant="ghost"
              size="sm"
              testID="home-open-sidepane-btn"
              onPress={() => openCompanionChatInSidePane(props.spaceName)}
            >
              <ToneIcon name="panel-right" size={13} class="tint-ink-secondary" />
            </ToneButton>
            <ToneButton
              label={t("home.newDoc")}
              variant="ghost"
              size="sm"
              testID="home-create-page-btn"
              onPress={() => props.onCreatePage()}
            />
            <ToneButton
              label={t("home.editLayout")}
              variant="secondary"
              size="sm"
              testID="home-edit-layout-btn"
              onPress={() => props.onToggleEdit(true)}
            />
          </If>

          <If when={props.editMode}>
            <ToneButton
              label={isZh() ? "自动整理" : "Compact"}
              variant="ghost"
              size="sm"
              testID="home-compact-layout-btn"
              onPress={() => props.onCompactLayout()}
            />
            <If when={props.canUndo}>
              <ToneButton
                label={t("common.undo")}
                variant="ghost"
                size="sm"
                testID="home-undo-layout-btn"
                onPress={() => props.onUndo()}
              />
            </If>
            <ToneButton
              label={t("home.resetDefault")}
              variant="ghost"
              size="sm"
              testID="home-reset-default-btn"
              onPress={() => props.onResetDefault()}
            />
            <ToneButton
              label={t("home.doneEditing")}
              variant="primary"
              size="sm"
              testID="home-done-edit-btn"
              onPress={() => props.onToggleEdit(false)}
            />
          </If>

          <ToneButton
            label={t("home.addWidget")}
            variant={props.editMode ? "secondary" : "primary"}
            size="sm"
            testID="home-add-widget-btn"
            onPress={() => props.onOpenGallery()}
          />
        </View>
      </View>

      {/* Multi-Canvas Page Tabs + Restrained `+` New Page & Manage Popover */}
      <If when={props.canvases.length > 1 || props.editMode}>
        <View class="flex-row items-center gap-2 flex-wrap" testID="home-canvas-tabs">
          <If when={props.canvases.length > 1}>
            <ToneSegmented
              value={() => props.activeCanvasId}
              items={props.canvases.map((c) => ({ value: c.id, label: c.title }))}
              onChange={(id) => props.onSwitchCanvas(id)}
            />
          </If>

          <Button
            testID="home-new-canvas-btn"
            accessibilityLabel={isZh() ? "新建桌面页" : "New home page"}
            style={{ ...G2, ...MOTION.press }}
            class="h-8 px-2.5 rounded-[9px] bg-tint-group hover:bg-tint-field active:bg-tint-strong flex-row items-center gap-1"
            onPress={() => props.onOpenCreateCanvas()}
          >
            <ToneIcon name="plus" size={13} class="tint-ink-secondary" />
            <If when={props.canvases.length <= 1}>
              <Text class="text-sm text-ink-secondary">
                {isZh() ? "新建桌面页" : "New page"}
              </Text>
            </If>
          </Button>

          <If when={props.canvases.length > 1 && Boolean(activeCanvas())}>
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
