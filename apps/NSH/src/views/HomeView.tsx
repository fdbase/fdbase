/**
 * HomeView — Composable Bento Grid workspace home (ADR-0004 Wave 2).
 *
 * Thin, declarative shell composing:
 * - `useHomeCanvasController` (SWR cache, undo stack, persistence, multi-canvas lifecycle)
 * - `HomeHeaderBar` (space title, greeting, edit controls, multi-page tabs & management)
 * - `HomeCommandBar` (elevated 48px AI & slash-command / natural-language layout bar)
 * - `BentoGrid` (responsive 4/2/1 grid with drag reflow, single-card refresh, config popover)
 * - `WidgetGallerySheet` (search, added-count badges, table configurator, scene templates)
 */
import { computed, type JSX, Scroll, Text, View } from "nsh";
import { Button } from "nsh/base";
import { resolvedLocale, t } from "../lib/i18n";
import { activeSpace, currentUser, navigate } from "../lib/store";
import { G2, MOTION, ToneButton, ToneDialog, ToneIcon, ToneInput } from "../ui";
import { BentoGrid } from "./home/BentoGrid";
import { getHomeTemplates } from "./home/defaults";
import { HomeCommandBar } from "./home/HomeCommandBar";
import { HomeHeaderBar } from "./home/HomeHeaderBar";
import {
  dispatchHomeWidgetUri,
  formatHomeSubtitle,
  formatSoftDateSubtitle,
  useHomeCanvasController,
} from "./home/useHomeCanvasController";
import { WidgetGallerySheet } from "./home/WidgetGallerySheet";

export { dispatchHomeWidgetUri, formatHomeSubtitle, formatSoftDateSubtitle };

function isZhLocale(): boolean {
  return resolvedLocale() === "zh-CN";
}

