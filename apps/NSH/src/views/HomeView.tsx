/**
 * HomeView — Composable Bento Grid workspace home (ADR-0004 Wave 2 + ZC-27):
 *
 * Thin, declarative shell composing:
 * - `useHomeCanvasController` (SWR cache, undo stack, persistence, multi-canvas lifecycle)
 * - `HomeHeaderBar` (space title, greeting, edit controls, multi-page tabs & management)
 * - `HomeCommandBar` (elevated 48px AI & slash-command / natural-language layout bar)
 * - Restrained dismissible 3-step Getting Started Checklist for first-time / empty users (`ZC-27`)
 * - `BentoGrid` (responsive 4/2/1 grid with drag reflow, single-card refresh, config popover)
 * - `WidgetGallerySheet` (search, added-count badges, table configurator, scene templates)
 */
import { computed, effect, type JSX, Scroll, signal, Storage, Text, View } from "nsh";
import { Button } from "nsh/base";
import { apiClient } from "../lib/api";
import { resolvedLocale, t } from "../lib/i18n";
import { activeSpace, activeSpaceId, currentUser, navigate } from "../lib/store";
import {
  animateLayout,
  G2,
  MOTION,
  resolveMotionStyle,
  ToneButton,
  ToneDialog,
  ToneIcon,
  type ToneIconName,
  ToneInput,
} from "../ui";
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

const CHECKLIST_DISMISS_PREFIX = "fdbase.home.gettingStartedDismissed.";

function isZhLocale(): boolean {
  return resolvedLocale() === "zh-CN";
}

interface GettingStartedStepItem {
  id: "provider" | "workspace" | "agent";
  icon: ToneIconName;
  done: boolean;
  title: string;
  description: string;
  actionLabel: string;
  onAction: () => void;
}

