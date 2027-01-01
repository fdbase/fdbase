/**
 * BotsDrawer — Right `ToneSheet` drawer (collapsed by default) with three focused modes:
 * - `"settings"`: bot enable toggle, `harness_engine` selector, and 8-capability RBAC matrix (`PUT /bindings`)
 * - `"triggers"`: autonomous duty triggers (`BotsTriggersSection`)
 * - `"tasks"`: collaborative `team-tasks` list + quick delegation form
 */
import { effect, type JSX, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import type {
  BotPluginBinding,
  BotPluginBindingInput,
  BotSummary,
  BotTeamTask,
  BotTriggerDto,
  BotTriggerRunDto,
  CreateBotTriggerRequest,
  RunBotTriggerResponse,
  UpdateBotRequest,
} from "../../lib/types";
import {
  MOTION,
  ToneBadge,
  ToneButton,
  ToneEmpty,
  ToneInput,
  ToneSegmented,
  type ToneSegmentedItem,
  ToneSheet,
  ToneSwitch,
} from "../../ui";
import { BotsTriggersSection } from "./BotsTriggersSection";
import {
  type BotLocalProjectBinding,
  type BotSummaryWithHarness,
  type BotTeamTaskWithWorkCapsule,
  buildCapabilityDraft,
  type CapabilityDraftRow,
  clampMaxConcurrentTasks,
  formatHarnessEngineLabel,
  formatShortTime,
  formatWorktreeModeLabel,
  HARNESS_ENGINES,
  type HarnessEngineOption,
  type LocalProjectAccessMode,
  normalizeHarnessEngine,
  normalizeWorktreeMode,
  parseBotLocalProjects,
  summarizeWorkCapsule,
  taskPhaseLabel,
  taskPhaseTone,
  taskStatusLabel,
  taskStatusTone,
  toBindingInputs,
  type UpdateBotRequestWithHarness,
  validateBotLocalProjectPath,
  WORKTREE_MODE_OPTIONS,
  type WorktreeModeOption,
} from "./botsData";

export type BotsDrawerTab = "settings" | "triggers" | "tasks";
export type BotsDrawerMode = BotsDrawerTab | null;

const DRAWER_MODE_ITEMS: readonly ToneSegmentedItem<BotsDrawerTab>[] = [
  { value: "settings", label: "设定与权限", testID: "bots-drawer-tab-settings" },
  { value: "triggers", label: "值班触发", testID: "bots-drawer-tab-triggers" },
  { value: "tasks", label: "协作派活", testID: "bots-drawer-tab-tasks" },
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
  availableNodes?: readonly string[];
  trustedFolders?: readonly string[] | null;
  pendingApprovalCount?: number;
  onChangeMode: (mode: BotsDrawerTab) => void;
  onSelectBot: (botId: string) => void;
  onSaveBotAndBindings: (
    botId: string,
    patch: UpdateBotRequest,
    bindings: BotPluginBindingInput[],
  ) => Promise<void>;
  onCreateTeamTask: (toBotId: string, title: string, threadId?: string | null) => Promise<void>;
  onCreateTrigger: (botId: string, req: CreateBotTriggerRequest) => Promise<boolean>;
  onToggleTrigger: (triggerId: string, enabled: boolean) => Promise<void>;
  onDeleteTrigger: (triggerId: string) => Promise<void>;
  onRunTrigger: (triggerId: string) => Promise<RunBotTriggerResponse | null>;
  onLoadTriggerRuns: (triggerId: string) => Promise<void>;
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
        availableNodes={props.availableNodes}
        trustedFolders={props.trustedFolders}
        pendingApprovalCount={props.pendingApprovalCount}
        onChangeMode={props.onChangeMode}
        onSelectBot={props.onSelectBot}
        onSaveBotAndBindings={props.onSaveBotAndBindings}
        onCreateTeamTask={props.onCreateTeamTask}
        onCreateTrigger={props.onCreateTrigger}
        onToggleTrigger={props.onToggleTrigger}
        onDeleteTrigger={props.onDeleteTrigger}
        onRunTrigger={props.onRunTrigger}
        onLoadTriggerRuns={props.onLoadTriggerRuns}
        onClose={props.onClose}
      />
    </If>
  );
}

