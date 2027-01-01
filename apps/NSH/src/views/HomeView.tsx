/**
 * HomeView — Composable Bento Grid workspace home (ADR-0004 Wave 2)
 * + Restrained 60-Second First-Use Onboarding Checklist (ZC-27).
 *
 * Thin, declarative shell composing:
 * - `useHomeCanvasController` (SWR cache, undo stack, persistence, multi-canvas lifecycle)
 * - `HomeHeaderBar` (space title, greeting, edit controls, multi-page tabs & management)
 * - `HomeCommandBar` (elevated 48px AI & slash-command / natural-language layout bar)
 * - `BentoGrid` (responsive 4/2/1 grid with drag reflow, single-card refresh, config popover)
 * - `WidgetGallerySheet` (search, added-count badges, table configurator, scene templates)
 */
import { computed, effect, type JSX, Scroll, signal, Storage, Text, View } from "nsh";
import { Button } from "nsh/base";
import { apiClient } from "../lib/api";
import { resolvedLocale, t } from "../lib/i18n";
import { nativeBridge } from "../lib/native";
import {
  activeServerId,
  activeSpace,
  currentUser,
  dataRefreshTick,
  navigate,
} from "../lib/store";
import {
  animateLayout,
  G2,
  MOTION,
  ToneButton,
  ToneDialog,
  ToneIcon,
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

export type OnboardingChecklistStepId = "provider" | "workspace" | "chat";

export interface OnboardingChecklistInput {
  dismissed: boolean;
  probeDone: boolean;
  hasProvider: boolean;
  hasTrustedFolder: boolean;
  hasConversation: boolean;
}

export interface OnboardingChecklistStep {
  id: OnboardingChecklistStepId;
  done: boolean;
  isPrimary: boolean;
}

export interface OnboardingChecklistState {
  visible: boolean;
  completedCount: number;
  totalCount: 3;
  steps: OnboardingChecklistStep[];
  nextStepId: OnboardingChecklistStepId | null;
}

/** Per-instance persistence key for permanently dismissing the 60-second onboarding Checklist (ZC-27). */
export function onboardingChecklistDismissKey(serverId: string): string {
  return `fdbase.home.onboardingChecklistDismissed.v1:${(serverId || "local").trim() || "local"}`;
}

/**
 * Computes whether to present the restrained 60-second onboarding Checklist card on HomeView
 * and which single next step owns the primary Tone UI CTA (ZC-27).
 */
export function computeOnboardingChecklistState(
  input: OnboardingChecklistInput,
): OnboardingChecklistState {
  const ordered: { id: OnboardingChecklistStepId; done: boolean }[] = [
    { id: "provider", done: input.hasProvider },
    { id: "workspace", done: input.hasTrustedFolder },
    { id: "chat", done: input.hasConversation },
  ];
  const completedCount = ordered.filter((s) => s.done).length;
  const nextStep = ordered.find((s) => !s.done) ?? null;
  const needsSetup = !input.hasProvider || (!input.hasTrustedFolder && !input.hasConversation);
  const visible = !input.dismissed && input.probeDone && needsSetup;

  return {
    visible,
    completedCount,
    totalCount: 3,
    nextStepId: nextStep ? nextStep.id : null,
    steps: ordered.map((step) => ({
      id: step.id,
      done: step.done,
      isPrimary: nextStep !== null && nextStep.id === step.id,
    })),
  };
}

function isZhLocale(): boolean {
  return resolvedLocale() === "zh-CN";
}

export function HomeView(): JSX.Element {
  const ctrl = useHomeCanvasController({
    onDispatchUri: dispatchHomeWidgetUri,
  });

  // ZC-27: 60-Second First-Use Onboarding Checklist (per-instance dismiss persistence)
  const checklistDismissed = signal<boolean>(false);
  const checklistProbeDone = signal<boolean>(false);
  const hasConfiguredProvider = signal<boolean>(false);
  const hasTrustedFolder = signal<boolean>(false);
  let probedServerId: string | null = null;

  const probeOnboardingChecklist = async (serverId: string) => {
    const key = onboardingChecklistDismissKey(serverId);
    const serverChanged = probedServerId !== serverId;
    probedServerId = serverId;
    if (serverChanged) {
      checklistProbeDone.set(false);
    }

    const [dismissedRes, providersRes, modelsRes, trustRes] = await Promise.allSettled([
      Storage.getItem(key),
      apiClient.listProviders(),
      apiClient.listGatewayModels(),
      nativeBridge.trustList(),
    ]);

    if (probedServerId !== serverId) return;

    const dismissed =
      dismissedRes.status === "fulfilled" && dismissedRes.value === "1";
    const providers =
      providersRes.status === "fulfilled" && Array.isArray(providersRes.value)
        ? providersRes.value.filter((p) => p.enabled !== false)
        : [];
    const models =
      modelsRes.status === "fulfilled" && Array.isArray(modelsRes.value.models)
        ? modelsRes.value.models
        : [];
    const trusted =
      trustRes.status === "fulfilled" && Array.isArray(trustRes.value)
        ? trustRes.value
        : [];

    checklistDismissed.set(dismissed);
    hasConfiguredProvider.set(providers.length > 0 || models.length > 0);
    hasTrustedFolder.set(trusted.length > 0);
    checklistProbeDone.set(true);
  };

  effect(() => {
    const serverId = activeServerId();
    const _tick = dataRefreshTick();
    void Promise.resolve().then(() => probeOnboardingChecklist(serverId));
  });

  const handleDismissOnboardingChecklist = () => {
    const key = onboardingChecklistDismissKey(activeServerId());
    animateLayout(180);
    checklistDismissed.set(true);
    void Storage.setItem(key, "1").catch(() => undefined);
  };

  const onboardingChecklist = computed<OnboardingChecklistState>(() =>
    computeOnboardingChecklistState({
      dismissed: checklistDismissed() || ctrl.editMode() || Boolean(ctrl.loadError()),
      probeDone: checklistProbeDone(),
      hasProvider: hasConfiguredProvider(),
      hasTrustedFolder: hasTrustedFolder(),
      hasConversation: ctrl.conversations().length > 0,
    }),
  );

  const openOnboardingStepTarget = (stepId: OnboardingChecklistStepId) => {
    if (stepId === "provider") {
      navigate("settings", { settingsSection: "providers" });
      return;
    }
    if (stepId === "workspace") {
      navigate("settings", { settingsSection: "trust" });
      return;
    }
    navigate("agent");
  };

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
            class="rounded-lg bg-surface border border-border/60 px-4 py-3 flex-row items-center justify-between"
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

        {/* ZC-27: Restrained 60-Second Onboarding Checklist (single primary CTA, permanently dismissible, zero Emoji) */}
        <If when={onboardingChecklist().visible}>
          <View
            style={G2}
            class="rounded-xl bg-surface border border-border px-5 py-3.5 gap-2"
            testID="home-onboarding-checklist"
          >
            <View class="flex-row items-center justify-between gap-3">
              <View class="flex-row items-center gap-2.5 min-w-0">
                <Text class="text-sm font-semibold text-foreground">
                  {t("home.checklist.title")}
                </Text>
                <Text
                  class="text-xs font-medium text-ink-tertiary tabular-nums"
                  testID="home-onboarding-progress"
                >
                  {t("home.checklist.progress", {
                    done: onboardingChecklist().completedCount,
                    total: onboardingChecklist().totalCount,
                  })}
                </Text>
              </View>
              <ToneButton
                label={t("home.checklist.dismiss")}
                variant="ghost"
                size="sm"
                testID="home-onboarding-dismiss"
                onPress={handleDismissOnboardingChecklist}
              />
            </View>

            <View class="flex-col">
              <Each of={onboardingChecklist().steps} key={(s) => s.id}>
                {(step, index) => {
                  const title = () =>
                    step().id === "provider"
                      ? t("home.checklist.stepProvider")
                      : step().id === "workspace"
                        ? t("home.checklist.stepTrust")
                        : t("home.checklist.stepChat");
                  const actionLabel = () =>
                    step().id === "provider"
                      ? t("home.checklist.stepProviderCta")
                      : step().id === "workspace"
                        ? t("home.checklist.stepTrustCta")
                        : t("home.checklist.stepChatCta");
                  const variant = () =>
                    step().isPrimary ? "primary" : step().done ? "ghost" : "secondary";

                  return (
                    <View
                      testID={`home-onboarding-step-${step().id}`}
                      class={`flex-row items-center justify-between gap-3 py-2 ${
                        index() > 0 ? "border-t border-border/60" : ""
                      }`}
                    >
                      <View class="flex-row items-center gap-3 min-w-0 flex-1">
                        <View
                          class={`w-5 h-5 rounded-full items-center justify-center shrink-0 ${
                            step().done
                              ? "bg-tint-group"
                              : step().isPrimary
                                ? "bg-foreground"
                                : "bg-tint-group"
                          }`}
                        >
                          <If
                            when={step().done}
                            else={
                              <Text
                                class={`text-xs font-medium tabular-nums ${
                                  step().isPrimary ? "text-background" : "text-ink-secondary"
                                }`}
                              >
                                {String(index() + 1)}
                              </Text>
                            }
                          >
                            <ToneIcon name="check" size={12} class="tint-added" />
                          </If>
                        </View>
                        <Text
                          class={`text-sm font-medium truncate flex-1 ${
                            step().done ? "text-ink-secondary" : "text-foreground"
                          }`}
                        >
                          {title()}
                        </Text>
                      </View>
                      <ToneButton
                        label={actionLabel()}
                        variant={variant()}
                        size="sm"
                        testID={`home-onboarding-action-${step().id}`}
                        onPress={() => openOnboardingStepTarget(step().id)}
                      />
                    </View>
                  );
                }}
              </Each>
            </View>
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