export function HomeView(): JSX.Element {
  const ctrl = useHomeCanvasController({
    onDispatchUri: dispatchHomeWidgetUri,
  });

  const greetingLine = computed(() => formatHomeSubtitle(currentUser()?.name));
  const templates = getHomeTemplates();

  return (
    <View class="flex-1 bg-background" testID="home-view">
      <Scroll class="flex-1" contentClass="px-8 py-6 gap-6 max-w-[1160px] w-full self-center">
        <HomeHeaderBar
          spaceName={activeSpace().name}
          greetingLine={greetingLine()}
          editMode={ctrl.editMode()}
          canUndo={ctrl.canUndo()}
          canvases={ctrl.canvases()}
          activeCanvasId={ctrl.activeCanvasId()}
          onCreatePage={ctrl.openCreatePageDialog}
          onToggleEdit={(editing) => ctrl.editMode.set(editing)}
          onCompactLayout={ctrl.handleCompactLayout}
          onUndo={() => void ctrl.handleUndo()}
          onResetDefault={() => void ctrl.handleResetDefault()}
          onOpenGallery={() => ctrl.galleryOpen.set(true)}
          onSwitchCanvas={ctrl.handleSwitchCanvas}
          onOpenCreateCanvas={ctrl.openCreateCanvasDialog}
          onRenameCanvas={(id, title) => void ctrl.handleRenameCanvas(id, title)}
          onDeleteCanvas={(id) => void ctrl.handleDeleteCanvas(id)}
        />

        <HomeCommandBar
          layout={ctrl.activeLayout()}
          sources={ctrl.sources()}
          onApplyIntent={ctrl.handleApplyIntent}
          onAskAi={(prompt) => navigate("agent", { initialPrompt: prompt })}
        />

        {/* Workspace Error Banner */}
        <If when={Boolean(ctrl.loadError())}>
          <View
            style={G2}
            class="rounded-[14px] bg-surface border border-border/60 px-4 py-3 flex-row items-center justify-between"
            testID="home-error-banner"
          >
            <Text class="text-sm text-destructive">{ctrl.loadError() ?? ""}</Text>
            <ToneButton
              label={t("common.retry")}
              variant="ghost"
              size="sm"
              onPress={() => void ctrl.reloadWorkspace()}
            />
          </View>
        </If>

        {/* Bento Grid or 3-Option Empty State */}
        <If
          when={ctrl.activeWidgets().length > 0}
          else={
            <View
              testID="home-empty-state"
              style={G2}
              class="rounded-[20px] bg-surface border border-border/60 px-6 py-10 items-center gap-4"
            >
              <ToneIcon name="blocks" size={24} />
              <View class="items-center gap-1 max-w-[420px]">
                <Text class="text-base font-semibold text-foreground text-center">
                  {t("home.emptyTitle")}
                </Text>
                <Text class="text-xs text-ink-tertiary text-center">
                  {t("home.emptyDesc")}
                </Text>
              </View>
              <View class="flex-row items-center gap-2 flex-wrap justify-center">
                <ToneButton
                  label={t("home.emptyAddFirst")}
                  variant="primary"
                  size="md"
                  testID="home-empty-add-first"
                  onPress={() => ctrl.galleryOpen.set(true)}
                />
                <ToneButton
                  label={t("home.emptyUseDefault")}
                  variant="secondary"
                  size="md"
                  testID="home-empty-use-default"
                  onPress={() => void ctrl.handleResetDefault()}
                />
                <ToneButton
                  label={t("home.emptyAskAi")}
                  variant="ghost"
                  size="md"
                  testID="home-empty-ask-ai"
                  onPress={() =>
                    navigate("agent", { initialPrompt: t("home.emptyAskAiPrompt") })
                  }
                />
              </View>
            </View>
          }
        >
          <BentoGrid
            widgets={ctrl.activeWidgets()}
            resolvedMap={ctrl.resolvedMap()}
            loading={ctrl.loading()}
            refreshingIds={ctrl.refreshingIds()}
            editMode={ctrl.editMode()}
            handlers={ctrl.widgetHandlers}
            onMoveWidget={ctrl.handleMoveWidget}
            onResizeWidget={ctrl.handleResizeWidget}
            onSurfaceChange={ctrl.handleSurfaceChange}
            onDensityChange={ctrl.handleDensityChange}
            onRenameWidget={ctrl.handleRenameWidget}
            onDuplicateWidget={ctrl.handleDuplicateWidget}
            onRefreshWidget={(id) => void ctrl.handleRefreshWidget(id)}
            onRemoveWidget={ctrl.handleRemoveWidget}
            onShiftOrder={ctrl.handleShiftOrder}
            onRollbackLayout={ctrl.handleRollbackLayout}
            onRetry={() => void ctrl.reloadWorkspace()}
            onQuickAddForWidget={ctrl.handleQuickAddForWidget}
          />
        </If>
      </Scroll>

      {/* Widget Gallery Drawer */}
      <WidgetGallerySheet
        open={ctrl.galleryOpen()}
        sources={ctrl.sources()}
        tables={ctrl.tables()}
        existingWidgets={ctrl.activeWidgets()}
        onClose={() => ctrl.galleryOpen.set(false)}
        onAddWidget={ctrl.handleAddWidget}
        onApplyTemplate={(tpl) => ctrl.handleApplyTemplate(tpl)}
        onOpenPlugins={() => navigate("plugins")}
      />

      {/* Quick Create Document Dialog */}
      <ToneDialog
        open={ctrl.createPageOpen()}
        title={t("home.newDoc")}
        testID="home-create-page-dialog"
        onClose={() => ctrl.createPageOpen.set(false)}
        footer={
          <View class="flex-row items-center gap-2">
            <ToneButton
              label={t("common.cancel")}
              variant="ghost"
              onPress={() => ctrl.createPageOpen.set(false)}
            />
            <ToneButton
              label={t("common.create")}
              variant="primary"
              busy={ctrl.creatingPage()}
              testID="home-confirm-create-page"
              onPress={() => void ctrl.handleCreatePage()}
            />
          </View>
        }
      >
        <ToneInput
          label={t("home.titleLabel")}
          value={ctrl.draftPageTitle()}
          placeholder={t("home.titlePlaceholder")}
          error={ctrl.createPageError()}
          autoFocus={true}
          testID="home-create-page-input"
          onChange={(v) => {
            ctrl.draftPageTitle.set(v);
            if (ctrl.createPageError()) ctrl.createPageError.set(null);
          }}
          onSubmit={() => void ctrl.handleCreatePage()}
        />
      </ToneDialog>

      {/* Create Home Canvas Page Dialog */}
      <ToneDialog
        open={ctrl.createCanvasOpen()}
        title={isZhLocale() ? "新建桌面页" : "New Home Page"}
        testID="home-create-canvas-dialog"
        onClose={() => ctrl.createCanvasOpen.set(false)}
        footer={
          <View class="flex-row items-center gap-2">
            <ToneButton
              label={t("common.cancel")}
              variant="ghost"
              onPress={() => ctrl.createCanvasOpen.set(false)}
            />
            <ToneButton
              label={t("common.create")}
              variant="primary"
              busy={ctrl.creatingCanvas()}
              testID="home-confirm-create-canvas"
              onPress={() =>
                void ctrl.handleCreateCanvas(
                  ctrl.draftCanvasTitle(),
                  ctrl.draftCanvasTemplate(),
                )
              }
            />
          </View>
        }
      >
        <View class="gap-3">
          <ToneInput
            label={isZhLocale() ? "桌面页名称" : "Page name"}
            value={ctrl.draftCanvasTitle()}
            placeholder={isZhLocale() ? "例如：研发指挥台、个人专注…" : "e.g. Sprint Desk, Focus…"}
            autoFocus={true}
            testID="home-create-canvas-input"
            onChange={(v) => ctrl.draftCanvasTitle.set(v)}
            onSubmit={() =>
              void ctrl.handleCreateCanvas(
                ctrl.draftCanvasTitle(),
                ctrl.draftCanvasTemplate(),
              )
            }
          />
          <View class="gap-1.5">
            <Text class="text-xs font-medium text-ink-secondary">
              {isZhLocale() ? "初始布局模板" : "Starter template"}
            </Text>
            <View class="gap-1.5">
              <Each of={templates} key={(tpl) => tpl.id}>
                {(tpl) => {
                  const selected = () => ctrl.draftCanvasTemplate() === tpl().id;
                  return (
                    <Button
                      testID={`home-create-canvas-tpl-${tpl().id}`}
                      style={{ ...G2, ...MOTION.press }}
                      class={`rounded-[12px] px-3 py-2 border items-start gap-0.5 ${
                        selected()
                          ? "bg-tint-field border-ring"
                          : "bg-surface border-border/60 hover:bg-tint-group"
                      }`}
                      onPress={() => ctrl.draftCanvasTemplate.set(tpl().id)}
                    >
                      <Text class="text-xs font-medium text-foreground">
                        {isZhLocale() ? tpl().titleZh : tpl().titleEn}
                      </Text>
                      <Text class="text-[11px] text-ink-tertiary">
                        {isZhLocale() ? tpl().descZh : tpl().descEn}
                      </Text>
                    </Button>
                  );
                }}
              </Each>
            </View>
          </View>
        </View>
      </ToneDialog>
    </View>
  );
}