interface BotsDrawerInnerProps {
  mode: BotsDrawerTab;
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
  availableNodes?: readonly string[];
  trustedFolders?: readonly string[] | null;
  pendingApprovalCount?: number;
  onChangeMode: (mode: BotsDrawerTab) => void;
  onSelectBot: (botId: string) => void;
  onSaveBotAndBindings: (
    botId: string,
    patch: UpdateBotRequest,
    bindings: BotPluginBindingInput[],
  ) => Promise<void>;
  onCreateTeamTask: (toBotId: string, title: string, threadId?: string | null) => Promise<void>;
  onCreateTrigger: (botId: string, req: CreateBotTriggerRequest) => Promise<boolean>;
  onToggleTrigger: (triggerId: string, enabled: boolean) => Promise<void>;
  onDeleteTrigger: (triggerId: string) => Promise<void>;
  onRunTrigger: (triggerId: string) => Promise<RunBotTriggerResponse | null>;
  onLoadTriggerRuns: (triggerId: string) => Promise<void>;
  onClose: () => void;
}

function BotsDrawerInner(props: BotsDrawerInnerProps): JSX.Element {
  const initialBot = props.selectedBot as BotSummaryWithHarness | null;
  const enabledDraft = signal(props.selectedBot?.enabled ?? true);
  const engineDraft = signal<HarnessEngineOption>(
    normalizeHarnessEngine(props.selectedBot?.harness_engine),
  );
  const boundNodeDraft = signal(initialBot?.bound_node_slug ?? "");
  const worktreeModeDraft = signal<WorktreeModeOption>(
    normalizeWorktreeMode(initialBot?.worktree_mode),
  );
  const maxConcurrentDraft = signal<number>(
    clampMaxConcurrentTasks(initialBot?.max_concurrent_tasks),
  );
  const projectsDraft = signal<BotLocalProjectBinding[]>(
    parseBotLocalProjects(initialBot?.local_projects_json),
  );
  const newProjectPath = signal("");
  const newProjectAccess = signal<LocalProjectAccessMode>("read_only");
  const projectError = signal<string | null>(null);
  const capRows = signal<CapabilityDraftRow[]>(buildCapabilityDraft(props.bindings));
  const saving = signal(false);

  const taskTargetBotId = signal<string>(props.selectedBot?.id ?? props.bots[0]?.id ?? "");
  const taskTitle = signal("");
  const delegating = signal(false);

  effect(() => {
    const bot = props.selectedBot as BotSummaryWithHarness | null;
    if (bot) {
      const nextEnabled = bot.enabled;
      const nextEngine = normalizeHarnessEngine(bot.harness_engine);
      const nextNode = bot.bound_node_slug ?? "";
      const nextWorktree = normalizeWorktreeMode(bot.worktree_mode);
      const nextConcurrent = clampMaxConcurrentTasks(bot.max_concurrent_tasks);
      const nextProjects = parseBotLocalProjects(bot.local_projects_json);
      const botId = bot.id;
      queueMicrotask(() => {
        enabledDraft.set(nextEnabled);
        engineDraft.set(nextEngine);
        boundNodeDraft.set(nextNode);
        worktreeModeDraft.set(nextWorktree);
        maxConcurrentDraft.set(nextConcurrent);
        projectsDraft.set(nextProjects);
        projectError.set(null);
        if (!taskTargetBotId()) {
          taskTargetBotId.set(botId);
        }
      });
    }
  });

  const handleAddLocalProject = () => {
    const check = validateBotLocalProjectPath(newProjectPath(), props.trustedFolders);
    if (!check.valid) {
      projectError.set(check.reason ?? "目录未通过 FolderTrustStore 校验");
      return;
    }
    if (projectsDraft().some((p) => p.path === check.normalized)) {
      projectError.set("该目录已在授权列表中");
      return;
    }
    projectsDraft.update((prev) => [
      ...prev,
      { path: check.normalized, access: newProjectAccess() },
    ]);
    newProjectPath.set("");
    projectError.set(null);
  };

  const handleToggleProjectAccess = (targetPath: string) => {
    projectsDraft.update((rows) =>
      rows.map((r) =>
        r.path === targetPath
          ? { ...r, access: r.access === "edit" ? "read_only" : "edit" }
          : r,
      ),
    );
  };

  const handleRemoveLocalProject = (targetPath: string) => {
    projectsDraft.update((rows) => rows.filter((r) => r.path !== targetPath));
  };

  effect(() => {
    const nextDraft = buildCapabilityDraft(props.bindings);
    queueMicrotask(() => {
      capRows.set(nextDraft);
    });
  });

  const toggleCapEnabled = (pluginId: string) => {
    capRows.update((rows) =>
      rows.map((r) => (r.pluginId === pluginId ? { ...r, enabled: !r.enabled } : r)),
    );
  };

  const toggleCapHitl = (pluginId: string) => {
    capRows.update((rows) =>
      rows.map((r) =>
        r.pluginId === pluginId ? { ...r, hitlRequired: !r.hitlRequired } : r,
      ),
    );
  };

  const handleSaveSettings = async () => {
    const bot = props.selectedBot;
    if (!bot || saving()) return;
    for (const proj of projectsDraft()) {
      const check = validateBotLocalProjectPath(proj.path, props.trustedFolders);
      if (!check.valid) {
        projectError.set(check.reason ?? `未授权目录：${proj.path}`);
        return;
      }
    }
    saving.set(true);
    try {
      const trimmedNode = boundNodeDraft().trim();
      const patch: UpdateBotRequestWithHarness = {
        enabled: enabledDraft(),
        harness_engine: engineDraft(),
        bound_node_slug: trimmedNode || null,
        local_projects_json: projectsDraft(),
        worktree_mode: worktreeModeDraft(),
        max_concurrent_tasks: clampMaxConcurrentTasks(maxConcurrentDraft()),
      };
      await props.onSaveBotAndBindings(bot.id, patch, toBindingInputs(capRows()));
    } finally {
      saving.set(false);
    }
  };

  const handleCreateTask = async () => {
    const targetId = taskTargetBotId() || props.selectedBot?.id || props.bots[0]?.id || "";
    const trimmed = taskTitle().trim();
    if (!targetId || !trimmed || delegating()) return;
    delegating.set(true);
    try {
      await props.onCreateTeamTask(targetId, trimmed, props.activeThreadId);
      taskTitle.set("");
    } finally {
      delegating.set(false);
    }
  };

  const botNameById = (id?: string | null): string => {
    if (!id) return "成员";
    const found = props.bots.find((b) => b.id === id);
    return found ? `${found.name} (@${found.slug})` : id;
  };

  const sheetTitle = () =>
    props.mode === "settings"
      ? "同事设定与权限"
      : props.mode === "triggers"
        ? "值班触发"
        : "协作派活";

  const sheetSubtitle = () => {
    if (props.mode === "settings") {
      return props.selectedBot
        ? `${props.selectedBot.name} · @${props.selectedBot.slug}`
        : "选择一位 AI 同事配置引擎与能力矩阵";
    }
    if (props.mode === "triggers") {
      return props.selectedBot
        ? `${props.selectedBot.name} · 定时巡检与事件响应`
        : "为 AI 同事配置自主值班触发器";
    }
    return `共 ${props.tasks.length} 项协作任务`;
  };

  return (
    <ToneSheet
      open={true}
      title={sheetTitle()}
      subtitle={sheetSubtitle()}
      widthClass="w-[460px]"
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
              label="保存权限配置"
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

        <If when={props.mode === "settings"}>
          <View testID="bots-settings-drawer" class="gap-4">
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
              else={<ToneEmpty title="未选择 AI 同事" description="请先在左侧名册选择或创建同事。" />}
            >
              <View class="gap-4">
                <View class="flex-row items-center justify-between rounded-[12px] bg-tint-group px-3.5 py-3">
                  <View class="gap-0.5 flex-1 pr-3">
                    <Text class="text-sm font-medium text-foreground">启用该同事</Text>
                    <Text class="text-xs text-ink-secondary">停用后不再响应 @mention 自动派发</Text>
                  </View>
                  <ToneSwitch
                    checked={enabledDraft()}
                    accessibilityLabel="启用该同事"
                    testID="bots-settings-enabled-switch"
                    onChange={(next) => enabledDraft.set(next)}
                  />
                </View>

                <View class="gap-1.5">
                  <Text class="text-xs font-medium text-ink-secondary">执行引擎</Text>
                  <View class="flex-row flex-wrap items-center gap-1.5">
                    <Each of={HARNESS_ENGINES} key={(eng) => eng}>
                      {(eng) => (
                        <ToneButton
                          size="sm"
                          variant="secondary"
                          selected={engineDraft() === eng()}
                          label={formatHarnessEngineLabel(eng())}
                          testID={`bots-engine-${eng()}`}
                          onPress={() => engineDraft.set(eng())}
                        />
                      )}
                    </Each>
                  </View>
                </View>

                <View testID="bots-local-harness-section" class="rounded-[12px] bg-tint-group p-3 gap-3">
                  <Text class="text-xs font-medium text-ink-secondary">
                    本机节点与授权目录（Local Harness）
                  </Text>

                  <ToneInput
                    label="绑定本机节点"
                    value={boundNodeDraft()}
                    placeholder="留空走云端 Space，或填本机节点标识"
                    testID="bots-settings-node-input"
                    onChange={(v) => boundNodeDraft.set(v)}
                  />

                  <If when={(props.availableNodes?.length ?? 0) > 0}>
                    <View class="flex-row flex-wrap items-center gap-1.5">
                      <Each of={props.availableNodes ?? []} key={(n) => n}>
                        {(node) => (
                          <ToneButton
                            size="sm"
                            variant="secondary"
                            selected={boundNodeDraft() === node()}
                            label={node()}
                            testID={`bots-settings-node-pick-${node()}`}
                            onPress={() => boundNodeDraft.set(node())}
                          />
                        )}
                      </Each>
                    </View>
                  </If>

                  <View class="flex-row items-center justify-between gap-2">
                    <View class="gap-1 flex-1">
                      <Text class="text-xs text-ink-secondary">Worktree 策略</Text>
                      <View class="flex-row flex-wrap items-center gap-1">
                        <Each of={WORKTREE_MODE_OPTIONS} key={(m) => m}>
                          {(mode) => (
                            <ToneButton
                              size="sm"
                              variant="secondary"
                              selected={worktreeModeDraft() === mode()}
                              label={formatWorktreeModeLabel(mode())}
                              testID={`bots-settings-wt-${mode()}`}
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
                          testID="bots-settings-concurrency-dec"
                          onPress={() =>
                            maxConcurrentDraft.update((n) => clampMaxConcurrentTasks(n - 1))
                          }
                        />
                        <Text class="text-xs font-medium text-foreground tabular-nums w-[20px] text-center">
                          {String(maxConcurrentDraft())}
                        </Text>
                        <ToneButton
                          size="sm"
                          variant="secondary"
                          label="+"
                          disabled={maxConcurrentDraft() >= 16}
                          testID="bots-settings-concurrency-inc"
                          onPress={() =>
                            maxConcurrentDraft.update((n) => clampMaxConcurrentTasks(n + 1))
                          }
                        />
                      </View>
                    </View>
                  </View>

                  <View class="gap-1.5">
                    <Text class="text-xs text-ink-secondary">
                      FolderTrustStore 授权目录（projects[]）
                    </Text>
                    <View class="flex-row items-center gap-1.5">
                      <View class="flex-1">
                        <ToneInput
                          value={newProjectPath()}
                          placeholder="/Users/you/repo"
                          testID="bots-settings-project-input"
                          onChange={(v) => {
                            newProjectPath.set(v);
                            if (projectError()) projectError.set(null);
                          }}
                          onSubmit={handleAddLocalProject}
                        />
                      </View>
                      <ToneButton
                        size="sm"
                        variant="secondary"
                        label={newProjectAccess() === "edit" ? "可编辑" : "只读"}
                        testID="bots-settings-project-access"
                        onPress={() =>
                          newProjectAccess.update((m) => (m === "edit" ? "read_only" : "edit"))
                        }
                      />
                      <ToneButton
                        size="sm"
                        variant="secondary"
                        label="添加"
                        testID="bots-settings-project-add"
                        onPress={handleAddLocalProject}
                      />
                    </View>

                    <If when={Boolean(projectError())}>
                      <Text testID="bots-settings-project-error" class="text-xs text-destructive">
                        {projectError() ?? ""}
                      </Text>
                    </If>

                    <If when={projectsDraft().length > 0}>
                      <View class="gap-1.5">
                        <Each of={projectsDraft()} key={(p) => p.path}>
                          {(proj) => (
                            <View class="flex-row items-center justify-between gap-2 rounded-[8px] bg-tint-field px-2.5 py-1.5">
                              <Text class="text-xs text-foreground truncate flex-1">
                                {proj().path}
                              </Text>
                              <ToneButton
                                size="sm"
                                variant="ghost"
                                label={proj().access === "edit" ? "可编辑" : "只读"}
                                onPress={() => handleToggleProjectAccess(proj().path)}
                              />
                              <ToneButton
                                size="sm"
                                variant="ghost"
                                label="移除"
                                onPress={() => handleRemoveLocalProject(proj().path)}
                              />
                            </View>
                          )}
                        </Each>
                      </View>
                    </If>
                  </View>
                </View>

                <View class="gap-2">
                  <View class="flex-row items-center justify-between">
                    <Text class="text-xs font-medium text-ink-secondary">RBAC 能力权限矩阵（8 项）</Text>
                    <If when={props.bindingsLoading}>
                      <Text class="text-xs text-ink-tertiary">同步中…</Text>
                    </If>
                  </View>

                  <View class="gap-1.5">
                    <Each of={capRows()} key={(row) => row.pluginId}>
                      {(row) => (
                        <View
                          testID={`bots-cap-row-${row().pluginId}`}
                          class="flex-row items-center justify-between rounded-[10px] border border-border bg-background px-3 py-2.5 gap-2"
                        >
                          <View class="min-w-0 flex-1 gap-0.5">
                            <Text class="text-sm font-medium text-foreground truncate">
                              {row().label}
                            </Text>
                            <Text class="text-xs text-ink-tertiary truncate">{row().pluginId}</Text>
                          </View>

                          <View class="flex-row items-center gap-2 shrink-0">
                            <If when={row().enabled}>
                              <Button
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
                                  class={`text-[11px] font-medium ${
                                    row().hitlRequired ? "text-attention" : "text-ink-secondary"
                                  }`}
                                >
                                  {row().hitlRequired ? "需审批" : "免审批"}
                                </Text>
                              </Button>
                            </If>
                            <ToneSwitch
                              size="sm"
                              checked={row().enabled}
                              accessibilityLabel={`切换 ${row().label} 权限`}
                              testID={`bots-cap-${row().pluginId}`}
                              onChange={() => toggleCapEnabled(row().pluginId)}
                            />
                          </View>
                        </View>
                      )}
                    </Each>
                  </View>
                </View>
              </View>
            </If>
          </View>
        </If>

        <If when={props.mode === "triggers"}>
          <BotsTriggersSection
            bots={props.bots}
            selectedBot={props.selectedBot}
            triggers={props.triggers}
            runsByTriggerId={props.runsByTriggerId}
            loadingRunsId={props.loadingRunsId}
            runningTriggerId={props.runningTriggerId}
            saving={props.triggerSaving}
            onSelectBot={props.onSelectBot}
            onCreateTrigger={props.onCreateTrigger}
            onToggleTrigger={props.onToggleTrigger}
            onDeleteTrigger={props.onDeleteTrigger}
            onRunTrigger={props.onRunTrigger}
            onLoadRuns={props.onLoadTriggerRuns}
          />
        </If>

        <If when={props.mode === "tasks"}>
          <View testID="bots-tasks-drawer" class="gap-4">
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
              <Text class="text-[11px] text-ink-tertiary tabular-nums shrink-0">
                {`运行 ${summarizeWorkCapsule(props.tasks as BotTeamTaskWithWorkCapsule[], props.pendingApprovalCount ?? 0).runningCount} · 排队 ${summarizeWorkCapsule(props.tasks as BotTeamTaskWithWorkCapsule[], props.pendingApprovalCount ?? 0).queuedCount}`}
              </Text>
            </View>

            <View class="rounded-[12px] bg-tint-group p-3 gap-2.5">
              <Text class="text-xs font-medium text-ink-secondary">快速协作派活</Text>
              <If when={props.bots.length > 0}>
                <View class="flex-row flex-wrap gap-1.5">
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
              </If>
              <ToneInput
                value={taskTitle()}
                placeholder="输入要委派的任务目标…"
                testID="bots-task-title-input"
                onChange={(v) => taskTitle.set(v)}
                onSubmit={() => void handleCreateTask()}
              />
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

            <View class="gap-2">
              <Text class="text-xs font-medium text-ink-secondary">空间协作任务</Text>
              <If
                when={props.tasks.length > 0}
                else={
                  <ToneEmpty
                    title="暂无协作派活记录"
                    description="在上方输入任务目标并选择目标同事，即可委派协作任务。"
                  />
                }
              >
                <View class="gap-2">
                  <Each of={props.tasks as BotTeamTaskWithWorkCapsule[]} key={(task) => task.id}>
                    {(task) => (
                      <View
                        testID={`bots-task-item-${task().id}`}
                        class="rounded-[12px] bg-tint-group p-3 gap-1.5"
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
                          <Text class="text-xs text-ink-secondary truncate">
                            {`执行同事：${botNameById(task().to_bot_id)}`}
                          </Text>
                          <Text class="text-[11px] text-ink-tertiary tabular-nums">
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
                          <Text class="text-xs text-ink-secondary pt-1">{task().result_text ?? ""}</Text>
                        </If>
                      </View>
                    )}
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
