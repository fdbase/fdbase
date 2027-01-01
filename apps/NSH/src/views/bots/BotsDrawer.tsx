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
  EngineIcon,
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
  type BotHarnessStatus,
  type BotSummaryWithHarness,
  buildCapabilityDraft,
  type CapabilityDraftRow,
  formatHarnessEngineLabel,
  formatLocalHarnessBadge,
  formatLocalHarnessLabel,
  formatShortTime,
  HARNESS_ENGINES,
  type HarnessEngineOption,
  LOCAL_HARNESS_KINDS,
  type LocalHarnessBinding,
  localHarnessEngineIconId,
  type LocalHarnessKind,
  normalizeHarnessEngine,
  normalizeLocalHarnessBinding,
  serializeLocalHarnessBinding,
  taskStatusLabel,
  taskStatusTone,
  toBindingInputs,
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
  onChangeMode: (mode: BotsDrawerTab) => void;
  onSelectBot: (botId: string) => void;
  onSaveBotAndBindings: (
    botId: string,
    patch: UpdateBotRequest,
    bindings: BotPluginBindingInput[],
    localHarnessBinding: LocalHarnessBinding | null,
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
  bots: BotSummaryWithHarness[];
  selectedBot: BotSummaryWithHarness | null;
  harnessStatus: BotHarnessStatus | null;
  harnessStatusLoading: boolean;
  bindings: BotPluginBinding[];
  bindingsLoading: boolean;
  tasks: BotTeamTask[];
  triggers: BotTriggerDto[];
  runsByTriggerId: Record<string, BotTriggerRunDto[]>;
  loadingRunsId: string | null;
  runningTriggerId: string | null;
  triggerSaving: boolean;
  activeThreadId: string | null;
  onChangeMode: (mode: BotsDrawerTab) => void;
  onSelectBot: (botId: string) => void;
  onSaveBotAndBindings: (
    botId: string,
    patch: UpdateBotRequest,
    bindings: BotPluginBindingInput[],
    localHarnessBinding: LocalHarnessBinding | null,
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
  const initialBinding = normalizeLocalHarnessBinding(
    props.harnessStatus?.local_harness_binding ?? props.selectedBot?.local_harness_binding,
  );
  const enabledDraft = signal(props.selectedBot?.enabled ?? true);
  const engineDraft = signal<HarnessEngineOption>(
    normalizeHarnessEngine(props.selectedBot?.harness_engine),
  );
  const localBindingEnabled = signal(Boolean(initialBinding));
  const localHarnessKind = signal<LocalHarnessKind>(initialBinding?.harness ?? "zeroclaw");
  const computeNodeId = signal(initialBinding?.compute_node_id ?? "");
  const workspaceDir = signal(initialBinding?.workspace_dir ?? "");
  const fallbackToCloud = signal(initialBinding?.fallback_to_cloud ?? true);
  const capRows = signal<CapabilityDraftRow[]>(buildCapabilityDraft(props.bindings));
  const saving = signal(false);

  const taskTargetBotId = signal<string>(props.selectedBot?.id ?? props.bots[0]?.id ?? "");
  const taskTitle = signal("");
  const delegating = signal(false);

  effect(() => {
    const bot = props.selectedBot;
    const status = props.harnessStatus;
    if (bot) {
      const nextEnabled = bot.enabled;
      const nextEngine = normalizeHarnessEngine(bot.harness_engine);
      const botId = bot.id;
      const nextBinding = normalizeLocalHarnessBinding(
        status?.bot_id === bot.id
          ? status.local_harness_binding
          : bot.local_harness_binding,
      );
      queueMicrotask(() => {
        enabledDraft.set(nextEnabled);
        engineDraft.set(nextEngine);
        localBindingEnabled.set(Boolean(nextBinding));
        localHarnessKind.set(nextBinding?.harness ?? "zeroclaw");
        computeNodeId.set(nextBinding?.compute_node_id ?? "");
        workspaceDir.set(nextBinding?.workspace_dir ?? "");
        fallbackToCloud.set(nextBinding?.fallback_to_cloud ?? true);
        if (!taskTargetBotId()) {
          taskTargetBotId.set(botId);
        }
      });
    }
  });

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
    saving.set(true);
    try {
      const localBinding = serializeLocalHarnessBinding({
        enabled: localBindingEnabled(),
        harness: localHarnessKind(),
        computeNodeId: computeNodeId(),
        workspaceDir: workspaceDir(),
        fallbackToCloud: fallbackToCloud(),
      });
      await props.onSaveBotAndBindings(
        bot.id,
        {
          enabled: enabledDraft(),
          harness_engine: engineDraft(),
        },
        toBindingInputs(capRows()),
        localBinding,
      );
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

                {/* Local Compute-Node Harness Routing Binding Section */}
                <View
                  testID="bots-drawer-local-harness-section"
                  class="gap-3 rounded-[12px] border border-border bg-tint-group p-3"
                >
                  <View class="flex-row items-center justify-between gap-2">
                    <Text class="text-xs font-medium text-foreground">本机算力执行器绑定</Text>
                    <If
                      when={Boolean(
                        formatLocalHarnessBadge(
                          props.selectedBot?.local_harness_binding,
                          props.harnessStatus,
                        ),
                      )}
                      else={
                        <If when={props.harnessStatusLoading}>
                          <Text class="text-[11px] text-ink-tertiary">检测节点中…</Text>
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
                      label="指定本机 Harness"
                      testID="bots-drawer-routing-local"
                      onPress={() => localBindingEnabled.set(true)}
                    />
                  </View>

                  <If when={localBindingEnabled()}>
                    <View testID="bots-drawer-local-harness-fields" class="gap-2.5">
                      <View class="gap-1.5">
                        <Text class="text-xs font-medium text-ink-secondary">
                          本机执行器（内置 ZeroClaw 置顶）
                        </Text>
                        <View class="flex-row flex-wrap items-center gap-1.5">
                          <Each of={LOCAL_HARNESS_KINDS} key={(k) => k}>
                            {(kind) => {
                              const active = () => localHarnessKind() === kind();
                              return (
                                <Button
                                  selected={active()}
                                  testID={`bots-drawer-local-harness-${kind()}`}
                                  style={MOTION.press}
                                  onPress={() => localHarnessKind.set(kind())}
                                  class={`flex-row items-center gap-1.5 rounded-[8px] border px-2.5 py-1.5 active:scale-[0.98] ${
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
                                </Button>
                              );
                            }}
                          </Each>
                        </View>
                      </View>

                      <ToneInput
                        label="目标计算节点 ID"
                        value={computeNodeId()}
                        placeholder="例如：desktop-mac-studio（留空则执行时指定）"
                        testID="bots-drawer-local-node-input"
                        onChange={(v) => computeNodeId.set(v)}
                      />

                      <ToneInput
                        label="工作区目录"
                        value={workspaceDir()}
                        placeholder="例如：services/api（须位于节点已授权根目录内）"
                        testID="bots-drawer-local-workdir-input"
                        onChange={(v) => workspaceDir.set(v)}
                      />

                      <View class="flex-row items-center justify-between gap-2">
                        <View class="gap-0.5 flex-1 pr-2">
                          <Text class="text-xs font-medium text-foreground">
                            节点离线时自动回退云端
                          </Text>
                          <Text class="text-[11px] text-ink-tertiary">
                            关闭后，节点离线将暂停执行以避免静默降级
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
                        <View class="rounded-[8px] bg-background border border-border px-2.5 py-1.5">
                          <Text class="text-[11px] text-ink-secondary">
                            {props.harnessStatus?.status_message ?? ""}
                          </Text>
                        </View>
                      </If>
                    </View>
                  </If>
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
            <View class="rounded-[12px] border border-border bg-tint-group p-3 gap-2.5">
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
                  <Each of={props.tasks} key={(task) => task.id}>
                    {(task) => (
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
                          <Text class="text-xs text-ink-secondary truncate">
                            {`执行同事：${botNameById(task().to_bot_id)}`}
                          </Text>
                          <Text class="text-[11px] text-ink-tertiary tabular-nums">
                            {formatShortTime(task().updated_at)}
                          </Text>
                        </View>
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