export function HomeView(): JSX.Element {
  const ctrl = useHomeCanvasController({
    onDispatchUri: dispatchHomeWidgetUri,
  });

  // ZC-27: First-time / empty user Getting Started Checklist state
  const checklistDismissed = signal<boolean>(false);
  const checklistReady = signal<boolean>(false);
  const hasProviderConfigured = signal<boolean>(false);
  const hasWorkspaceContent = signal<boolean>(false);
  const hasTriedAgent = signal<boolean>(false);

  let checklistSeq = 0;

  effect(() => {
    const spaceId = activeSpaceId();
    const seq = (checklistSeq += 1);

    void Promise.resolve().then(async () => {
      try {
        const stored = await Storage.getItem(`${CHECKLIST_DISMISS_PREFIX}${spaceId}`);
        if (checklistSeq !== seq) return;
        if (stored === "1") {
          checklistDismissed.set(true);
          checklistReady.set(true);
          return;
        }
        checklistDismissed.set(false);
      } catch {
        checklistDismissed.set(false);
      }

      const [providers, modelsRes, docs, tablesRes, convsRes] = await Promise.all([
        apiClient.listProviders().catch(() => []),
        apiClient.listGatewayModels().catch(() => ({ models: [] })),
        apiClient.listKbDocuments(spaceId).catch(() => []),
        apiClient.listTables(spaceId).catch(() => ({ tables: [] })),
        apiClient.listConversations(spaceId).catch(() => ({ conversations: [] })),
      ]);
      if (checklistSeq !== seq) return;

      const providerOk =
        (Array.isArray(providers) && providers.some((p) => p.enabled)) ||
        (modelsRes?.models?.length ?? 0) > 0;
      const contentOk =
        (Array.isArray(docs) && docs.length > 0) ||
        (tablesRes?.tables?.length ?? 0) > 0;
      const agentOk = (convsRes?.conversations?.length ?? 0) > 0;

      hasProviderConfigured.set(providerOk);
      hasWorkspaceContent.set(contentOk);
      hasTriedAgent.set(agentOk);
      checklistReady.set(true);
    });
  });

  const handleDismissChecklist = () => {
    const spaceId = activeSpaceId();
    animateLayout(180);
    checklistDismissed.set(true);
    void Storage.setItem(`${CHECKLIST_DISMISS_PREFIX}${spaceId}`, "1").catch(() => undefined);
  };

  const checklistSteps = computed<GettingStartedStepItem[]>(() => {
    const zh = isZhLocale();
    return [
      {
        id: "provider",
        icon: "settings",
        done: hasProviderConfigured(),
        title: zh ? "配置 AI 模型供应商" : "Configure an AI Provider",
        description: zh
          ? "连接 OpenAI、Anthropic、Gemini 或本地 Ollama，解锁智能对话与总结。"
          : "Connect OpenAI, Anthropic, Gemini, or local Ollama to power chat and workflows.",
        actionLabel: zh ? "配置供应商" : "Configure Provider",
        onAction: () => navigate("settings", { settingsSection: "ai" }),
      },
      {
        id: "workspace",
        icon: "file-text",
        done: hasWorkspaceContent(),
        title: zh ? "创建第一篇文档或数据表" : "Create Your First Page or Table",
        description: zh
          ? "在当前空间沉淀第一份笔记或结构化台账，作为知识上下文。"
          : "Capture your first note or structured table in this space as shared context.",
        actionLabel: zh ? "新建文档" : "New Page",
        onAction: () => ctrl.openCreatePageDialog(),
      },
      {
        id: "agent",
        icon: "message-square",
        done: hasTriedAgent(),
        title: zh ? "体验本地 Agent 对话" : "Try the Local Agent",
        description: zh
          ? "在 Agent 工作台向内置 ZeroClaw 提问、检索空间资料或协作执行任务。"
          : "Ask built-in ZeroClaw in the Agent workbench to search context or run tasks.",
        actionLabel: zh ? "打开 Agent" : "Open Agent",
        onAction: () => navigate("agent"),
      },
    ];
  });

  const completedChecklistCount = computed<number>(
    () => checklistSteps().filter((s) => s.done).length,
  );

  // Show only for first-time / empty users when not dismissed and at least one step remains
  const showGettingStartedChecklist = computed<boolean>(() => {
    if (!checklistReady() || checklistDismissed()) return false;
    if (completedChecklistCount() >= checklistSteps().length) return false;
    return ctrl.activeWidgets().length === 0 || !hasWorkspaceContent() || !hasTriedAgent();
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

        {/* ZC-27: Restrained Dismissible 3-Step Getting Started Checklist (Tone UI 90/9/1) */}
        <If when={showGettingStartedChecklist()}>
          <View
            testID="home-getting-started-card"
            style={G2}
            class="rounded-[16px] bg-surface border border-border/70 p-4 gap-3"
          >
            <View class="flex-row items-center justify-between gap-3">
              <View class="flex-row items-center gap-2 min-w-0 flex-1">
                <ToneIcon name="compass" size={15} class="tint-ink-secondary shrink-0" />
                <Text class="text-sm font-semibold text-foreground truncate">
                  {isZhLocale() ? "快速上手清单" : "Getting Started"}
                </Text>
                <Text
                  testID="home-getting-started-progress"
                  class="text-xs text-ink-tertiary tabular-nums shrink-0"
                >
                  {`${completedChecklistCount()}/${checklistSteps().length}`}
                </Text>
              </View>
              <Button
                testID="home-getting-started-dismiss"
                accessibilityLabel={isZhLocale() ? "跳过引导" : "Dismiss checklist"}
                style={resolveMotionStyle(MOTION.press)}
                onPress={handleDismissChecklist}
                class="h-7 px-2 rounded-sm bg-transparent hover:bg-tint-field active:scale-[0.98] flex-row items-center gap-1 focus-visible:outline-2 focus-visible:outline-ring shrink-0"
              >
                <Text class="text-xs text-ink-tertiary">
                  {isZhLocale() ? "跳过引导" : "Dismiss"}
                </Text>
                <ToneIcon name="x" size={12} class="tint-ink-tertiary shrink-0" />
              </Button>
            </View>

            <View class="gap-1.5">
              <Each of={checklistSteps()} key={(step) => step.id}>
                {(step) => (
                  <View
                    testID={`home-getting-started-step-${step().id}`}
                    style={G2}
                    class="rounded-[10px] bg-background border border-border/60 px-3 py-2.5 flex-row items-center justify-between gap-3"
                  >
                    <View class="flex-row items-center gap-2.5 flex-1 min-w-0">
                      <View
                        class={`h-5 w-5 rounded-full items-center justify-center shrink-0 ${
                          step().done
                            ? "bg-added/15"
                            : "bg-tint-field border border-border"
                        }`}
                      >
                        <If
                          when={step().done}
                          else={
                            <ToneIcon
                              name={step().icon}
                              size={12}
                              class="tint-ink-secondary"
                            />
                          }
                        >
                          <ToneIcon name="check" size={12} class="tint-added" />
                        </If>
                      </View>
                      <View class="flex-1 min-w-0 gap-0.5">
                        <Text
                          class={`text-sm font-medium truncate ${
                            step().done ? "text-ink-tertiary" : "text-foreground"
                          }`}
                        >
                          {step().title}
                        </Text>
                        <Text class="text-xs text-ink-secondary truncate">
                          {step().description}
                        </Text>
                      </View>
                    </View>

                    <If
                      when={!step().done}
                      else={
                        <Text class="text-xs font-medium text-added shrink-0 px-2">
                          {isZhLocale() ? "已完成" : "Done"}
                        </Text>
                      }
                    >
                      <ToneButton
                        size="sm"
                        variant="secondary"
                        label={step().actionLabel}
                        testID={`home-getting-started-action-${step().id}`}
                        onPress={step().onAction}
                      />
                    </If>
                  </View>
                )}
              </Each>
            </View>
          </View>
        </If>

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
                      style={{ ...G2, ...resolveMotionStyle(MOTION.press) }}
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
                      <Text class="text-xs text-ink-tertiary">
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
