/**
 * BotsDrawer — Right `ToneSheet` drawer (collapsed by default) with three focused tabs:
 * - `"settings"`: 5 flat hairline-separated sections (Identity & Dedicated Model [`ZC-22`],
 *   Harness Engine & Readiness, Pinned Space `MemoryHub` (`core.memory`) + Dynamic PG17 MCP
 *   Server Bindings + 3-tier RBAC Matrix + Dry-Run Evaluator, Mounted SKILL.md Overview,
 *   Duty Summary & Danger Zone)
 * - `"triggers"`: autonomous duty triggers with Provider/Model/MCP preflight (`BotsTriggersSection`, `ZC-32`)
 * - `"tasks"`: collaborative `team-tasks` board with status filters, room filter, full delegation
 *   form (`from_bot_id` → `to_bot_id`, optional instructions), inline status actions & room jump.
 *
 * Aligns with `ZC-14` (zero `text-[11px]`, semantic radii, `resolveMotionStyle`),
 * NSH v0.12 rules, and Tone UI 90/9/1 restraint without nested card boxes.
 */
import { Clipboard, computed, effect, type JSX, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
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
  SettingsSection,
  UpdateBotRequest,
} from "../../lib/types";
import {
  EngineIcon,
  MOTION,
  resolveMotionStyle,
  ToneBadge,
  ToneButton,
  ToneEmpty,
  ToneIcon,
  type ToneIconName,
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
import {
  accessLevelToCapabilities,
  BOT_CAPABILITY_MATRIX,
  type BotComputeNodeOption,
  type BotHarnessStatus,
  type BotSummaryWithHarness,
  type BotTeamTaskWithWorkCapsule,
  buildCapabilityDraft,
  type CapabilityDraftRow,
  clampMaxConcurrentTasks,
  CURATED_BOT_AVATARS,
  DEFAULT_BOT_AVATAR,
  formatHarnessEngineLabel,
  formatLocalHarnessBadge,
  formatLocalHarnessLabel,
  formatShortTime,
  formatWorktreeModeLabel,
  type HarnessEngineOption,
  LOCAL_HARNESS_KINDS,
  type LocalHarnessBinding,
  localHarnessEngineIconId,
  type LocalHarnessKind,
  mergeComputeNodeOptions,
  normalizeHarnessEngine,
  normalizeLocalHarnessBinding,
  normalizeWorktreeMode,
  type RbacAccessLevel,
  resolveBotAvatarIcon,
  serializeLocalHarnessBinding,
  summarizeWorkCapsule,
  taskPhaseLabel,
  taskPhaseTone,
  taskStatusLabel,
  taskStatusTone,
  WORKTREE_MODE_OPTIONS,
  type WorktreeModeOption,
} from "./botsData";
import {
  type BotMcpBindingDraftRow,
  buildMcpServerDraftRows,
  extractMemoryHubBinding,
  type MemoryHubDraftState,
  mergeAllBotBindingInputs,
} from "./botsHelpers";
import { BotsTriggersSection } from "./BotsTriggersSection";

export type BotsDrawerTab = "settings" | "triggers" | "tasks";
export type BotsDrawerMode = BotsDrawerTab | null;

const DRAWER_MODE_ITEMS: readonly ToneSegmentedItem<BotsDrawerTab>[] = [
  { value: "settings", label: "设定与能力", testID: "bots-drawer-tab-settings" },
  { value: "triggers", label: "自动化值班", testID: "bots-drawer-tab-triggers" },
  { value: "tasks", label: "协作派活", testID: "bots-drawer-tab-tasks" },
];

const CURATED_AVATAR_ICONS: readonly ToneIconName[] = CURATED_BOT_AVATARS.slice(0, 8);

const EXTERNAL_HARNESS_ENGINES: readonly HarnessEngineOption[] = [
  "claude",
  "codex",
  "pi",
  "acp",
  "pty",
  "react",
];

const ACCESS_LEVEL_OPTIONS: readonly { value: RbacAccessLevel; label: string }[] = [
  { value: "read", label: "只读" },
  { value: "write", label: "读写" },
  { value: "admin", label: "管理" },
];

const EVAL_CAPABILITY_OPTIONS: readonly string[] = ["read", "write", "invoke", "admin"];

type TaskStatusFilter = "all" | "pending" | "in_progress" | "completed" | "failed_cancelled";

const TASK_FILTER_OPTIONS: readonly { id: TaskStatusFilter; label: string }[] = [
  { id: "all", label: "全部" },
  { id: "pending", label: "待执行" },
  { id: "in_progress", label: "进行中" },
  { id: "completed", label: "已完成" },
  { id: "failed_cancelled", label: "失败·取消" },
];

export interface BotsDrawerProps {
  mode: BotsDrawerMode;
  bots: BotSummaryWithHarness[];
  selectedBot: BotSummaryWithHarness | null;
  harnessStatus?: BotHarnessStatus | null;
  harnessStatusLoading?: boolean;
  bindings: BotPluginBinding[];
  bindingsLoading: boolean;
  tasks: BotTeamTask[];
  triggers: BotTriggerDto[];
  runsByTriggerId: Record<string, BotTriggerRunDto[]>;
  loadingRunsId: string | null;
  runningTriggerId: string | null;
  triggerSaving: boolean;
  activeThreadId: string | null;
  availableComputeNodes?: readonly BotComputeNodeOption[];
  availableNodes?: readonly string[];
  pendingApprovalCount?: number;
  threads?: BotThreadSummary[];
  gatewayModels?: GatewayModelItem[];
  providers?: ProviderSummary[];
  providersLoaded?: boolean;
  mcpServers?: McpServerSummary[];
  harnessReadiness?: Record<string, { installed: boolean; detail?: string }>;
  canManageBindings?: boolean;
  spaceSkills?: SpaceSkillSummary[];
  onChangeMode: (mode: BotsDrawerTab) => void;
  onSelectBot: (botId: string) => void;
  onSaveBotAndBindings: (
    botId: string,
    patch: UpdateBotRequest,
    bindings: BotPluginBindingInput[],
    localHarnessBinding?: LocalHarnessBinding | null,
  ) => Promise<void>;
  onSaveLocalHarness?: (
    botId: string,
    localHarnessBinding: LocalHarnessBinding | null,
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
  onOpenSettings?: (section: SettingsSection) => void;
  onClose: () => void;
}

async function copyTextSafe(text: string): Promise<void> {
  try {
    if (typeof Clipboard.writeText === "function") {
      await Clipboard.writeText(text);
      return;
    }
    if (typeof Clipboard.write === "function") {
      await Clipboard.write({ text });
    }
  } catch {
    // Keep UI feedback intact in headless environments without OS clipboard
  }
}

export function BotsDrawer(props: BotsDrawerProps): JSX.Element {
  return (
    <If when={props.mode !== null}>
      <BotsDrawerInner
        mode={props.mode!}
        bots={props.bots}
        selectedBot={props.selectedBot}
        harnessStatus={props.harnessStatus ?? null}
        harnessStatusLoading={Boolean(props.harnessStatusLoading)}
        bindings={props.bindings}
        bindingsLoading={props.bindingsLoading}
        tasks={props.tasks}
        triggers={props.triggers}
        runsByTriggerId={props.runsByTriggerId}
        loadingRunsId={props.loadingRunsId}
        runningTriggerId={props.runningTriggerId}
        triggerSaving={props.triggerSaving}
        activeThreadId={props.activeThreadId}
        availableComputeNodes={props.availableComputeNodes}
        availableNodes={props.availableNodes}
        pendingApprovalCount={props.pendingApprovalCount}
        threads={props.threads}
        gatewayModels={props.gatewayModels}
        providers={props.providers}
        providersLoaded={props.providersLoaded}
        mcpServers={props.mcpServers}
        harnessReadiness={props.harnessReadiness}
        canManageBindings={props.canManageBindings}
        spaceSkills={props.spaceSkills}
        onChangeMode={props.onChangeMode}
        onSelectBot={props.onSelectBot}
        onSaveBotAndBindings={props.onSaveBotAndBindings}
        onSaveLocalHarness={props.onSaveLocalHarness}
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
        onOpenSettings={props.onOpenSettings}
        onClose={props.onClose}
      />
    </If>
  );
}

interface BotsDrawerInnerProps extends Omit<BotsDrawerProps, "mode"> {
  mode: BotsDrawerTab;
  harnessStatus: BotHarnessStatus | null;
  harnessStatusLoading: boolean;
}

function BotsDrawerInner(props: BotsDrawerInnerProps): JSX.Element {
  const initialBinding = normalizeLocalHarnessBinding(
    props.harnessStatus?.local_harness_binding ?? props.selectedBot?.local_harness_binding,
  );
  // Tab 1: Identity, Prompt, Model, Engine, Local Harness, MemoryHub, PG17 MCP & RBAC drafts
  const avatarDraft = signal<string>(
    resolveBotAvatarIcon(props.selectedBot?.avatar_emoji) ?? DEFAULT_BOT_AVATAR,
  );
  const nameDraft = signal<string>(props.selectedBot?.name ?? "");
  const descDraft = signal<string>(props.selectedBot?.description ?? "");
  const promptDraft = signal<string>(props.selectedBot?.system_prompt ?? "");
  const promptExpanded = signal(false);
  const modelDraft = signal<string>(props.selectedBot?.model ?? "");
  const enabledDraft = signal(props.selectedBot?.enabled ?? true);
  const engineDraft = signal<HarnessEngineOption>(
    normalizeHarnessEngine(props.selectedBot?.harness_engine),
  );
  const localBindingEnabled = signal(Boolean(initialBinding));
  const localHarnessKind = signal<LocalHarnessKind>(initialBinding?.harness ?? "zeroclaw");
  const computeNodeId = signal(initialBinding?.compute_node_id ?? "");
  const workspaceDir = signal(initialBinding?.workspace_dir ?? "");
  const fallbackToCloud = signal(initialBinding?.fallback_to_cloud ?? true);
  const worktreeModeDraft = signal<WorktreeModeOption>(
    normalizeWorktreeMode(initialBinding?.worktree_mode),
  );
  const maxConcurrentDraft = signal<number>(
    clampMaxConcurrentTasks(initialBinding?.max_concurrent_tasks),
  );
  const capRows = signal<CapabilityDraftRow[]>(buildCapabilityDraft(props.bindings));
  const memoryHubDraft = signal<MemoryHubDraftState>(extractMemoryHubBinding(props.bindings));
  const mcpRows = signal<BotMcpBindingDraftRow[]>(
    buildMcpServerDraftRows(props.mcpServers ?? [], props.bindings),
  );
  const bindingsDirty = signal(false);
  const slugCopied = signal(false);
  const saving = signal(false);

  // Tab 1: RBAC dry-run evaluator micro-panel
  const evalOpen = signal(false);
  const evalPluginId = signal<string>(BOT_CAPABILITY_MATRIX[0].pluginId);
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
    const status = props.harnessStatus;
    if (bot) {
      const nextAvatar = resolveBotAvatarIcon(bot.avatar_emoji) ?? DEFAULT_BOT_AVATAR;
      const nextName = bot.name;
      const nextDesc = bot.description;
      const nextPrompt = bot.system_prompt;
      const nextModel = bot.model?.trim() ? bot.model.trim() : "";
      const nextEnabled = bot.enabled;
      const nextEngine = normalizeHarnessEngine(bot.harness_engine);
      const botId = bot.id;
      const nextBinding = normalizeLocalHarnessBinding(
        status?.bot_id === bot.id
          ? status.local_harness_binding
          : bot.local_harness_binding,
      );
      queueMicrotask(() => {
        avatarDraft.set(nextAvatar);
        nameDraft.set(nextName);
        descDraft.set(nextDesc);
        promptDraft.set(nextPrompt);
        modelDraft.set(nextModel);
        enabledDraft.set(nextEnabled);
        engineDraft.set(nextEngine);
        localBindingEnabled.set(Boolean(nextBinding));
        localHarnessKind.set(nextBinding?.harness ?? "zeroclaw");
        computeNodeId.set(nextBinding?.compute_node_id ?? "");
        workspaceDir.set(nextBinding?.workspace_dir ?? "");
        fallbackToCloud.set(nextBinding?.fallback_to_cloud ?? true);
        worktreeModeDraft.set(normalizeWorktreeMode(nextBinding?.worktree_mode));
        maxConcurrentDraft.set(clampMaxConcurrentTasks(nextBinding?.max_concurrent_tasks));
        evalResult.set(null);
        if (!taskTargetBotId()) {
          taskTargetBotId.set(botId);
        }
      });
    }
  });

  const resolvedAvailableNodes = computed<BotComputeNodeOption[]>(() =>
    mergeComputeNodeOptions(
      props.harnessStatus?.available_nodes,
      [
        ...(props.availableComputeNodes ?? []),
        ...(props.availableNodes ?? []),
      ],
    ),
  );

  const selectedComputeNodeOption = computed<BotComputeNodeOption | null>(() => {
    const nodes = resolvedAvailableNodes();
    if (nodes.length === 0) return null;
    const slug = computeNodeId().trim();
    if (slug) {
      return nodes.find((n) => n.slug === slug) ?? null;
    }
    return nodes.find((n) => n.online) ?? nodes[0] ?? null;
  });

  const quickPickAllowedRoots = computed<string[]>(() => {
    const selectedNode = selectedComputeNodeOption();
    return selectedNode?.allowed_roots ?? [];
  });

  effect(() => {
    const nextDraft = buildCapabilityDraft(props.bindings);
    const nextMem = extractMemoryHubBinding(props.bindings);
    const nextMcp = buildMcpServerDraftRows(props.mcpServers ?? [], props.bindings);
    queueMicrotask(() => {
      capRows.set(nextDraft);
      memoryHubDraft.set(nextMem);
      mcpRows.set(nextMcp);
      bindingsDirty.set(false);
    });
  });

  const canManage = computed(() => props.canManageBindings !== false);

  const isBoundModelMissing = computed<boolean>(() => {
    const m = modelDraft().trim();
    const catalog = props.gatewayModels ?? [];
    if (!m || catalog.length === 0) return false;
    return !catalog.some((item) => item.id === m);
  });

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

  const handleCopySlug = async () => {
    const bot = props.selectedBot;
    if (!bot) return;
    await copyTextSafe(`@${bot.slug}`);
    slugCopied.set(true);
    setTimeout(() => slugCopied.set(false), 1600);
  };

  const handleSaveSettings = async () => {
    const bot = props.selectedBot;
    if (!bot || saving()) return;
    saving.set(true);
    try {
      const mergedBindings = mergeAllBotBindingInputs(
        capRows(),
        memoryHubDraft(),
        mcpRows(),
      );
      const localBinding = serializeLocalHarnessBinding({
        enabled: localBindingEnabled(),
        harness: localHarnessKind(),
        computeNodeId: computeNodeId(),
        workspaceDir: workspaceDir(),
        fallbackToCloud: fallbackToCloud(),
        worktreeMode: worktreeModeDraft(),
        maxConcurrentTasks: clampMaxConcurrentTasks(maxConcurrentDraft()),
      });
      const fullPatch: UpdateBotFullRequest = {
        name: nameDraft().trim() || bot.name,
        description: descDraft().trim(),
        avatar_emoji: avatarDraft() || null,
        system_prompt: promptDraft(),
        harness_engine: engineDraft(),
        model: modelDraft().trim() || null,
        enabled: enabledDraft(),
      };
      if (props.onUpdateBotFull) {
        await props.onUpdateBotFull(bot.id, fullPatch);
        if (canManage() && bindingsDirty()) {
          await props.onSaveBotAndBindings(
            bot.id,
            fullPatch,
            mergedBindings,
            localBinding,
          );
        }
        if (props.onSaveLocalHarness) {
          await props.onSaveLocalHarness(bot.id, localBinding);
        }
      } else {
        await props.onSaveBotAndBindings(
          bot.id,
          fullPatch,
          mergedBindings,
          localBinding,
        );
        if (props.onSaveLocalHarness) {
          await props.onSaveLocalHarness(bot.id, localBinding);
        }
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
    if (!id) return "我";
    const found = props.bots.find((b) => b.id === id);
    return found ? `${found.name} (@${found.slug})` : id;
  };

  const threadTitleById = (threadId?: string | null): string => {
    if (!threadId) return "";
    const found = (props.threads ?? []).find((th) => th.id === threadId);
    return found ? found.title : "关联房间";
  };

  const isTaskActionable = (status: string): boolean => {
    const st = status.toLowerCase();
    return st === "pending" || st === "queued" || st === "in_progress" || st === "running";
  };

  const sheetTitle = () =>
    props.mode === "settings"
      ? "同事设定与能力"
      : props.mode === "triggers"
        ? "自动化值班"
        : "协作派活";

  const sheetSubtitle = () => {
    if (props.mode === "settings") {
      return props.selectedBot
        ? `${props.selectedBot.name} · @${props.selectedBot.slug}`
        : undefined;
    }
    if (props.mode === "triggers") {
      return props.selectedBot ? props.selectedBot.name : undefined;
    }
    return `共 ${props.tasks.length} 项协作任务`;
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
              label="关闭"
              testID="bots-settings-close-btn"
              onPress={props.onClose}
            />
            <ToneButton
              variant="primary"
              label="保存设定"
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
          items={DRAWER_MODE_ITEMS}
          value={() => props.mode}
          onChange={(next) => props.onChangeMode(next)}
          accessibilityLabel="切换抽屉面板"
          testID="bots-drawer-mode-switch"
        />

        {/* ── TAB 1: Settings & Capabilities (5 flat sections + ZC-22) ─── */}
        <If when={props.mode === "settings"}>
          <View testID="bots-settings-drawer" class="gap-5">
            <If when={props.bots.length > 1}>
              <View class="gap-1.5">
                <Text class="text-xs font-medium text-ink-secondary">切换同事</Text>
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
              else={<ToneEmpty title="未选择 AI 同事" />}
            >
              <View class="gap-5">
                {/* Section 1: Identity Profile & Dedicated Model (ZC-22) */}
                <View testID="bots-section-identity" class="gap-3">
                  <Text class="text-xs font-medium text-ink-secondary">身份档案与模型</Text>

                  {/* Curated Monochrome Icon Avatar Picker */}
                  <View class="flex-row items-center flex-wrap gap-1.5">
                    <Each of={CURATED_AVATAR_ICONS} key={(ic) => ic}>
                      {(iconName) => {
                        const selected = () => avatarDraft() === iconName();
                        return (
                          <Button
                            selected={selected()}
                            testID={`bots-avatar-pick-${iconName()}`}
                            accessibilityLabel={`选择头像图标 ${iconName()}`}
                            style={resolveMotionStyle(MOTION.press)}
                            onPress={() => avatarDraft.set(iconName())}
                            class={`h-8 w-8 rounded-md items-center justify-center ${
                              selected()
                                ? "bg-tint-strong border border-outline"
                                : "bg-tint-field hover:bg-tint-strong"
                            }`}
                          >
                            <ToneIcon
                              name={iconName()}
                              size={15}
                              class={selected() ? "tint-foreground" : "tint-ink-secondary"}
                            />
                          </Button>
                        );
                      }}
                    </Each>
                  </View>

                  <ToneInput
                    label="展示名称"
                    value={nameDraft()}
                    placeholder="输入 AI 同事名称"
                    testID="bots-settings-name-input"
                    onChange={(v) => nameDraft.set(v)}
                  />

                  {/* Read-only @slug + Copy button */}
                  <View class="flex-row items-center justify-between rounded-md bg-tint-field px-2.5 py-1.5 gap-2">
                    <Text class="text-xs font-mono text-ink-secondary truncate flex-1">
                      {`@${props.selectedBot!.slug}`}
                    </Text>
                    <ToneButton
                      size="sm"
                      variant="ghost"
                      label={slugCopied() ? "已复制" : "复制"}
                      testID="bots-settings-copy-slug"
                      onPress={() => void handleCopySlug()}
                    />
                  </View>

                  <ToneInput
                    label="一句话职责描述"
                    value={descDraft()}
                    placeholder="简述这位同事负责的业务领域…"
                    testID="bots-settings-desc-input"
                    onChange={(v) => descDraft.set(v)}
                  />

                  {/* Expandable multi-line system_prompt with tabular-nums char count */}
                  <View class="gap-1.5">
                    <View class="flex-row items-center justify-between">
                      <Button
                        testID="bots-settings-prompt-toggle"
                        style={resolveMotionStyle(MOTION.hover)}
                        onPress={() => promptExpanded.update((v) => !v)}
                        class="flex-row items-center gap-1 rounded-sm px-1 py-0.5 hover:bg-tint-field"
                      >
                        <ToneIcon
                          name={promptExpanded() ? "chevron-down" : "chevron-right"}
                          size={12}
                          class="tint-ink-tertiary"
                        />
                        <Text class="text-xs font-medium text-ink-secondary">系统提示词</Text>
                      </Button>
                      <Text class="text-xs text-ink-tertiary tabular-nums">
                        {`${promptDraft().length} 字`}
                      </Text>
                    </View>
                    <If when={promptExpanded()}>
                      <ToneInput
                        value={promptDraft()}
                        multiline={true}
                        placeholder="设定角色人设、输出风格与工作守则…"
                        testID="bots-settings-prompt-input"
                        onChange={(v) => promptDraft.set(v)}
                      />
                    </If>
                  </View>

                  {/* ZC-22: Dedicated Bot Model Selector */}
                  <View testID="bots-model-binding-section" class="gap-1.5">
                    <View class="flex-row items-center justify-between gap-2">
                      <Text class="text-xs font-medium text-ink-secondary">专属模型</Text>
                      <If when={Boolean(props.onOpenSettings)}>
                        <ToneButton
                          size="sm"
                          variant="ghost"
                          label="管理模型与供应商"
                          testID="bots-drawer-open-providers"
                          onPress={() => props.onOpenSettings?.("providers")}
                        />
                      </If>
                    </View>
                    <View class="flex-row flex-wrap gap-1.5">
                      <ToneButton
                        size="sm"
                        variant="secondary"
                        selected={modelDraft() === ""}
                        label="跟随全局默认"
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
                    <If when={isBoundModelMissing()}>
                      <Text
                        testID="bots-drawer-model-missing-hint"
                        class="text-xs text-attention"
                      >
                        {`当前绑定模型「${modelDraft()}」不在可用目录中，将优雅回退至全局默认策略。`}
                      </Text>
                    </If>
                  </View>
                </View>

                {/* Section 2: Harness Execution Engine & Local Harness Binding */}
                <View
                  testID="bots-section-harness"
                  class="gap-2.5 border-t border-border pt-4"
                >
                  <Text class="text-xs font-medium text-ink-secondary">Harness 执行引擎</Text>

                  {/* Pinned ZeroClaw (Recommended) */}
                  <Button
                    testID="bots-engine-zeroclaw"
                    style={resolveMotionStyle(MOTION.press)}
                    onPress={() => engineDraft.set("zeroclaw")}
                    class={`w-full rounded-lg px-3 py-2.5 flex-row items-center justify-between gap-2 ${
                      engineDraft() === "zeroclaw"
                        ? "bg-tint-strong border border-outline"
                        : "bg-tint-group hover:bg-tint-field"
                    }`}
                  >
                    <View class="flex-row items-center gap-1.5 flex-1 min-w-0">
                      <Text class="text-sm font-medium text-foreground">ZeroClaw</Text>
                      <ToneBadge label="推荐" tone="accent" />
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
                            style={resolveMotionStyle(MOTION.press)}
                            onPress={() => engineDraft.set(eng())}
                            class={`rounded-md px-2.5 py-1.5 flex-row items-center gap-1.5 ${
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
                        ? `本机已就绪${props.harnessReadiness?.[engineDraft()]?.detail ? ` · ${props.harnessReadiness?.[engineDraft()]?.detail}` : ""}`
                        : `本机未检测到 ${formatHarnessEngineLabel(engineDraft())}${props.harnessReadiness?.[engineDraft()]?.detail ? ` · ${props.harnessReadiness?.[engineDraft()]?.detail}` : ""}`}
                    </Text>
                  </If>

                  {/* Authoritative Local Compute-Node Harness Binding Section (Unified LocalHarnessBinding) */}
                  <View
                    testID="bots-drawer-local-harness-section"
                    class="gap-3 rounded-lg border border-border bg-tint-group p-3 mt-1"
                  >
                    <View class="flex-row items-center justify-between gap-2">
                      <Text class="text-xs font-medium text-foreground">本机算力挂载</Text>
                      <If
                        when={Boolean(
                          formatLocalHarnessBadge(
                            props.selectedBot?.local_harness_binding,
                            props.harnessStatus,
                          ),
                        )}
                        else={
                          <If when={props.harnessStatusLoading}>
                            <Text class="text-xs text-ink-tertiary">检测节点中…</Text>
                          </If>
                        }
                      >
                        {(() => {
                          const badge = formatLocalHarnessBadge(
                            props.selectedBot?.local_harness_binding,
                            props.harnessStatus,
                          );
                          return badge ? (
                            <ToneBadge label={badge.shortLabel} tone={badge.tone} />
                          ) : null;
                        })()}
                      </If>
                    </View>

                    <View class="flex-row items-center gap-1.5">
                      <ToneButton
                        size="sm"
                        variant="secondary"
                        selected={!localBindingEnabled()}
                        label="云端默认"
                        testID="bots-drawer-routing-cloud"
                        onPress={() => localBindingEnabled.set(false)}
                      />
                      <ToneButton
                        size="sm"
                        variant="secondary"
                        selected={localBindingEnabled()}
                        label="挂载本机算力"
                        testID="bots-drawer-routing-local"
                        onPress={() => localBindingEnabled.set(true)}
                      />
                    </View>

                    <If when={localBindingEnabled()}>
                      <View testID="bots-drawer-local-harness-fields" class="gap-3">
                        <View class="gap-1.5">
                          <Text class="text-xs font-medium text-ink-secondary">
                            本机执行器
                          </Text>
                          <View class="flex-row flex-wrap items-center gap-1.5">
                            <Each of={LOCAL_HARNESS_KINDS} key={(k) => k}>
                              {(kind) => {
                                const active = () => localHarnessKind() === kind();
                                const installedOnNode = () =>
                                  Boolean(
                                    selectedComputeNodeOption()?.installed_harnesses?.some(
                                      (h) => h.toLowerCase() === kind(),
                                    ),
                                  );
                                return (
                                  <Button
                                    selected={active()}
                                    testID={`bots-drawer-local-harness-${kind()}`}
                                    style={resolveMotionStyle(MOTION.press)}
                                    onPress={() => localHarnessKind.set(kind())}
                                    class={`flex-row items-center gap-1.5 rounded-md border px-2.5 py-1.5 active:scale-[0.98] ${
                                      active()
                                        ? "bg-tint-strong border-outline"
                                        : "bg-background border-border hover:bg-tint-field"
                                    }`}
                                  >
                                    <EngineIcon
                                      engineId={localHarnessEngineIconId(kind())}
                                      size={13}
                                    />
                                    <Text
                                      class={`text-xs ${
                                        active()
                                          ? "font-medium text-foreground"
                                          : "text-ink-secondary"
                                      }`}
                                    >
                                      {formatLocalHarnessLabel(kind())}
                                    </Text>
                                    <If when={installedOnNode()}>
                                      <View class="w-1.5 h-1.5 rounded-full bg-added" />
                                    </If>
                                  </Button>
                                );
                              }}
                            </Each>
                          </View>
                        </View>

                        <View class="gap-1.5">
                          <Text class="text-xs font-medium text-ink-secondary">
                            目标计算节点
                          </Text>
                          <View
                            testID="bots-drawer-local-node-picker"
                            class="flex-row flex-wrap items-center gap-1.5"
                          >
                            <Button
                              selected={!computeNodeId().trim()}
                              testID="bots-drawer-local-node-auto"
                              style={resolveMotionStyle(MOTION.press)}
                              onPress={() => computeNodeId.set("")}
                              class={`flex-row items-center gap-1.5 rounded-md border px-2.5 py-1 active:scale-[0.98] ${
                                !computeNodeId().trim()
                                  ? "bg-tint-strong border-outline"
                                  : "bg-background border-border hover:bg-tint-field"
                              }`}
                            >
                              <View class="w-1.5 h-1.5 rounded-full bg-added" />
                              <Text
                                class={`text-xs ${
                                  !computeNodeId().trim()
                                    ? "font-medium text-foreground"
                                    : "text-ink-secondary"
                                }`}
                              >
                                自动匹配在线节点
                              </Text>
                            </Button>
                            <Each of={resolvedAvailableNodes()} key={(n) => n.slug}>
                              {(node) => {
                                const selected = () => computeNodeId().trim() === node().slug;
                                return (
                                  <Button
                                    selected={selected()}
                                    testID={`bots-drawer-local-node-pick-${node().slug}`}
                                    style={resolveMotionStyle(MOTION.press)}
                                    onPress={() => computeNodeId.set(node().slug)}
                                    class={`flex-row items-center gap-1.5 rounded-md border px-2.5 py-1 active:scale-[0.98] ${
                                      selected()
                                        ? "bg-tint-strong border-outline"
                                        : "bg-background border-border hover:bg-tint-field"
                                    }`}
                                  >
                                    <View
                                      class={`w-1.5 h-1.5 rounded-full ${
                                        node().online ? "bg-added" : "bg-ink-tertiary/40"
                                      }`}
                                    />
                                    <Text
                                      class={`text-xs ${
                                        selected()
                                          ? "font-medium text-foreground"
                                          : "text-ink-secondary"
                                      }`}
                                    >
                                      {node().name}
                                    </Text>
                                    <If when={node().name !== node().slug}>
                                      <Text class="text-xs font-mono text-ink-tertiary">
                                        {node().slug}
                                      </Text>
                                    </If>
                                  </Button>
                                );
                              }}
                            </Each>
                          </View>
                          <ToneInput
                            value={computeNodeId()}
                            placeholder="留空自动匹配在线节点，或手动输入节点 slug"
                            testID="bots-drawer-local-node-input"
                            onChange={(v) => computeNodeId.set(v)}
                          />
                        </View>

                        <View class="gap-1.5">
                          <Text class="text-xs font-medium text-ink-secondary">
                            工作区目录
                          </Text>
                          <If when={quickPickAllowedRoots().length > 0}>
                            <View
                              testID="bots-drawer-local-roots-picker"
                              class="flex-row flex-wrap items-center gap-1.5"
                            >
                              <Each of={quickPickAllowedRoots()} key={(r) => r}>
                                {(root, idx) => {
                                  const selected = () => workspaceDir().trim() === root();
                                  return (
                                    <Button
                                      selected={selected()}
                                      testID={`bots-drawer-local-root-pick-${idx()}`}
                                      style={resolveMotionStyle(MOTION.press)}
                                      onPress={() => workspaceDir.set(root())}
                                      class={`rounded-md border px-2 py-1 active:scale-[0.98] ${
                                        selected()
                                          ? "bg-tint-strong border-outline"
                                          : "bg-background border-border hover:bg-tint-field"
                                      }`}
                                    >
                                      <Text
                                        class={`text-xs font-mono ${
                                          selected()
                                            ? "font-medium text-foreground"
                                            : "text-ink-secondary"
                                        }`}
                                      >
                                        {root()}
                                      </Text>
                                    </Button>
                                  );
                                }}
                              </Each>
                            </View>
                          </If>
                          <ToneInput
                            value={workspaceDir()}
                            placeholder="例如：services/api（须位于节点已授权根目录内）"
                            testID="bots-drawer-local-workdir-input"
                            onChange={(v) => workspaceDir.set(v)}
                          />
                        </View>

                        <View class="flex-row items-center justify-between gap-2">
                          <View class="gap-1 flex-1">
                            <Text class="text-xs text-ink-secondary">Worktree 隔离</Text>
                            <View class="flex-row flex-wrap items-center gap-1">
                              <Each of={WORKTREE_MODE_OPTIONS} key={(m) => m}>
                                {(mode) => (
                                  <ToneButton
                                    size="sm"
                                    variant="secondary"
                                    selected={worktreeModeDraft() === mode()}
                                    label={formatWorktreeModeLabel(mode())}
                                    testID={`bots-drawer-local-wt-${mode()}`}
                                    onPress={() => worktreeModeDraft.set(mode())}
                                  />
                                )}
                              </Each>
                            </View>
                          </View>

                          <View class="gap-1 items-end">
                            <Text class="text-xs text-ink-secondary">最大并发</Text>
                            <View class="flex-row items-center gap-1">
                              <ToneButton
                                size="sm"
                                variant="secondary"
                                label="-"
                                disabled={maxConcurrentDraft() <= 1}
                                testID="bots-drawer-local-concurrency-dec"
                                onPress={() =>
                                  maxConcurrentDraft.update((n) =>
                                    clampMaxConcurrentTasks(n - 1),
                                  )
                                }
                              />
                              <Text
                                testID="bots-drawer-local-concurrency-value"
                                class="text-xs font-medium text-foreground tabular-nums w-[20px] text-center"
                              >
                                {String(maxConcurrentDraft())}
                              </Text>
                              <ToneButton
                                size="sm"
                                variant="secondary"
                                label="+"
                                disabled={maxConcurrentDraft() >= 16}
                                testID="bots-drawer-local-concurrency-inc"
                                onPress={() =>
                                  maxConcurrentDraft.update((n) =>
                                    clampMaxConcurrentTasks(n + 1),
                                  )
                                }
                              />
                            </View>
                          </View>
                        </View>

                        <View class="flex-row items-center justify-between gap-2">
                          <View class="gap-0.5 flex-1 pr-2">
                            <Text class="text-xs font-medium text-foreground">
                              节点离线时自动回退云端
                            </Text>
                            <Text class="text-xs text-ink-tertiary">
                              关闭后离线将暂停执行
                            </Text>
                          </View>
                          <ToneSwitch
                            size="sm"
                            checked={fallbackToCloud()}
                            accessibilityLabel="节点离线时自动回退云端"
                            testID="bots-drawer-local-fallback-switch"
                            onChange={(next) => fallbackToCloud.set(next)}
                          />
                        </View>

                        <If when={Boolean(props.harnessStatus?.status_message)}>
                          <View class="rounded-md bg-background border border-border px-2.5 py-1.5">
                            <Text class="text-xs text-ink-secondary">
                              {props.harnessStatus?.status_message ?? ""}
                            </Text>
                          </View>
                        </If>
                      </View>
                    </If>
                  </View>
                </View>

                {/* Section 3: ZC-22 Space MemoryHub + PG17 MCP + 3-Tier RBAC Matrix + Dry-Run */}
                <View
                  testID="bots-section-rbac"
                  class="gap-3 border-t border-border pt-4"
                >
                  {/* ZC-22: Pinned Space MemoryHub (core.memory) Read-Only Recall Toggle */}
                  <View
                    testID="bots-memory-hub-card"
                    class="flex-row items-center justify-between rounded-lg border border-outline bg-surface px-3 py-2.5 gap-2"
                  >
                    <View class="min-w-0 flex-1 gap-0.5">
                      <Text class="text-sm font-medium text-foreground">
                        Space MemoryHub 只读记忆召回
                      </Text>
                      <Text class="text-xs text-ink-secondary">
                        检索当前空间长期记忆
                      </Text>
                    </View>
                    <ToneSwitch
                      size="sm"
                      checked={memoryHubDraft().enabled}
                      disabled={!canManage()}
                      accessibilityLabel="切换 Space MemoryHub 只读记忆召回"
                      testID="bots-cap-core.memory"
                      onChange={(next) => {
                        if (!canManage()) return;
                        bindingsDirty.set(true);
                        memoryHubDraft.update((prev) => ({ ...prev, enabled: next }));
                      }}
                    />
                  </View>

                  {/* ZC-22: Dynamic PG17 MCP Servers Binding */}
                  <View testID="bots-mcp-binding-section" class="gap-2">
                    <View class="flex-row items-center justify-between gap-2">
                      <Text class="text-xs font-medium text-ink-secondary">
                        MCP 服务
                      </Text>
                      <If when={Boolean(props.onOpenSettings)}>
                        <ToneButton
                          size="sm"
                          variant="ghost"
                          label="配置 MCP"
                          testID="bots-drawer-open-mcp"
                          onPress={() => props.onOpenSettings?.("mcp")}
                        />
                      </If>
                    </View>

                    <If
                      when={mcpRows().length > 0}
                      else={
                        <Text class="text-xs text-ink-tertiary">
                          暂无 MCP 服务
                        </Text>
                      }
                    >
                      <View class="gap-1.5">
                        <Each of={mcpRows()} key={(m) => m.serverId}>
                          {(srv) => (
                            <View
                              testID={`bots-mcp-row-${srv().serverId}`}
                              class="flex-row items-center justify-between rounded-lg border border-border bg-background px-3 py-2.5 gap-2"
                            >
                              <View class="min-w-0 flex-1 gap-0.5">
                                <View class="flex-row items-center gap-1.5">
                                  <View
                                    class={`w-2 h-2 rounded-full shrink-0 ${
                                      srv().circuitOpen
                                        ? "bg-destructive"
                                        : srv().serverEnabled
                                          ? "bg-added"
                                          : "bg-ink-tertiary"
                                    }`}
                                  />
                                  <Text class="text-sm font-medium text-foreground truncate">
                                    {srv().name}
                                  </Text>
                                </View>
                                <Text class="text-xs text-ink-tertiary tabular-nums">
                                  {srv().circuitOpen
                                    ? "熔断开启"
                                    : `${srv().enabledTools}/${srv().totalTools} 个工具可用 · ${srv().transport}`}
                                </Text>
                              </View>
                              <View class="flex-row items-center gap-2 shrink-0">
                                <If when={srv().enabled}>
                                  <Button
                                    disabled={!canManage()}
                                    testID={`bots-mcp-hitl-${srv().serverId}`}
                                    style={resolveMotionStyle(MOTION.press)}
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
                                      {srv().hitlRequired ? "需审批" : "免审批"}
                                    </Text>
                                  </Button>
                                </If>
                                <ToneSwitch
                                  size="sm"
                                  checked={srv().enabled}
                                  disabled={!canManage()}
                                  accessibilityLabel={`挂载 MCP 服务 ${srv().name}`}
                                  testID={`bots-mcp-toggle-${srv().serverId}`}
                                  onChange={() => toggleMcpEnabled(srv().serverId)}
                                />
                              </View>
                            </View>
                          )}
                        </Each>
                      </View>
                    </If>
                  </View>

                  <View class="flex-row items-center justify-between pt-1">
                    <Text class="text-xs font-medium text-ink-secondary">
                      权限矩阵
                    </Text>
                    <If when={props.bindingsLoading}>
                      <Text class="text-xs text-ink-tertiary">同步中…</Text>
                    </If>
                  </View>

                  <If when={!canManage()}>
                    <View
                      testID="bots-rbac-readonly-hint"
                      class="rounded-md bg-tint-group px-3 py-2"
                    >
                      <Text class="text-xs text-ink-secondary">
                        仅管理员可修改
                      </Text>
                    </View>
                  </If>

                  <View class="gap-1">
                    <Each of={capRows()} key={(row) => row.pluginId}>
                      {(row) => (
                        <View
                          testID={`bots-cap-row-${row().pluginId}`}
                          class="py-2.5 border-b border-border last:border-b-0 gap-2"
                        >
                          <View class="flex-row items-center justify-between gap-2">
                            <View class="min-w-0 flex-1 gap-0.5">
                              <Text class="text-sm font-medium text-foreground truncate">
                                {row().label}
                              </Text>
                              <Text class="text-xs font-mono text-ink-tertiary truncate">
                                {row().pluginId}
                              </Text>
                            </View>

                            <ToneSwitch
                              size="sm"
                              checked={row().enabled}
                              disabled={!canManage()}
                              accessibilityLabel={`切换 ${row().label} 权限`}
                              testID={`bots-cap-${row().pluginId}`}
                              onChange={() => toggleCapEnabled(row().pluginId)}
                            />
                          </View>

                          <If when={row().enabled}>
                            <View class="flex-row items-center justify-between gap-2 flex-wrap">
                              <View class="flex-row items-center gap-1">
                                <Each of={ACCESS_LEVEL_OPTIONS} key={(lvl) => lvl.value}>
                                  {(lvl) => (
                                    <Button
                                      disabled={!canManage()}
                                      selected={row().accessLevel === lvl().value}
                                      testID={`bots-cap-level-${row().pluginId}-${lvl().value}`}
                                      style={resolveMotionStyle(MOTION.press)}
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
                                style={resolveMotionStyle(MOTION.press)}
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
                                  {row().hitlRequired ? "写入需审批" : "免审批"}
                                </Text>
                              </Button>
                            </View>
                          </If>
                        </View>
                      )}
                    </Each>
                  </View>

                  {/* Collapsible RBAC Dry-Run Evaluator */}
                  <If when={Boolean(props.onEvaluateAccess)}>
                    <View class="gap-2 pt-1">
                      <Button
                        testID="bots-rbac-eval-toggle"
                        style={resolveMotionStyle(MOTION.hover)}
                        onPress={() => evalOpen.update((v) => !v)}
                        class="self-start flex-row items-center gap-1 rounded-sm px-1.5 py-1 hover:bg-tint-field"
                      >
                        <ToneIcon
                          name={evalOpen() ? "chevron-down" : "chevron-right"}
                          size={12}
                          class="tint-ink-tertiary"
                        />
                        <Text class="text-xs font-medium text-ink-secondary">权限试算</Text>
                      </Button>

                      <If when={evalOpen()}>
                        <View
                          testID="bots-rbac-eval-panel"
                          class="rounded-lg bg-tint-group p-2.5 gap-2"
                        >
                          <View class="flex-row flex-wrap gap-1">
                            <Each of={BOT_CAPABILITY_MATRIX} key={(c) => c.pluginId}>
                              {(spec) => (
                                <ToneButton
                                  size="sm"
                                  variant="secondary"
                                  selected={evalPluginId() === spec().pluginId}
                                  label={spec().label}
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
                              label="立即试算"
                              busy={evaluating()}
                              testID="bots-rbac-eval-run"
                              onPress={() => void handleRunAccessEval()}
                            />
                          </View>

                          <If when={Boolean(evalResult())}>
                            <View
                              testID="bots-rbac-eval-result"
                              class="rounded-md bg-background px-2.5 py-2 flex-row items-center justify-between gap-2"
                            >
                              <ToneBadge
                                label={
                                  !evalResult()?.allowed
                                    ? "已拦截"
                                    : evalResult()?.hitl_required
                                      ? "允许（需审批）"
                                      : "允许执行"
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
                                {evalResult()?.reason || "校验完成"}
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
                        空间技能
                      </Text>
                      <Text class="text-xs text-ink-tertiary tabular-nums">
                        {`${(props.spaceSkills ?? []).length} 项`}
                      </Text>
                    </View>

                    <If
                      when={(props.spaceSkills?.length ?? 0) > 0}
                      else={
                        <Text class="text-xs text-ink-tertiary">
                          暂无技能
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
                                class="rounded-lg bg-tint-group px-3 py-2 gap-1.5"
                              >
                                <Button
                                  style={resolveMotionStyle(MOTION.hover)}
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
                                    label={skill().enabled === false ? "已停用" : "安全通过"}
                                    tone={skill().enabled === false ? "neutral" : "success"}
                                  />
                                </Button>

                                <If when={isOpen()}>
                                  <View class="border-t border-border pt-1.5 gap-1">
                                    <Text class="text-xs text-ink-secondary">
                                      {skill().description || "暂无技能正文说明。"}
                                    </Text>
                                    <If when={Boolean(skill().version || skill().source)}>
                                      <Text class="text-xs text-ink-tertiary">
                                        {[
                                          skill().version ? `v${skill().version}` : "",
                                          skill().source ? `来源：${skill().source}` : "",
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
                  <View class="flex-row items-center justify-between rounded-lg bg-tint-group px-3 py-2.5 gap-2">
                    <View class="gap-0.5 flex-1">
                      <Text class="text-xs font-medium text-foreground">自动化值班</Text>
                      <Text class="text-xs text-ink-secondary tabular-nums">
                        {enabledTriggerCount() > 0
                          ? `已启用 ${enabledTriggerCount()} 项定时 / 事件触发器`
                          : "尚未启用值班触发器"}
                      </Text>
                    </View>
                    <ToneButton
                      size="sm"
                      variant="secondary"
                      label="管理值班 →"
                      testID="bots-settings-goto-triggers"
                      onPress={() => props.onChangeMode("triggers")}
                    />
                  </View>

                  <View class="border-t border-border pt-3 gap-3">
                    <Text class="text-xs font-medium text-ink-secondary">状态与危险操作</Text>

                    <View class="flex-row items-center justify-between gap-3">
                      <View class="gap-0.5 flex-1">
                        <Text class="text-sm font-medium text-foreground">启用该同事</Text>
                        <Text class="text-xs text-ink-secondary">
                          停用后不再响应 @mention 自动派发
                        </Text>
                      </View>
                      <ToneSwitch
                        checked={enabledDraft()}
                        accessibilityLabel="启用该同事"
                        testID="bots-settings-enabled-switch"
                        onChange={(next) => enabledDraft.set(next)}
                      />
                    </View>

                    <If when={Boolean(props.onRequestDeleteBot)}>
                      <View class="flex-row items-center justify-between gap-3">
                        <View class="gap-0.5 flex-1">
                          <Text class="text-sm font-medium text-destructive">删除该同事</Text>
                          <Text class="text-xs text-ink-secondary">
                            移除后将停止所有值班触发器，此操作不可撤销
                          </Text>
                        </View>
                        <ToneButton
                          size="sm"
                          variant="danger"
                          label="删除同事"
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

        {/* ── TAB 2: Autonomous Duty Triggers (ZC-32 preflight wired) ──── */}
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
            onSelectBot={props.onSelectBot}
            onCreateTrigger={props.onCreateTrigger}
            onUpdateTrigger={props.onUpdateTrigger}
            onToggleTrigger={props.onToggleTrigger}
            onDeleteTrigger={props.onDeleteTrigger}
            onRunTrigger={props.onRunTrigger}
            onRunTriggerWithContext={props.onRunTriggerWithContext}
            onLoadRuns={props.onLoadTriggerRuns}
            onJumpToMessage={props.onJumpToMessage}
            onOpenProviderSettings={() => props.onOpenSettings?.("providers")}
            onOpenMcpSettings={() => props.onOpenSettings?.("mcp")}
          />
        </If>

        {/* ── TAB 3: Team Tasks Board ──────────────────────────────────── */}
        <If when={props.mode === "tasks"}>
          <View testID="bots-tasks-drawer" class="gap-4">
            {/* Work Capsule Live Headline (C9) */}
            <View
              testID="bots-work-capsule-bar"
              class="flex-row items-center justify-between rounded-[10px] bg-tint-group px-3 py-2 gap-2"
            >
              <Text class="text-xs font-medium text-foreground truncate flex-1">
                {summarizeWorkCapsule(
                  props.tasks as BotTeamTaskWithWorkCapsule[],
                  props.pendingApprovalCount ?? 0,
                ).headline}
              </Text>
              <Text class="text-xs text-ink-tertiary tabular-nums shrink-0">
                {`运行 ${summarizeWorkCapsule(props.tasks as BotTeamTaskWithWorkCapsule[], props.pendingApprovalCount ?? 0).runningCount} · 排队 ${summarizeWorkCapsule(props.tasks as BotTeamTaskWithWorkCapsule[], props.pendingApprovalCount ?? 0).queuedCount}`}
              </Text>
            </View>

            {/* Status filter pills + Room-only toggle */}
            <View class="gap-2">
              <View class="flex-row flex-wrap gap-1.5">
                <Each of={TASK_FILTER_OPTIONS} key={(f) => f.id}>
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
                  <Text class="text-xs text-ink-secondary">仅看当前房间</Text>
                  <ToneSwitch
                    size="sm"
                    checked={taskRoomOnly()}
                    accessibilityLabel="仅看当前房间协作任务"
                    testID="bots-task-room-only-switch"
                    onChange={(next) => taskRoomOnly.set(next)}
                  />
                </View>
              </If>
            </View>

            {/* Full Delegation Form */}
            <View class="rounded-lg border border-border bg-tint-group p-3 gap-2.5">
              <Text class="text-xs font-medium text-ink-secondary">协作派活</Text>
              <If when={props.bots.length > 0}>
                <View class="gap-2">
                  <View class="gap-1">
                    <Text class="text-xs text-ink-tertiary">发起方</Text>
                    <View class="flex-row flex-wrap gap-1">
                      <ToneButton
                        size="sm"
                        variant="secondary"
                        selected={taskFromBotId() === ""}
                        label="我"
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
                    <Text class="text-xs text-ink-tertiary">执行同事</Text>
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
                placeholder="输入要委派的任务目标…"
                testID="bots-task-title-input"
                onChange={(v) => taskTitle.set(v)}
                onSubmit={() => void handleCreateTask()}
              />

              <View class="gap-1.5">
                <Button
                  testID="bots-task-instructions-toggle"
                  style={resolveMotionStyle(MOTION.hover)}
                  onPress={() => taskInstructionsOpen.update((v) => !v)}
                  class="self-start flex-row items-center gap-1 rounded-sm px-1 py-0.5 hover:bg-tint-field"
                >
                  <ToneIcon
                    name={taskInstructionsOpen() ? "chevron-down" : "chevron-right"}
                    size={12}
                    class="tint-ink-tertiary"
                  />
                  <Text class="text-xs text-ink-secondary">详细指令（可选）</Text>
                </Button>
                <If when={taskInstructionsOpen()}>
                  <ToneInput
                    value={taskInstructions()}
                    multiline={true}
                    placeholder="补充验收口径、参考资料或约束条件…"
                    testID="bots-task-instructions-input"
                    onChange={(v) => taskInstructions.set(v)}
                  />
                </If>
              </View>

              <View class="flex-row justify-end">
                <ToneButton
                  variant="primary"
                  size="sm"
                  label="派发任务"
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
                <Text class="text-xs font-medium text-ink-secondary">空间协作任务</Text>
                <Text class="text-xs text-ink-tertiary tabular-nums">
                  {`${filteredTasks().length} 项`}
                </Text>
              </View>

              <If
                when={filteredTasks().length > 0}
                else={<ToneEmpty title="暂无匹配的协作任务" />}
              >
                <View class="gap-2">
                  <Each of={filteredTasks() as BotTeamTaskWithWorkCapsule[]} key={(task) => task.id}>
                    {(task) => {
                      const isExpanded = () => expandedTaskResultId() === task().id;
                      const isUpdating = () => updatingTaskId() === task().id;
                      return (
                        <View
                          testID={`bots-task-item-${task().id}`}
                          class="rounded-lg border border-border bg-background p-3 gap-1.5"
                        >
                          <View class="flex-row items-center justify-between gap-2">
                            <Text class="text-sm font-medium text-foreground flex-1">
                              {task().title}
                            </Text>
                            <View class="flex-row items-center gap-1 shrink-0">
                              <If when={Boolean(task().phase)}>
                                <ToneBadge
                                  label={taskPhaseLabel(task().phase)}
                                  tone={taskPhaseTone(task().phase)}
                                />
                              </If>
                              <ToneBadge
                                label={taskStatusLabel(task().status)}
                                tone={taskStatusTone(task().status)}
                              />
                            </View>
                          </View>

                          <View class="flex-row items-center justify-between gap-2">
                            <Text class="text-xs text-ink-secondary truncate flex-1">
                              {`${botNameById(task().from_bot_id)} → ${botNameById(task().to_bot_id)}`}
                            </Text>
                            <Text class="text-xs text-ink-tertiary tabular-nums shrink-0">
                              {formatShortTime(task().updated_at)}
                            </Text>
                          </View>

                          <If
                            when={Boolean(
                              task().worktree_branch ||
                                task().stopped_by ||
                                task().report_delivered_at,
                            )}
                          >
                            <View class="flex-row flex-wrap items-center gap-1.5">
                              <If when={Boolean(task().worktree_branch)}>
                                <ToneBadge label={task().worktree_branch ?? ""} tone="neutral" />
                              </If>
                              <If when={task().stopped_by === "user"}>
                                <ToneBadge label="用户已停" tone="warning" />
                              </If>
                              <If when={Boolean(task().report_delivered_at)}>
                                <ToneBadge label="简报已送达" tone="success" />
                              </If>
                            </View>
                          </If>

                          <If when={Boolean(task().result_text)}>
                            <Button
                              testID={`bots-task-result-toggle-${task().id}`}
                              style={resolveMotionStyle(MOTION.hover)}
                              onPress={() =>
                                expandedTaskResultId.set(isExpanded() ? null : task().id)
                              }
                              class="w-full items-start rounded-sm pt-1"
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
                                    label="取消"
                                    disabled={isUpdating()}
                                    testID={`bots-task-cancel-${task().id}`}
                                    onPress={() =>
                                      void handleUpdateTaskStatus(task().id, "cancelled")
                                    }
                                  />
                                  <ToneButton
                                    size="sm"
                                    variant="secondary"
                                    label="标为完成"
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
