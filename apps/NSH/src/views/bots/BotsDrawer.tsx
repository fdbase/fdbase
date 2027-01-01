/**
 * BotsDrawer — Right `ToneSheet` drawer (collapsed by default) with three focused tabs:
 * - `"settings"`: 5 flat hairline-separated sections (Identity & Model, Harness Engine & Readiness,
 *   3-tier RBAC Matrix + Dry-Run Evaluator, Mounted SKILL.md Overview, Duty Summary & Danger Zone)
 * - `"triggers"`: autonomous duty triggers (`BotsTriggersSection`)
 * - `"tasks"`: collaborative `team-tasks` board with status filters, room filter, full delegation
 *   form (`from_bot_id` → `to_bot_id`, optional instructions), inline status actions & room jump.
 *
 * Adheres strictly to NSH v0.12 rules: PascalCase tags, `<Text>` wrapping, zero props
 * destructuring, independent `signal("")` per controlled input, `<If when={...}>` conditional
 * mounting, and Tone UI 90/9/1 restraint without nested card boxes.
 */
import { computed, effect, type JSX, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { resolvedLocale } from "../../lib/i18n";
import { navigate } from "../../lib/store";
import type {
  BotPluginBinding,
  BotPluginBindingInput,
  BotSummary,
  BotTeamTask,
  BotThreadSummary,
  BotTriggerDto,
  BotTriggerRunDto,
  GatewayModelItem,
  McpServerSummary,
  ProviderSummary,
  RunBotTriggerResponse,
  UpdateBotRequest,
} from "../../lib/types";
import {
  MOTION,
  ToneBadge,
  ToneButton,
  ToneCopyButton,
  ToneEmpty,
  ToneIcon,
  ToneInput,
  ToneSegmented,
  type ToneSegmentedItem,
  ToneSheet,
  ToneSwitch,
} from "../../ui";
import type {
  CreateBotTeamTaskFullRequest,
  CreateBotTriggerFullRequest,
  SpaceSkillSummary,
  UpdateBotFullRequest,
  UpdateBotTeamTaskRequest,
  UpdateBotTriggerFullRequest,
} from "./botsApiExt";
import { BotsTriggersSection } from "./BotsTriggersSection";
import {
  accessLevelToCapabilities,
  BOT_FULL_CAPABILITY_MATRIX,
  buildFullCapabilityDraft,
  buildMcpCapabilityRows,
  type CapabilityDraftRow,
  CURATED_BOT_AVATARS,
  DEFAULT_BOT_AVATAR,
  formatHarnessEngineLabel,
  formatShortTime,
  type HarnessEngineOption,
  type McpServerCapabilityRow,
  normalizeHarnessEngine,
  type RbacAccessLevel,
  taskStatusLabel,
  taskStatusTone,
  toBindingInputs,
  toMcpBindingInputs,
} from "./botsData";
import { bt } from "./botsI18n";

export type BotsDrawerTab = "settings" | "triggers" | "tasks";
export type BotsDrawerMode = BotsDrawerTab | null;

const drawerModeItems = (): readonly ToneSegmentedItem<BotsDrawerTab>[] => [
  { value: "settings", label: bt("drawer.tab.settings"), testID: "bots-drawer-tab-settings" },
  { value: "triggers", label: bt("drawer.tab.triggers"), testID: "bots-drawer-tab-triggers" },
  { value: "tasks", label: bt("drawer.tab.tasks"), testID: "bots-drawer-tab-tasks" },
];

const CURATED_AVATAR_EMOJIS: readonly string[] = CURATED_BOT_AVATARS.slice(0, 8);

const EXTERNAL_HARNESS_ENGINES: readonly HarnessEngineOption[] = [
  "claude",
  "codex",
  "pi",
  "acp",
  "pty",
  "react",
];

const accessLevelOptions = (): readonly { value: RbacAccessLevel; label: string }[] => [
  { value: "read", label: bt("drawer.rbac.read") },
  { value: "write", label: bt("drawer.rbac.write") },
  { value: "admin", label: bt("drawer.rbac.admin") },
];

const EVAL_CAPABILITY_OPTIONS: readonly string[] = ["read", "write", "invoke", "admin"];

type TaskStatusFilter = "all" | "pending" | "in_progress" | "completed" | "failed_cancelled";

const taskFilterOptions = (): readonly { id: TaskStatusFilter; label: string }[] => [
  { id: "all", label: bt("tasks.filterAll") },
  { id: "pending", label: bt("tasks.status.pending") },
  { id: "in_progress", label: bt("tasks.status.in_progress") },
  { id: "completed", label: bt("tasks.status.completed") },
  { id: "failed_cancelled", label: bt("tasks.filterFailed") },
];

export interface BotsDrawerProps {
  mode: BotsDrawerMode;
  bots: BotSummary[];
  selectedBot: BotSummary | null;
  bindings: BotPluginBinding[];
  bindingsLoading: boolean;
  tasks: BotTeamTask[];
  triggers: BotTriggerDto[];
  runsByTriggerId: Record<string, BotTriggerRunDto[]>;
  loadingRunsId: string | null;
  runningTriggerId: string | null;
  triggerSaving: boolean;
  activeThreadId: string | null;
  threads?: BotThreadSummary[];
  gatewayModels?: GatewayModelItem[];
  providers?: ProviderSummary[];
  providersLoaded?: boolean;
  mcpServers?: McpServerSummary[];
  harnessReadiness?: Record<string, { installed: boolean; detail?: string }>;
  canManageBindings?: boolean;
  spaceSkills?: SpaceSkillSummary[];
  onNavigateSettings?: (section: "ai" | "plugins") => void;
  onChangeMode: (mode: BotsDrawerTab) => void;
  onSelectBot: (botId: string) => void;
  onSaveBotAndBindings: (
    botId: string,
    patch: UpdateBotRequest,
    bindings: BotPluginBindingInput[],
  ) => Promise<void>;
  onUpdateBotFull?: (botId: string, req: UpdateBotFullRequest) => Promise<void>;
  onRequestDeleteBot?: (bot: BotSummary) => void;
  onEvaluateAccess?: (
    botId: string,
    pluginId: string,
    capability: string,
  ) => Promise<{ allowed: boolean; hitl_required: boolean; reason?: string }>;
  onCreateTeamTask: (toBotId: string, title: string, threadId?: string | null) => Promise<void>;
  onCreateTeamTaskFull?: (req: CreateBotTeamTaskFullRequest) => Promise<void>;
  onUpdateTeamTask?: (taskId: string, req: UpdateBotTeamTaskRequest) => Promise<void>;
  onCreateTrigger: (botId: string, req: CreateBotTriggerFullRequest) => Promise<boolean>;
  onUpdateTrigger?: (triggerId: string, req: UpdateBotTriggerFullRequest) => Promise<void>;
  onToggleTrigger: (triggerId: string, enabled: boolean) => Promise<void>;
  onDeleteTrigger: (triggerId: string) => Promise<void>;
  onRunTrigger: (triggerId: string) => Promise<RunBotTriggerResponse | null>;
  onRunTriggerWithContext?: (triggerId: string, inputContext?: string) => Promise<void>;
  onLoadTriggerRuns: (triggerId: string) => Promise<void>;
  onJumpToThread?: (threadId: string) => void;
  onJumpToMessage?: (threadId: string, messageId: string) => void;
  onClose: () => void;
}

export function BotsDrawer(props: BotsDrawerProps): JSX.Element {
  return (
    <If when={props.mode !== null}>
      <BotsDrawerInner
        mode={props.mode!}
        bots={props.bots}
        selectedBot={props.selectedBot}
        bindings={props.bindings}
        bindingsLoading={props.bindingsLoading}
        tasks={props.tasks}
        triggers={props.triggers}
        runsByTriggerId={props.runsByTriggerId}
        loadingRunsId={props.loadingRunsId}
        runningTriggerId={props.runningTriggerId}
        triggerSaving={props.triggerSaving}
        activeThreadId={props.activeThreadId}
        threads={props.threads}
        gatewayModels={props.gatewayModels}
        providers={props.providers}
        providersLoaded={props.providersLoaded}
        mcpServers={props.mcpServers}
        harnessReadiness={props.harnessReadiness}
        canManageBindings={props.canManageBindings}
        spaceSkills={props.spaceSkills}
        onNavigateSettings={props.onNavigateSettings}
        onChangeMode={props.onChangeMode}
        onSelectBot={props.onSelectBot}
        onSaveBotAndBindings={props.onSaveBotAndBindings}
        onUpdateBotFull={props.onUpdateBotFull}
        onRequestDeleteBot={props.onRequestDeleteBot}
        onEvaluateAccess={props.onEvaluateAccess}
        onCreateTeamTask={props.onCreateTeamTask}
        onCreateTeamTaskFull={props.onCreateTeamTaskFull}
        onUpdateTeamTask={props.onUpdateTeamTask}
        onCreateTrigger={props.onCreateTrigger}
        onUpdateTrigger={props.onUpdateTrigger}
        onToggleTrigger={props.onToggleTrigger}
        onDeleteTrigger={props.onDeleteTrigger}
        onRunTrigger={props.onRunTrigger}
        onRunTriggerWithContext={props.onRunTriggerWithContext}
        onLoadTriggerRuns={props.onLoadTriggerRuns}
        onJumpToThread={props.onJumpToThread}
        onJumpToMessage={props.onJumpToMessage}
        onClose={props.onClose}
      />
    </If>
  );
}

interface BotsDrawerInnerProps extends Omit<BotsDrawerProps, "mode"> {
  mode: BotsDrawerTab;
}

function BotsDrawerInner(props: BotsDrawerInnerProps): JSX.Element {
  // Tab 1: Identity, Prompt, Model, Engine & RBAC drafts (independent signals per field)
  const avatarDraft = signal<string>(props.selectedBot?.avatar_emoji ?? DEFAULT_BOT_AVATAR);
  const nameDraft = signal<string>(props.selectedBot?.name ?? "");
  const descDraft = signal<string>(props.selectedBot?.description ?? "");
  const promptDraft = signal<string>(props.selectedBot?.system_prompt ?? "");
  const promptExpanded = signal(false);
  const modelDraft = signal<string>(props.selectedBot?.model ?? "");
  const enabledDraft = signal(props.selectedBot?.enabled ?? true);
  const engineDraft = signal<HarnessEngineOption>(
    normalizeHarnessEngine(props.selectedBot?.harness_engine),
  );
  const capRows = signal<CapabilityDraftRow[]>(buildFullCapabilityDraft(props.bindings));
  const mcpRows = signal<McpServerCapabilityRow[]>(
    buildMcpCapabilityRows(props.mcpServers ?? [], props.bindings),
  );
  const bindingsDirty = signal(false);
  const saving = signal(false);
  const isEn = () => resolvedLocale() === "en";

  // Tab 1: RBAC dry-run evaluator micro-panel
  const evalOpen = signal(false);
  const evalPluginId = signal<string>(BOT_FULL_CAPABILITY_MATRIX[0].pluginId);
  const evalCapability = signal<string>("write");
  const evaluating = signal(false);
  const evalResult = signal<{
    allowed: boolean;
    hitl_required: boolean;
    reason?: string;
  } | null>(null);

  // Tab 1: Space skills expanded preview
  const expandedSkillId = signal<string | null>(null);

  // Tab 3: Team Tasks state
  const taskFilter = signal<TaskStatusFilter>("all");
  const taskRoomOnly = signal(false);
  const taskFromBotId = signal<string>("");
  const taskTargetBotId = signal<string>(props.selectedBot?.id ?? props.bots[0]?.id ?? "");
  const taskTitle = signal("");
  const taskInstructionsOpen = signal(false);
  const taskInstructions = signal("");
  const delegating = signal(false);
  const updatingTaskId = signal<string | null>(null);
  const expandedTaskResultId = signal<string | null>(null);

  effect(() => {
    const bot = props.selectedBot;
    if (bot) {
      const nextAvatar = bot.avatar_emoji || DEFAULT_BOT_AVATAR;
      const nextName = bot.name;
      const nextDesc = bot.description;
      const nextPrompt = bot.system_prompt;
      const nextModel = bot.model ?? "";
      const nextEnabled = bot.enabled;
      const nextEngine = normalizeHarnessEngine(bot.harness_engine);
      const botId = bot.id;
      queueMicrotask(() => {
        avatarDraft.set(nextAvatar);
        nameDraft.set(nextName);
        descDraft.set(nextDesc);
        promptDraft.set(nextPrompt);
        modelDraft.set(nextModel);
        enabledDraft.set(nextEnabled);
        engineDraft.set(nextEngine);
        evalResult.set(null);
        if (!taskTargetBotId()) {
          taskTargetBotId.set(botId);
        }
      });
    }
  });

  effect(() => {
    const nextDraft = buildFullCapabilityDraft(props.bindings);
    const nextMcp = buildMcpCapabilityRows(props.mcpServers ?? [], props.bindings);
    queueMicrotask(() => {
      capRows.set(nextDraft);
      mcpRows.set(nextMcp);
      bindingsDirty.set(false);
    });
  });

  const boundModelMissing = computed<boolean>(() => {
    const id = modelDraft().trim();
    const models = props.gatewayModels ?? [];
    if (!id || models.length === 0) return false;
    return !models.some((m) => m.id === id);
  });

  const navigateSettings = (section: "ai" | "plugins") => {
    if (props.onNavigateSettings) {
      props.onNavigateSettings(section);
      return;
    }
    navigate("settings", { settingsSection: section });
  };

  const canManage = computed(() => props.canManageBindings !== false);

  const enabledTriggerCount = computed<number>(() => {
    const bot = props.selectedBot;
    if (!bot) return 0;
    return props.triggers.filter((tr) => tr.bot_id === bot.id && tr.enabled).length;
  });

  const skillCapEnabled = computed<boolean>(() =>
    capRows().some((r) => r.pluginId === "skill" && r.enabled),
  );

  const showSkillsSection = computed<boolean>(
    () => skillCapEnabled() || (props.spaceSkills?.length ?? 0) > 0,
  );

  const filteredTasks = computed<BotTeamTask[]>(() => {
    const filter = taskFilter();
    const roomOnly = taskRoomOnly() && Boolean(props.activeThreadId);
    const activeTid = props.activeThreadId;
    return props.tasks.filter((task) => {
      if (roomOnly && task.thread_id !== activeTid) return false;
      const st = task.status.toLowerCase();
      if (filter === "all") return true;
      if (filter === "pending") return st === "pending" || st === "queued";
      if (filter === "in_progress") return st === "in_progress" || st === "running";
      if (filter === "completed") return st === "completed" || st === "done";
      return st === "failed" || st === "error" || st === "cancelled";
    });
  });

  const toggleCapEnabled = (pluginId: string) => {
    if (!canManage()) return;
    bindingsDirty.set(true);
    capRows.update((rows) =>
      rows.map((r) => (r.pluginId === pluginId ? { ...r, enabled: !r.enabled } : r)),
    );
  };

  const setCapAccessLevel = (pluginId: string, level: RbacAccessLevel) => {
    if (!canManage()) return;
    bindingsDirty.set(true);
    capRows.update((rows) =>
      rows.map((r) =>
        r.pluginId === pluginId
          ? {
              ...r,
              accessLevel: level,
              allowedCapabilities: accessLevelToCapabilities(level, r.pluginDriver),
            }
          : r,
      ),
    );
  };

  const toggleCapHitl = (pluginId: string) => {
    if (!canManage()) return;
    bindingsDirty.set(true);
    capRows.update((rows) =>
      rows.map((r) =>
        r.pluginId === pluginId ? { ...r, hitlRequired: !r.hitlRequired } : r,
      ),
    );
  };

  const toggleMcpEnabled = (serverId: string) => {
    if (!canManage()) return;
    bindingsDirty.set(true);
    mcpRows.update((rows) =>
      rows.map((r) => (r.serverId === serverId ? { ...r, enabled: !r.enabled } : r)),
    );
  };

  const toggleMcpHitl = (serverId: string) => {
    if (!canManage()) return;
    bindingsDirty.set(true);
    mcpRows.update((rows) =>
      rows.map((r) =>
        r.serverId === serverId ? { ...r, hitlRequired: !r.hitlRequired } : r,
      ),
    );
  };

  const handleSaveSettings = async () => {
    const bot = props.selectedBot;
    if (!bot || saving()) return;
    saving.set(true);
    try {
      const fullPatch: UpdateBotFullRequest = {
        name: nameDraft().trim() || bot.name,
        description: descDraft().trim(),
        avatar_emoji: avatarDraft() || null,
        system_prompt: promptDraft(),
        harness_engine: engineDraft(),
        model: modelDraft().trim() || null,
        enabled: enabledDraft(),
      };
      const allBindingInputs: BotPluginBindingInput[] = [
        ...toBindingInputs(capRows()),
        ...toMcpBindingInputs(mcpRows()),
      ];
      if (props.onUpdateBotFull) {
        await props.onUpdateBotFull(bot.id, fullPatch);
        if (canManage() && bindingsDirty()) {
          await props.onSaveBotAndBindings(bot.id, fullPatch, allBindingInputs);
        }
      } else {
        await props.onSaveBotAndBindings(bot.id, fullPatch, allBindingInputs);
      }
      bindingsDirty.set(false);
    } finally {
      saving.set(false);
    }
  };

  const handleRunAccessEval = async () => {
    const bot = props.selectedBot;
    if (!bot || !props.onEvaluateAccess || evaluating()) return;
    evaluating.set(true);
    try {
      const res = await props.onEvaluateAccess(bot.id, evalPluginId(), evalCapability());
      evalResult.set(res);
    } finally {
      evaluating.set(false);
    }
  };

  const handleCreateTask = async () => {
    const targetId = taskTargetBotId() || props.selectedBot?.id || props.bots[0]?.id || "";
    const trimmed = taskTitle().trim();
    if (!targetId || !trimmed || delegating()) return;
    delegating.set(true);
    try {
      const instructions = taskInstructions().trim();
      if (props.onCreateTeamTaskFull) {
        await props.onCreateTeamTaskFull({
          thread_id: props.activeThreadId,
          from_bot_id: taskFromBotId() || null,
          to_bot_id: targetId,
          title: trimmed,
          ...(instructions ? { payload: { instructions } } : {}),
        });
      } else {
        await props.onCreateTeamTask(targetId, trimmed, props.activeThreadId);
      }
      taskTitle.set("");
      taskInstructions.set("");
      taskInstructionsOpen.set(false);
    } finally {
      delegating.set(false);
    }
  };

  const handleUpdateTaskStatus = async (
    taskId: string,
    status: "completed" | "cancelled",
  ) => {
    if (!props.onUpdateTeamTask || updatingTaskId()) return;
    updatingTaskId.set(taskId);
    try {
      await props.onUpdateTeamTask(taskId, { status });
    } finally {
      if (updatingTaskId() === taskId) {
        updatingTaskId.set(null);
      }
    }
  };

  const botNameById = (id?: string | null): string => {
    if (!id) return bt("tasks.me");
    const found = props.bots.find((b) => b.id === id);
    return found ? `${found.name} (@${found.slug})` : id;
  };

  const threadTitleById = (threadId?: string | null): string => {
    if (!threadId) return "";
    const found = (props.threads ?? []).find((th) => th.id === threadId);
    return found ? found.title : bt("tasks.linkedRoom");
  };

  const isTaskActionable = (status: string): boolean => {
    const st = status.toLowerCase();
    return st === "pending" || st === "queued" || st === "in_progress" || st === "running";
  };

  const sheetTitle = () =>
    props.mode === "settings"
      ? bt("drawer.title")
      : props.mode === "triggers"
        ? bt("drawer.tab.triggers")
        : bt("drawer.tab.tasks");

  const sheetSubtitle = () => {
    if (props.mode === "settings") {
      return props.selectedBot
        ? `${props.selectedBot.name} · @${props.selectedBot.slug}`
        : bt("drawer.subtitle.settings");
    }
    if (props.mode === "triggers") {
      return props.selectedBot
        ? `${props.selectedBot.name} · ${bt("drawer.subtitle.triggers")}`
        : bt("drawer.subtitle.triggersEmpty");
    }
    return bt("drawer.subtitle.tasksCount", { count: props.tasks.length });
  };

  return (
    <ToneSheet
      open={true}
      title={sheetTitle()}
      subtitle={sheetSubtitle()}
      widthClass="w-[468px]"
      onClose={props.onClose}
      footer={
        props.mode === "settings" && props.selectedBot ? (
          <>
            <ToneButton
              variant="ghost"
              label={bt("drawer.close")}
              testID="bots-settings-close-btn"
              onPress={props.onClose}
            />
            <ToneButton
              variant="primary"
              label={bt("drawer.save")}
              busy={saving()}
              testID="bots-settings-save-btn"
              onPress={() => void handleSaveSettings()}
            />
          </>
        ) : undefined
      }
    >
      <View class="gap-4">
        <ToneSegmented
          items={drawerModeItems()}
          value={() => props.mode}
          onChange={(next) => props.onChangeMode(next)}
          accessibilityLabel={bt("drawer.tabSwitchA11y")}
          testID="bots-drawer-mode-switch"
        />

        {/* ── TAB 1: Settings & Capabilities (5 flat sections) ─────────── */}
        <If when={props.mode === "settings"}>
          <View testID="bots-settings-drawer" class="gap-5">
            <If when={props.bots.length > 1}>
              <View class="gap-1.5">
                <Text class="text-xs font-medium text-ink-secondary">
                  {bt("drawer.switchBot")}
                </Text>
                <View class="flex-row flex-wrap gap-1.5">
                  <Each of={props.bots} key={(b) => b.id}>
                    {(bot) => (
                      <ToneButton
                        size="sm"
                        variant="secondary"
                        selected={props.selectedBot?.id === bot().id}
                        label={`@${bot().slug}`}
                        testID={`bots-drawer-pick-${bot().id}`}
                        onPress={() => props.onSelectBot(bot().id)}
                      />
                    )}
                  </Each>
                </View>
              </View>
            </If>

            <If
              when={Boolean(props.selectedBot)}
              else={
                <ToneEmpty
                  title={bt("drawer.emptyBotTitle")}
                  description={bt("drawer.emptyBotDesc")}
                />
              }
            >
              <View class="gap-5">
                {/* Section 1: Identity Profile & Model */}
                <View testID="bots-section-identity" class="gap-3">
                  <Text class="text-xs font-medium text-ink-secondary">
                    {bt("drawer.section.persona")}
                  </Text>

                  {/* Curated Avatar Emoji Picker */}
                  <View class="flex-row items-center flex-wrap gap-1.5">
                    <Each of={CURATED_AVATAR_EMOJIS} key={(em) => em}>
                      {(emoji) => (
                        <Button
                          testID={`bots-avatar-pick-${emoji()}`}
                          style={MOTION.press}
                          onPress={() => avatarDraft.set(emoji())}
                          class={`h-8 w-8 rounded-[8px] items-center justify-center ${
                            avatarDraft() === emoji()
                              ? "bg-tint-strong border border-outline"
                              : "bg-tint-field hover:bg-tint-strong"
                          }`}
                        >
                          <Text class="text-base">{emoji()}</Text>
                        </Button>
                      )}
                    </Each>
                  </View>

                  <ToneInput
                    label={bt("drawer.persona.name")}
                    value={nameDraft()}
                    placeholder={bt("drawer.persona.namePlaceholder")}
                    testID="bots-settings-name-input"
                    onChange={(v) => nameDraft.set(v)}
                  />

                  {/* Read-only @slug + Fixed-width Copy button */}
                  <View class="flex-row items-center justify-between rounded-[8px] bg-tint-field px-2.5 py-1.5 gap-2">
                    <Text class="text-xs font-mono text-ink-secondary truncate flex-1">
                      {`@${props.selectedBot!.slug}`}
                    </Text>
                    <ToneCopyButton
                      text={() => `@${props.selectedBot?.slug ?? ""}`}
                      label={bt("drawer.persona.copySlug")}
                      copiedLabel={bt("drawer.persona.copiedSlug")}
                      minWidthClass="min-w-[64px]"
                      size="sm"
                      variant="ghost"
                      testID="bots-settings-copy-slug"
                    />
                  </View>

                  <ToneInput
                    label={bt("drawer.persona.description")}
                    value={descDraft()}
                    placeholder={bt("drawer.persona.descPlaceholder")}
                    testID="bots-settings-desc-input"
                    onChange={(v) => descDraft.set(v)}
                  />

                  {/* Expandable multi-line system_prompt with tabular-nums char count */}
                  <View class="gap-1.5">
                    <View class="flex-row items-center justify-between">
                      <Button
                        testID="bots-settings-prompt-toggle"
                        style={MOTION.hover}
                        onPress={() => promptExpanded.update((v) => !v)}
                        class="flex-row items-center gap-1 rounded-[6px] px-1 py-0.5 hover:bg-tint-field"
                      >
                        <ToneIcon
                          name={promptExpanded() ? "chevron-down" : "chevron-right"}
                          size={12}
                          class="tint-ink-tertiary"
                        />
                        <Text class="text-xs font-medium text-ink-secondary">
                          {bt("drawer.persona.systemPrompt")}
                        </Text>
                      </Button>
                      <Text class="text-xs text-ink-tertiary tabular-nums">
                        {bt("drawer.persona.charCount", { count: promptDraft().length })}
                      </Text>
                    </View>
                    <If when={promptExpanded()}>
                      <ToneInput
                        value={promptDraft()}
                        multiline={true}
                        placeholder={bt("drawer.persona.promptPlaceholder")}
                        testID="bots-settings-prompt-input"
                        onChange={(v) => promptDraft.set(v)}
                      />
                    </If>
                  </View>

                  {/* ZC-22: Per-Bot Dedicated Model Selector (defaults to global role policy) */}
                  <View class="gap-1.5" testID="bots-settings-model-section">
                    <Text class="text-xs font-medium text-ink-secondary">
                      {bt("drawer.section.model")}
                    </Text>
                    <View class="flex-row flex-wrap gap-1.5">
                      <ToneButton
                        size="sm"
                        variant="secondary"
                        selected={modelDraft() === ""}
                        label={bt("drawer.model.auto")}
                        testID="bots-settings-model-default"
                        onPress={() => modelDraft.set("")}
                      />
                      <Each of={props.gatewayModels ?? []} key={(m) => m.id}>
                        {(m) => (
                          <ToneButton
                            size="sm"
                            variant="secondary"
                            selected={modelDraft() === m().id}
                            label={m().display_name || m().id}
                            testID={`bots-settings-model-${m().id}`}
                            onPress={() => modelDraft.set(m().id)}
                          />
                        )}
                      </Each>
                    </View>
                    <If when={boundModelMissing()}>
                      <View
                        testID="bots-settings-model-missing"
                        class="rounded-[8px] bg-warning/10 border border-warning/30 px-2.5 py-1.5"
                      >
                        <Text class="text-xs text-attention">
                          {bt("drawer.model.missingHint", { model: modelDraft().trim() })}
                        </Text>
                      </View>
                    </If>
                  </View>
                </View>

                {/* Section 2: Harness Execution Engine */}
                <View
                  testID="bots-section-harness"
                  class="gap-2.5 border-t border-border pt-4"
                >
                  <Text class="text-xs font-medium text-ink-secondary">
                    {bt("drawer.section.harness")}
                  </Text>

                  {/* Pinned ZeroClaw (Recommended) */}
                  <Button
                    testID="bots-engine-zeroclaw"
                    style={MOTION.press}
                    onPress={() => engineDraft.set("zeroclaw")}
                    class={`w-full rounded-[10px] px-3 py-2.5 flex-row items-center justify-between gap-2 ${
                      engineDraft() === "zeroclaw"
                        ? "bg-tint-strong border border-outline"
                        : "bg-tint-group hover:bg-tint-field"
                    }`}
                  >
                    <View class="gap-0.5 flex-1 min-w-0">
                      <View class="flex-row items-center gap-1.5">
                        <Text class="text-sm font-medium text-foreground">ZeroClaw</Text>
                        <ToneBadge label={bt("drawer.harness.recommended")} tone="accent" />
                      </View>
                      <Text class="text-xs text-ink-secondary">
                        {bt("drawer.harness.serverBuiltin")}
                      </Text>
                    </View>
                    <If when={engineDraft() === "zeroclaw"}>
                      <ToneIcon name="check" size={14} class="tint-foreground shrink-0" />
                    </If>
                  </Button>

                  {/* External / Secondary Harnesses */}
                  <View class="flex-row flex-wrap items-center gap-1.5">
                    <Each of={EXTERNAL_HARNESS_ENGINES} key={(eng) => eng}>
                      {(eng) => {
                        const readiness = () => props.harnessReadiness?.[eng()];
                        const isSelected = () => engineDraft() === eng();
                        return (
                          <Button
                            testID={`bots-engine-${eng()}`}
                            style={MOTION.press}
                            onPress={() => engineDraft.set(eng())}
                            class={`rounded-[8px] px-2.5 py-1.5 flex-row items-center gap-1.5 ${
                              isSelected()
                                ? "bg-tint-strong border border-outline"
                                : "bg-tint-field hover:bg-tint-strong"
                            }`}
                          >
                            <If when={Boolean(readiness())}>
                              <View
                                class={`h-1.5 w-1.5 rounded-full shrink-0 ${
                                  readiness()?.installed ? "bg-added" : "bg-ink-tertiary"
                                }`}
                              />
                            </If>
                            <Text
                              class={`text-xs ${
                                isSelected()
                                  ? "font-medium text-foreground"
                                  : "text-ink-secondary"
                              }`}
                            >
                              {formatHarnessEngineLabel(eng())}
                            </Text>
                          </Button>
                        );
                      }}
                    </Each>
                  </View>

                  <If
                    when={
                      engineDraft() !== "zeroclaw" &&
                      Boolean(props.harnessReadiness?.[engineDraft()])
                    }
                  >
                    <Text class="text-xs text-ink-tertiary">
                      {props.harnessReadiness?.[engineDraft()]?.installed
                        ? `${bt("drawer.harness.ready")}${props.harnessReadiness?.[engineDraft()]?.detail ? ` · ${props.harnessReadiness?.[engineDraft()]?.detail}` : ""}`
                        : `${bt("drawer.harness.unavailable")} ${formatHarnessEngineLabel(engineDraft())}${props.harnessReadiness?.[engineDraft()]?.detail ? ` · ${props.harnessReadiness?.[engineDraft()]?.detail}` : ""}`}
                    </Text>
                  </If>
                </View>

                {/* Section 3: Capabilities, Pinned Space MemoryHub Recall & Live PG17 MCP Servers (ZC-22) */}
                <View
                  testID="bots-section-rbac"
                  class="gap-2.5 border-t border-border pt-4"
                >
                  <View class="flex-row items-center justify-between">
                    <Text class="text-xs font-medium text-ink-secondary">
                      {bt("drawer.section.rbac")}
                    </Text>
                    <If when={props.bindingsLoading}>
                      <Text class="text-xs text-ink-tertiary">{bt("drawer.rbac.syncing")}</Text>
                    </If>
                  </View>

                  <If when={!canManage()}>
                    <View
                      testID="bots-rbac-readonly-hint"
                      class="rounded-[8px] bg-tint-group px-3 py-2"
                    >
                      <Text class="text-xs text-ink-secondary">
                        {bt("drawer.rbac.readonlyHint")}
                      </Text>
                    </View>
                  </If>

                  <View class="gap-1">
                    <Each of={capRows()} key={(row) => row.pluginId}>
                      {(row) => {
                        const rowLabel = () =>
                          isEn() && row().labelEn ? row().labelEn! : row().label;
                        return (
                          <View
                            testID={`bots-cap-row-${row().pluginId}`}
                            class={`py-2.5 border-b border-border last:border-b-0 gap-2 ${
                              row().pinned ? "rounded-[10px] bg-tint-group/70 px-2.5 mb-1 border-b-0" : ""
                            }`}
                          >
                            <View class="flex-row items-center justify-between gap-2">
                              <View class="min-w-0 flex-1 gap-0.5">
                                <View class="flex-row items-center gap-1.5 min-w-0">
                                  <Text class="text-sm font-medium text-foreground truncate">
                                    {rowLabel()}
                                  </Text>
                                  <If when={Boolean(row().pinned)}>
                                    <ToneBadge
                                      label={bt("drawer.rbac.memoryPinnedBadge")}
                                      tone="accent"
                                    />
                                  </If>
                                </View>
                                <Text class="text-xs font-mono text-ink-tertiary truncate">
                                  {row().pinned ? bt("drawer.rbac.memoryDesc") : row().pluginId}
                                </Text>
                              </View>

                              <ToneSwitch
                                size="sm"
                                checked={row().enabled}
                                disabled={!canManage()}
                                accessibilityLabel={bt("drawer.rbac.toggleA11y", { label: rowLabel() })}
                                testID={`bots-cap-${row().pluginId}`}
                                onChange={() => toggleCapEnabled(row().pluginId)}
                              />
                            </View>

                            <If when={row().enabled}>
                              <View class="flex-row items-center justify-between gap-2 flex-wrap">
                                <View class="flex-row items-center gap-1">
                                  <Each of={accessLevelOptions()} key={(lvl) => lvl.value}>
                                    {(lvl) => (
                                      <Button
                                        disabled={!canManage()}
                                        selected={row().accessLevel === lvl().value}
                                        testID={`bots-cap-level-${row().pluginId}-${lvl().value}`}
                                        style={MOTION.press}
                                        onPress={() =>
                                          setCapAccessLevel(row().pluginId, lvl().value)
                                        }
                                        class={`h-6 px-2 rounded-full items-center justify-center ${
                                          row().accessLevel === lvl().value
                                            ? "bg-tint-strong border border-outline"
                                            : "bg-tint-field hover:bg-tint-strong"
                                        }`}
                                      >
                                        <Text
                                          class={`text-xs ${
                                            row().accessLevel === lvl().value
                                              ? "font-medium text-foreground"
                                              : "text-ink-secondary"
                                          }`}
                                        >
                                          {lvl().label}
                                        </Text>
                                      </Button>
                                    )}
                                  </Each>
                                </View>

                                <Button
                                  disabled={!canManage()}
                                  testID={`bots-cap-hitl-${row().pluginId}`}
                                  style={MOTION.press}
                                  onPress={() => toggleCapHitl(row().pluginId)}
                                  class={`rounded-full px-2 py-0.5 border ${
                                    row().hitlRequired
                                      ? "bg-warning/15 border-warning/40"
                                      : "bg-tint-field border-border"
                                  }`}
                                >
                                  <Text
                                    class={`text-xs font-medium ${
                                      row().hitlRequired
                                        ? "text-attention"
                                        : "text-ink-secondary"
                                    }`}
                                  >
                                    {row().hitlRequired
                                      ? bt("drawer.rbac.hitl")
                                      : bt("drawer.rbac.hitlOff")}
                                  </Text>
                                </Button>
                              </View>
                            </If>
                          </View>
                        );
                      }}
                    </Each>
                  </View>

                  {/* ZC-22: Dynamic Real PG17 MCP Servers (health indicator + tool count + HITL toggle) */}
                  <View
                    testID="bots-mcp-servers-matrix"
                    class="gap-2 pt-2 border-t border-border/70"
                  >
                    <View class="flex-row items-center justify-between gap-2">
                      <Text class="text-xs font-medium text-ink-secondary">
                        {bt("drawer.rbac.mcpServersHeading")}
                      </Text>
                      <ToneButton
                        size="sm"
                        variant="ghost"
                        label={bt("drawer.rbac.mcpManage")}
                        testID="bots-mcp-manage-btn"
                        onPress={() => navigateSettings("plugins")}
                      />
                    </View>

                    <If
                      when={mcpRows().length > 0}
                      else={
                        <Text class="text-xs text-ink-tertiary">
                          {bt("drawer.rbac.mcpEmpty")}
                        </Text>
                      }
                    >
                      <View class="gap-1.5">
                        <Each of={mcpRows()} key={(srv) => srv.serverId}>
                          {(srv) => {
                            const dotClass = () =>
                              srv().health === "healthy"
                                ? "bg-added"
                                : srv().health === "circuit_open"
                                  ? "bg-destructive"
                                  : srv().health === "degraded"
                                    ? "bg-warning"
                                    : "bg-ink-tertiary";
                            const healthLabel = () =>
                              srv().health === "healthy"
                                ? bt("drawer.rbac.mcpHealthy")
                                : srv().health === "circuit_open"
                                  ? bt("drawer.rbac.mcpCircuitOpen")
                                  : srv().health === "degraded"
                                    ? bt("drawer.rbac.mcpDegraded")
                                    : bt("drawer.rbac.mcpDisabled");
                            return (
                              <View
                                testID={`bots-mcp-row-${srv().serverId}`}
                                class="rounded-[10px] bg-tint-group px-3 py-2 gap-1.5"
                              >
                                <View class="flex-row items-center justify-between gap-2">
                                  <View class="flex-row items-center gap-2 min-w-0 flex-1">
                                    <View
                                      class={`h-2 w-2 rounded-full shrink-0 ${dotClass()}`}
                                    />
                                    <Text class="text-xs font-medium text-foreground truncate">
                                      {srv().name}
                                    </Text>
                                    <Text class="text-xs text-ink-tertiary tabular-nums shrink-0">
                                      {bt("drawer.rbac.mcpToolCount", {
                                        count: srv().toolCount,
                                      })}
                                    </Text>
                                    <Text
                                      class={`text-xs shrink-0 ${
                                        srv().health === "circuit_open"
                                          ? "text-destructive font-medium"
                                          : "text-ink-tertiary"
                                      }`}
                                    >
                                      {healthLabel()}
                                    </Text>
                                  </View>

                                  <ToneSwitch
                                    size="sm"
                                    checked={srv().enabled}
                                    disabled={!canManage()}
                                    accessibilityLabel={bt("drawer.rbac.toggleA11y", {
                                      label: srv().name,
                                    })}
                                    testID={`bots-mcp-toggle-${srv().serverId}`}
                                    onChange={() => toggleMcpEnabled(srv().serverId)}
                                  />
                                </View>

                                <If when={srv().enabled}>
                                  <View class="flex-row items-center justify-between gap-2">
                                    <Text class="text-xs font-mono text-ink-tertiary truncate">
                                      {`${srv().transport} · ${srv().pluginId}`}
                                    </Text>
                                    <Button
                                      disabled={!canManage()}
                                      testID={`bots-mcp-hitl-${srv().serverId}`}
                                      style={MOTION.press}
                                      onPress={() => toggleMcpHitl(srv().serverId)}
                                      class={`rounded-full px-2 py-0.5 border ${
                                        srv().hitlRequired
                                          ? "bg-warning/15 border-warning/40"
                                          : "bg-tint-field border-border"
                                      }`}
                                    >
                                      <Text
                                        class={`text-xs font-medium ${
                                          srv().hitlRequired
                                            ? "text-attention"
                                            : "text-ink-secondary"
                                        }`}
                                      >
                                        {srv().hitlRequired
                                          ? bt("drawer.rbac.hitl")
                                          : bt("drawer.rbac.hitlOff")}
                                      </Text>
                                    </Button>
                                  </View>
                                </If>
                              </View>
                            );
                          }}
                        </Each>
                      </View>
                    </If>
                  </View>

                  {/* Collapsible RBAC Dry-Run Evaluator */}
                  <If when={Boolean(props.onEvaluateAccess)}>
                    <View class="gap-2 pt-1">
                      <Button
                        testID="bots-rbac-eval-toggle"
                        style={MOTION.hover}
                        onPress={() => evalOpen.update((v) => !v)}
                        class="self-start flex-row items-center gap-1 rounded-[6px] px-1.5 py-1 hover:bg-tint-field"
                      >
                        <ToneIcon
                          name={evalOpen() ? "chevron-down" : "chevron-right"}
                          size={12}
                          class="tint-ink-tertiary"
                        />
                        <Text class="text-xs font-medium text-ink-secondary">
                          {bt("drawer.rbac.testTitle")}
                        </Text>
                      </Button>

                      <If when={evalOpen()}>
                        <View
                          testID="bots-rbac-eval-panel"
                          class="rounded-[10px] bg-tint-group p-2.5 gap-2"
                        >
                          <View class="flex-row flex-wrap gap-1">
                            <Each of={BOT_FULL_CAPABILITY_MATRIX} key={(c) => c.pluginId}>
                              {(spec) => (
                                <ToneButton
                                  size="sm"
                                  variant="secondary"
                                  selected={evalPluginId() === spec().pluginId}
                                  label={isEn() && spec().labelEn ? spec().labelEn! : spec().label}
                                  testID={`bots-rbac-eval-plugin-${spec().pluginId}`}
                                  onPress={() => evalPluginId.set(spec().pluginId)}
                                />
                              )}
                            </Each>
                          </View>

                          <View class="flex-row items-center justify-between gap-2 flex-wrap">
                            <View class="flex-row items-center gap-1">
                              <Each of={EVAL_CAPABILITY_OPTIONS} key={(cap) => cap}>
                                {(cap) => (
                                  <ToneButton
                                    size="sm"
                                    variant="secondary"
                                    selected={evalCapability() === cap()}
                                    label={cap()}
                                    testID={`bots-rbac-eval-cap-${cap()}`}
                                    onPress={() => evalCapability.set(cap())}
                                  />
                                )}
                              </Each>
                            </View>
                            <ToneButton
                              size="sm"
                              variant="primary"
                              label={bt("drawer.rbac.testRun")}
                              busy={evaluating()}
                              testID="bots-rbac-eval-run"
                              onPress={() => void handleRunAccessEval()}
                            />
                          </View>

                          <If when={Boolean(evalResult())}>
                            <View
                              testID="bots-rbac-eval-result"
                              class="rounded-[8px] bg-background px-2.5 py-2 flex-row items-center justify-between gap-2"
                            >
                              <ToneBadge
                                label={
                                  !evalResult()?.allowed
                                    ? bt("drawer.rbac.testDenied")
                                    : evalResult()?.hitl_required
                                      ? bt("drawer.rbac.testHitl")
                                      : bt("drawer.rbac.testAllowed")
                                }
                                tone={
                                  !evalResult()?.allowed
                                    ? "danger"
                                    : evalResult()?.hitl_required
                                      ? "warning"
                                      : "success"
                                }
                              />
                              <Text class="text-xs text-ink-secondary flex-1 truncate">
                                {evalResult()?.reason || bt("drawer.rbac.testDone")}
                              </Text>
                            </View>
                          </If>
                        </View>
                      </If>
                    </View>
                  </If>
                </View>

                {/* Section 4: Space Skills (SKILL.md) Read-Only Overview */}
                <If when={showSkillsSection()}>
                  <View
                    testID="bots-section-skills"
                    class="gap-2 border-t border-border pt-4"
                  >
                    <View class="flex-row items-center justify-between">
                      <Text class="text-xs font-medium text-ink-secondary">
                        {bt("drawer.section.skills")}
                      </Text>
                      <Text class="text-xs text-ink-tertiary tabular-nums">
                        {bt("drawer.skills.count", { count: (props.spaceSkills ?? []).length })}
                      </Text>
                    </View>

                    <If
                      when={(props.spaceSkills?.length ?? 0) > 0}
                      else={
                        <Text class="text-xs text-ink-tertiary">
                          {bt("drawer.skills.empty")}
                        </Text>
                      }
                    >
                      <View class="gap-1.5">
                        <Each of={props.spaceSkills ?? []} key={(sk) => sk.id}>
                          {(skill) => {
                            const isOpen = () => expandedSkillId() === skill().id;
                            return (
                              <View
                                testID={`bots-skill-item-${skill().id}`}
                                class="rounded-[10px] bg-tint-group px-3 py-2 gap-1.5"
                              >
                                <Button
                                  style={MOTION.hover}
                                  onPress={() =>
                                    expandedSkillId.set(isOpen() ? null : skill().id)
                                  }
                                  class="w-full flex-row items-center justify-between gap-2"
                                >
                                  <View class="min-w-0 flex-1 gap-0.5">
                                    <Text class="text-xs font-medium text-foreground truncate">
                                      {skill().name}
                                    </Text>
                                    <If when={Boolean(skill().slug)}>
                                      <Text class="text-xs font-mono text-ink-tertiary truncate">
                                        {skill().slug ?? ""}
                                      </Text>
                                    </If>
                                  </View>
                                  <ToneBadge
                                    label={
                                      skill().enabled === false
                                        ? bt("drawer.skills.disabled")
                                        : bt("drawer.skills.safe")
                                    }
                                    tone={skill().enabled === false ? "neutral" : "success"}
                                  />
                                </Button>

                                <If when={isOpen()}>
                                  <View class="border-t border-border pt-1.5 gap-1">
                                    <Text class="text-xs text-ink-secondary">
                                      {skill().description || bt("drawer.skills.noDesc")}
                                    </Text>
                                    <If when={Boolean(skill().version || skill().source)}>
                                      <Text class="text-xs text-ink-tertiary">
                                        {[
                                          skill().version ? `v${skill().version}` : "",
                                          skill().source
                                            ? bt("drawer.skills.source", { source: skill().source! })
                                            : "",
                                        ]
                                          .filter(Boolean)
                                          .join(" · ")}
                                      </Text>
                                    </If>
                                  </View>
                                </If>
                              </View>
                            );
                          }}
                        </Each>
                      </View>
                    </If>
                  </View>
                </If>

                {/* Section 5: Autonomous Duty Summary + Danger Zone */}
                <View
                  testID="bots-section-duty-danger"
                  class="gap-3 border-t border-border pt-4"
                >
                  <View class="flex-row items-center justify-between rounded-[10px] bg-tint-group px-3 py-2.5 gap-2">
                    <View class="gap-0.5 flex-1">
                      <Text class="text-xs font-medium text-foreground">
                        {bt("drawer.section.duty")}
                      </Text>
                      <Text class="text-xs text-ink-secondary tabular-nums">
                        {enabledTriggerCount() > 0
                          ? bt("drawer.duty.enabledCount", { count: enabledTriggerCount() })
                          : bt("drawer.duty.none")}
                      </Text>
                    </View>
                    <ToneButton
                      size="sm"
                      variant="secondary"
                      label={bt("drawer.duty.manage")}
                      testID="bots-settings-goto-triggers"
                      onPress={() => props.onChangeMode("triggers")}
                    />
                  </View>

                  <View class="border-t border-border pt-3 gap-3">
                    <Text class="text-xs font-medium text-ink-secondary">
                      {bt("drawer.section.danger")}
                    </Text>

                    <View class="flex-row items-center justify-between gap-3">
                      <View class="gap-0.5 flex-1">
                        <Text class="text-sm font-medium text-foreground">
                          {bt("drawer.persona.enabled")}
                        </Text>
                        <Text class="text-xs text-ink-secondary">
                          {bt("drawer.persona.enabledHint")}
                        </Text>
                      </View>
                      <ToneSwitch
                        checked={enabledDraft()}
                        accessibilityLabel={bt("drawer.persona.enabled")}
                        testID="bots-settings-enabled-switch"
                        onChange={(next) => enabledDraft.set(next)}
                      />
                    </View>

                    <If when={Boolean(props.onRequestDeleteBot)}>
                      <View class="flex-row items-center justify-between gap-3">
                        <View class="gap-0.5 flex-1">
                          <Text class="text-sm font-medium text-destructive">
                            {bt("drawer.danger.deleteBot")}
                          </Text>
                          <Text class="text-xs text-ink-secondary">
                            {bt("drawer.danger.deleteBotDesc")}
                          </Text>
                        </View>
                        <ToneButton
                          size="sm"
                          variant="danger"
                          label={bt("drawer.danger.deleteBotBtn")}
                          testID="bots-settings-delete-btn"
                          onPress={() => props.onRequestDeleteBot?.(props.selectedBot!)}
                        />
                      </View>
                    </If>
                  </View>
                </View>
              </View>
            </If>
          </View>
        </If>

        {/* ── TAB 2: Autonomous Duty Triggers ──────────────────────────── */}
        <If when={props.mode === "triggers"}>
          <BotsTriggersSection
            bots={props.bots}
            selectedBot={props.selectedBot}
            triggers={props.triggers}
            runsByTriggerId={props.runsByTriggerId}
            loadingRunsId={props.loadingRunsId}
            runningTriggerId={props.runningTriggerId}
            saving={props.triggerSaving}
            threads={props.threads}
            bindings={props.bindings}
            providers={props.providers}
            providersLoaded={props.providersLoaded}
            gatewayModels={props.gatewayModels}
            mcpServers={props.mcpServers}
            onNavigateSettings={navigateSettings}
            onSelectBot={props.onSelectBot}
            onCreateTrigger={props.onCreateTrigger}
            onUpdateTrigger={props.onUpdateTrigger}
            onToggleTrigger={props.onToggleTrigger}
            onDeleteTrigger={props.onDeleteTrigger}
            onRunTrigger={props.onRunTrigger}
            onRunTriggerWithContext={props.onRunTriggerWithContext}
            onLoadRuns={props.onLoadTriggerRuns}
            onJumpToMessage={props.onJumpToMessage}
          />
        </If>

        {/* ── TAB 3: Team Tasks Board ──────────────────────────────────── */}
        <If when={props.mode === "tasks"}>
          <View testID="bots-tasks-drawer" class="gap-4">
            {/* Status filter pills + Room-only toggle */}
            <View class="gap-2">
              <View class="flex-row flex-wrap gap-1.5">
                <Each of={taskFilterOptions()} key={(f) => f.id}>
                  {(opt) => (
                    <ToneButton
                      size="sm"
                      variant="secondary"
                      selected={taskFilter() === opt().id}
                      label={opt().label}
                      testID={`bots-task-filter-${opt().id}`}
                      onPress={() => taskFilter.set(opt().id)}
                    />
                  )}
                </Each>
              </View>

              <If when={Boolean(props.activeThreadId)}>
                <View class="flex-row items-center justify-between">
                  <Text class="text-xs text-ink-secondary">{bt("tasks.roomOnly")}</Text>
                  <ToneSwitch
                    size="sm"
                    checked={taskRoomOnly()}
                    accessibilityLabel={bt("tasks.roomOnlyA11y")}
                    testID="bots-task-room-only-switch"
                    onChange={(next) => taskRoomOnly.set(next)}
                  />
                </View>
              </If>
            </View>

            {/* Full Delegation Form */}
            <View class="rounded-[12px] border border-border bg-tint-group p-3 gap-2.5">
              <Text class="text-xs font-medium text-ink-secondary">{bt("tasks.title")}</Text>

              <If when={props.bots.length > 0}>
                <View class="gap-2">
                  <View class="gap-1">
                    <Text class="text-xs text-ink-tertiary">{bt("tasks.fromBot")}</Text>
                    <View class="flex-row flex-wrap gap-1">
                      <ToneButton
                        size="sm"
                        variant="secondary"
                        selected={taskFromBotId() === ""}
                        label={bt("tasks.me")}
                        testID="bots-task-from-me"
                        onPress={() => taskFromBotId.set("")}
                      />
                      <Each of={props.bots} key={(b) => b.id}>
                        {(bot) => (
                          <ToneButton
                            size="sm"
                            variant="secondary"
                            selected={taskFromBotId() === bot().id}
                            label={`@${bot().slug}`}
                            testID={`bots-task-from-${bot().id}`}
                            onPress={() => taskFromBotId.set(bot().id)}
                          />
                        )}
                      </Each>
                    </View>
                  </View>

                  <View class="gap-1">
                    <Text class="text-xs text-ink-tertiary">{bt("tasks.assignee")}</Text>
                    <View class="flex-row flex-wrap gap-1">
                      <Each of={props.bots} key={(b) => b.id}>
                        {(bot) => (
                          <ToneButton
                            size="sm"
                            variant="secondary"
                            selected={taskTargetBotId() === bot().id}
                            label={`@${bot().slug}`}
                            testID={`bots-task-target-${bot().id}`}
                            onPress={() => taskTargetBotId.set(bot().id)}
                          />
                        )}
                      </Each>
                    </View>
                  </View>
                </View>
              </If>

              <ToneInput
                value={taskTitle()}
                placeholder={bt("tasks.titlePlaceholder")}
                testID="bots-task-title-input"
                onChange={(v) => taskTitle.set(v)}
                onSubmit={() => void handleCreateTask()}
              />

              <View class="gap-1.5">
                <Button
                  testID="bots-task-instructions-toggle"
                  style={MOTION.hover}
                  onPress={() => taskInstructionsOpen.update((v) => !v)}
                  class="self-start flex-row items-center gap-1 rounded-[6px] px-1 py-0.5 hover:bg-tint-field"
                >
                  <ToneIcon
                    name={taskInstructionsOpen() ? "chevron-down" : "chevron-right"}
                    size={12}
                    class="tint-ink-tertiary"
                  />
                  <Text class="text-xs text-ink-secondary">
                    {bt("tasks.instructionsToggle")}
                  </Text>
                </Button>
                <If when={taskInstructionsOpen()}>
                  <ToneInput
                    value={taskInstructions()}
                    multiline={true}
                    placeholder={bt("tasks.instructionsPlaceholder")}
                    testID="bots-task-instructions-input"
                    onChange={(v) => taskInstructions.set(v)}
                  />
                </If>
              </View>

              <View class="flex-row justify-end">
                <ToneButton
                  variant="primary"
                  size="sm"
                  label={bt("tasks.new")}
                  busy={delegating()}
                  disabled={taskTitle().trim().length === 0 || props.bots.length === 0}
                  testID="bots-task-create-btn"
                  onPress={() => void handleCreateTask()}
                />
              </View>
            </View>

            {/* Task List */}
            <View class="gap-2">
              <View class="flex-row items-center justify-between">
                <Text class="text-xs font-medium text-ink-secondary">
                  {bt("tasks.spaceTasks")}
                </Text>
                <Text class="text-xs text-ink-tertiary tabular-nums">
                  {bt("drawer.skills.count", { count: filteredTasks().length })}
                </Text>
              </View>

              <If
                when={filteredTasks().length > 0}
                else={
                  <ToneEmpty
                    title={bt("tasks.empty")}
                    description={bt("tasks.emptyDesc")}
                  />
                }
              >
                <View class="gap-2">
                  <Each of={filteredTasks()} key={(task) => task.id}>
                    {(task) => {
                      const isExpanded = () => expandedTaskResultId() === task().id;
                      const isUpdating = () => updatingTaskId() === task().id;
                      return (
                        <View
                          testID={`bots-task-item-${task().id}`}
                          class="rounded-[12px] border border-border bg-background p-3 gap-1.5"
                        >
                          <View class="flex-row items-center justify-between gap-2">
                            <Text class="text-sm font-medium text-foreground flex-1">
                              {task().title}
                            </Text>
                            <ToneBadge
                              label={taskStatusLabel(task().status)}
                              tone={taskStatusTone(task().status)}
                            />
                          </View>

                          <View class="flex-row items-center justify-between gap-2">
                            <Text class="text-xs text-ink-secondary truncate flex-1">
                              {`${botNameById(task().from_bot_id)} → ${botNameById(task().to_bot_id)}`}
                            </Text>
                            <Text class="text-xs text-ink-tertiary tabular-nums shrink-0">
                              {formatShortTime(task().updated_at)}
                            </Text>
                          </View>

                          <If when={Boolean(task().result_text)}>
                            <Button
                              testID={`bots-task-result-toggle-${task().id}`}
                              style={MOTION.hover}
                              onPress={() =>
                                expandedTaskResultId.set(isExpanded() ? null : task().id)
                              }
                              class="w-full items-start rounded-[6px] pt-1"
                            >
                              <Text
                                class={`text-xs text-ink-secondary ${isExpanded() ? "" : "truncate"} w-full`}
                              >
                                {task().result_text ?? ""}
                              </Text>
                            </Button>
                          </If>

                          <If
                            when={
                              (Boolean(task().thread_id) && Boolean(props.onJumpToThread)) ||
                              (isTaskActionable(task().status) && Boolean(props.onUpdateTeamTask))
                            }
                          >
                            <View class="flex-row items-center justify-between gap-2 pt-1">
                              <If
                                when={Boolean(task().thread_id) && Boolean(props.onJumpToThread)}
                                else={<View />}
                              >
                                <ToneButton
                                  size="sm"
                                  variant="ghost"
                                  label={`${threadTitleById(task().thread_id)} →`}
                                  testID={`bots-task-jump-${task().id}`}
                                  onPress={() => props.onJumpToThread?.(task().thread_id!)}
                                />
                              </If>

                              <If
                                when={
                                  isTaskActionable(task().status) &&
                                  Boolean(props.onUpdateTeamTask)
                                }
                              >
                                <View class="flex-row items-center gap-1">
                                  <ToneButton
                                    size="sm"
                                    variant="ghost"
                                    label={bt("tasks.cancel")}
                                    disabled={isUpdating()}
                                    testID={`bots-task-cancel-${task().id}`}
                                    onPress={() =>
                                      void handleUpdateTaskStatus(task().id, "cancelled")
                                    }
                                  />
                                  <ToneButton
                                    size="sm"
                                    variant="secondary"
                                    label={bt("tasks.markDone")}
                                    busy={isUpdating()}
                                    disabled={isUpdating()}
                                    testID={`bots-task-complete-${task().id}`}
                                    onPress={() =>
                                      void handleUpdateTaskStatus(task().id, "completed")
                                    }
                                  />
                                </View>
                              </If>
                            </View>
                          </If>
                        </View>
                      );
                    }}
                  </Each>
                </View>
              </If>
            </View>
          </View>
        </If>
      </View>
    </ToneSheet>
  );
}
