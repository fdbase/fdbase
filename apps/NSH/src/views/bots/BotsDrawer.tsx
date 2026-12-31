/**
 * BotsDrawer — Right `ToneSheet` drawer (collapsed by default) with two focused modes:
 * - `"settings"`: bot enable toggle, `harness_engine` selector, and 8-capability RBAC matrix (`PUT /bindings`)
 * - `"tasks"`: collaborative `team-tasks` list + quick delegation form
 */
import { effect, type JSX, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import type {
  BotPluginBinding,
  BotPluginBindingInput,
  BotSummary,
  BotTeamTask,
  UpdateBotRequest,
} from "../../lib/types";
import {
  MOTION,
  ToneBadge,
  ToneButton,
  ToneEmpty,
  ToneInput,
  ToneSheet,
  ToneSwitch,
} from "../../ui";
import {
  buildCapabilityDraft,
  type CapabilityDraftRow,
  formatShortTime,
  HARNESS_ENGINES,
  type HarnessEngineOption,
  taskStatusTone,
  toBindingInputs,
} from "./botsData";

export type BotsDrawerMode = "settings" | "tasks" | null;

export interface BotsDrawerProps {
  mode: BotsDrawerMode;
  bots: BotSummary[];
  selectedBot: BotSummary | null;
  bindings: BotPluginBinding[];
  bindingsLoading: boolean;
  tasks: BotTeamTask[];
  activeThreadId: string | null;
  onSelectBot: (botId: string) => void;
  onSaveBotAndBindings: (
    botId: string,
    patch: UpdateBotRequest,
    bindings: BotPluginBindingInput[],
  ) => Promise<void>;
  onCreateTeamTask: (toBotId: string, title: string, threadId?: string | null) => Promise<void>;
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
        activeThreadId={props.activeThreadId}
        onSelectBot={props.onSelectBot}
        onSaveBotAndBindings={props.onSaveBotAndBindings}
        onCreateTeamTask={props.onCreateTeamTask}
        onClose={props.onClose}
      />
    </If>
  );
}

interface BotsDrawerInnerProps {
  mode: "settings" | "tasks";
  bots: BotSummary[];
  selectedBot: BotSummary | null;
  bindings: BotPluginBinding[];
  bindingsLoading: boolean;
  tasks: BotTeamTask[];
  activeThreadId: string | null;
  onSelectBot: (botId: string) => void;
  onSaveBotAndBindings: (
    botId: string,
    patch: UpdateBotRequest,
    bindings: BotPluginBindingInput[],
  ) => Promise<void>;
  onCreateTeamTask: (toBotId: string, title: string, threadId?: string | null) => Promise<void>;
  onClose: () => void;
}

function BotsDrawerInner(props: BotsDrawerInnerProps): JSX.Element {
  const enabledDraft = signal(props.selectedBot?.enabled ?? true);
  const engineDraft = signal<HarnessEngineOption>(
    (HARNESS_ENGINES.includes((props.selectedBot?.harness_engine ?? "builtin") as HarnessEngineOption)
      ? props.selectedBot?.harness_engine
      : "builtin") as HarnessEngineOption,
  );
  const capRows = signal<CapabilityDraftRow[]>(buildCapabilityDraft(props.bindings));
  const saving = signal(false);

  const taskTargetBotId = signal<string>(props.selectedBot?.id ?? props.bots[0]?.id ?? "");
  const taskTitle = signal("");
  const delegating = signal(false);

  effect(() => {
    const bot = props.selectedBot;
    if (bot) {
      const nextEnabled = bot.enabled;
      const nextEngine = HARNESS_ENGINES.includes(bot.harness_engine as HarnessEngineOption)
        ? (bot.harness_engine as HarnessEngineOption)
        : "builtin";
      const botId = bot.id;
      queueMicrotask(() => {
        enabledDraft.set(nextEnabled);
        engineDraft.set(nextEngine);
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
      await props.onSaveBotAndBindings(
        bot.id,
        {
          enabled: enabledDraft(),
          harness_engine: engineDraft(),
        },
        toBindingInputs(capRows()),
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

  return (
    <ToneSheet
      open={true}
      title={props.mode === "settings" ? "同事设定与权限" : "协作派活"}
      subtitle={
        props.mode === "settings"
          ? props.selectedBot
            ? `${props.selectedBot.name} · @${props.selectedBot.slug}`
            : "选择一位 AI 同事配置引擎与能力矩阵"
          : `共 ${props.tasks.length} 项协作任务`
      }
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
                <Text class="text-xs font-medium text-ink-secondary">执行引擎 (harness_engine)</Text>
                <View class="flex-row items-center gap-1.5">
                  <Each of={HARNESS_ENGINES} key={(eng) => eng}>
                    {(eng) => (
                      <ToneButton
                        size="sm"
                        variant="secondary"
                        selected={engineDraft() === eng()}
                        label={eng()}
                        testID={`bots-engine-${eng()}`}
                        onPress={() => engineDraft.set(eng())}
                      />
                    )}
                  </Each>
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
                        <ToneBadge label={task().status} tone={taskStatusTone(task().status)} />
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
    </ToneSheet>
  );
}
