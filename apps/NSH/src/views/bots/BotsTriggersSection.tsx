/**
 * BotsTriggersSection — Thin NSH panel for autonomous duty triggers (`core.bots`).
 * Adheres strictly to NSH v0.12 rules: PascalCase tags, `<Text>` wrapping, zero props destructuring,
 * independent `signal("")` per controlled `ToneInput` (with CJK IME composition guard),
 * `<If when={...}>` conditional mounting, Tone UI 90/9/1, and Three Dots discipline.
 */
import { computed, type JSX, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import type {
  BotSummary,
  BotTriggerDto,
  BotTriggerEventType,
  BotTriggerKind,
  BotTriggerRunDto,
  CreateBotTriggerRequest,
  RunBotTriggerResponse,
} from "../../lib/types";
import {
  MOTION,
  ToneButton,
  ToneEmpty,
  ToneIcon,
  ToneInput,
  ToneSwitch,
} from "../../ui";
import {
  BOT_TRIGGER_EVENT_LABELS,
  BOT_TRIGGER_EVENT_OPTIONS,
  BOT_TRIGGER_KIND_OPTIONS,
  BOT_TRIGGER_PRESETS,
  type BotTriggerPreset,
  type BotTriggerWithSop,
  formatTriggerDateTime,
  summarizeTriggerSopGraph,
  triggerKindLabel,
  triggerSourceLabel,
  triggerStatusDotClass,
  triggerStatusLabel,
  validateCronExpr,
} from "./botsData";

export interface BotsTriggersSectionProps {
  bots: BotSummary[];
  selectedBot: BotSummary | null;
  triggers: BotTriggerDto[];
  runsByTriggerId: Record<string, BotTriggerRunDto[]>;
  loadingRunsId: string | null;
  runningTriggerId: string | null;
  saving: boolean;
  onSelectBot: (botId: string) => void;
  onCreateTrigger: (botId: string, req: CreateBotTriggerRequest) => Promise<boolean>;
  onToggleTrigger: (triggerId: string, enabled: boolean) => Promise<void>;
  onDeleteTrigger: (triggerId: string) => Promise<void>;
  onRunTrigger: (triggerId: string) => Promise<RunBotTriggerResponse | null>;
  onLoadRuns: (triggerId: string) => Promise<void>;
}

const TIMEZONE_OPTIONS: readonly string[] = [
  "Asia/Shanghai",
  "UTC",
  "America/Los_Angeles",
  "America/New_York",
  "Asia/Tokyo",
];

interface DisplayRunRow {
  key: string;
  status: string;
  text: string;
  startedAt: string;
}

function foldRunsForDisplay(
  triggerName: string,
  runs: readonly BotTriggerRunDto[],
): DisplayRunRow[] {
  const out: DisplayRunRow[] = [];
  let i = 0;
  while (i < runs.length) {
    if (runs[i].status === "passed") {
      const start = i;
      while (i < runs.length && runs[i].status === "passed") i += 1;
      const count = i - start;
      if (count >= 2) {
        out.push({
          key: `pass-${runs[start].id}-${count}`,
          status: "succeeded",
          text: `值班巡检 · ${triggerName}（${count} 次无异常）`,
          startedAt: runs[start].started_at,
        });
      } else {
        const r = runs[start];
        out.push({
          key: r.id,
          status: "succeeded",
          text: r.summary || "无异常静默跳过",
          startedAt: r.started_at,
        });
      }
    } else {
      const r = runs[i];
      out.push({
        key: r.id,
        status: r.status === "setup_wait" ? "failed" : r.status,
        text: `${r.error_message || r.summary || triggerSourceLabel(r.trigger_source)}${r.acted ? " · 已执行操作" : ""}`,
        startedAt: r.started_at,
      });
      i += 1;
    }
  }
  return out;
}

export function BotsTriggersSection(props: BotsTriggersSectionProps): JSX.Element {
  const formOpen = signal(false);
  const expandedRunsId = signal<string | null>(null);
  const feedbackById = signal<Record<string, string>>({});

  // Controlled form inputs: one independent signal per field (NSH v0.12)
  const activePresetId = signal("");
  const nameInput = signal("");
  const kindInput = signal<BotTriggerKind>("cron");
  const cronInput = signal("0 9 * * *");
  const timeZoneInput = signal("Asia/Shanghai");
  const eventInput = signal<BotTriggerEventType>("file.ingested");
  const promptInput = signal("");
  const requireHitlInput = signal(false);
  const quietPassInput = signal(true);

  const botTriggers = computed<BotTriggerDto[]>(() => {
    const bot = props.selectedBot;
    if (!bot) return [];
    return props.triggers.filter((tr) => tr.bot_id === bot.id);
  });

  const cronValidation = computed(() =>
    kindInput() === "cron" ? validateCronExpr(cronInput()) : { valid: true as const },
  );

  const canSubmit = computed<boolean>(
    () =>
      Boolean(props.selectedBot) &&
      nameInput().trim().length > 0 &&
      promptInput().trim().length > 0 &&
      cronValidation().valid &&
      !props.saving,
  );

  const resetForm = () => {
    activePresetId.set("");
    nameInput.set("");
    kindInput.set("cron");
    cronInput.set("0 9 * * *");
    timeZoneInput.set("Asia/Shanghai");
    eventInput.set("file.ingested");
    promptInput.set("");
    requireHitlInput.set(false);
    quietPassInput.set(true);
  };

  const applyPreset = (preset: BotTriggerPreset) => {
    activePresetId.set(preset.id);
    nameInput.set(preset.name);
    kindInput.set(preset.kind);
    if (preset.kind === "cron") cronInput.set(preset.cronExpr);
    if (preset.eventType) eventInput.set(preset.eventType);
    promptInput.set(preset.promptTemplate);
  };

  const handleSubmitCreate = async () => {
    const bot = props.selectedBot;
    if (!bot || !canSubmit()) return;
    const kind = kindInput();
    const ok = await props.onCreateTrigger(bot.id, {
      name: nameInput().trim(),
      kind,
      cron_expr: kind === "cron" ? cronInput().trim() : null,
      event_type: kind === "event" ? eventInput() : null,
      prompt_template: promptInput().trim(),
      enabled: true,
      require_hitl: requireHitlInput(),
      time_zone: timeZoneInput(),
      quiet_pass_enabled: quietPassInput(),
    });
    if (ok) {
      resetForm();
      formOpen.set(false);
    }
  };

  const handleToggleRuns = (triggerId: string) => {
    if (expandedRunsId() === triggerId) {
      expandedRunsId.set(null);
      return;
    }
    expandedRunsId.set(triggerId);
    void props.onLoadRuns(triggerId);
  };

  const handleRun = async (triggerId: string) => {
    const res = await props.onRunTrigger(triggerId);
    if (!res) return;
    const msg =
      res.run.status === "passed"
        ? "巡检无异常，已静默完成"
        : res.posted_messages.length > 0
          ? "已试跑并同步至对话流"
          : res.run.status === "failed" || res.run.status === "setup_wait"
            ? "试跑失败，请展开查看原因"
            : "已试跑完成";
    feedbackById.update((prev) => ({ ...prev, [triggerId]: msg }));
    expandedRunsId.set(triggerId);
  };

  const scheduleSummary = (trig: BotTriggerDto): string => {
    if (trig.schedule_summary && trig.schedule_summary.trim().length > 0) {
      return trig.schedule_summary;
    }
    if (trig.kind === "cron") return trig.cron_expr || "未设置 Cron";
    if (trig.kind === "event" && trig.event_type) {
      return BOT_TRIGGER_EVENT_LABELS[trig.event_type] ?? trig.event_type;
    }
    return "手动点击试跑";
  };

  return (
    <View testID="bots-triggers-drawer" class="gap-4">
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
                  testID={`bots-triggers-pick-${bot().id}`}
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
            title="未选择 AI 同事"
            description="暂无可配置值班的同事，请先在左侧名册选择或创建 AI 同事。"
          />
        }
      >
        <View class="gap-3">
          <View class="flex-row items-center justify-between">
            <Text class="text-xs font-medium text-ink-secondary">值班触发器</Text>
            <ToneButton
              size="sm"
              variant="secondary"
              label={formOpen() ? "收起表单" : "+ 新建触发器"}
              testID="bots-trigger-new-btn"
              onPress={() => formOpen.update((v) => !v)}
            />
          </View>

          <If when={formOpen()}>
            <View
              testID="bots-trigger-create-form"
              class="rounded-[12px] border border-border bg-tint-group p-3 gap-3"
            >
              <View class="gap-1.5">
                <Text class="text-xs font-medium text-ink-secondary">一键预设</Text>
                <View class="flex-row flex-wrap gap-1.5">
                  <Each of={BOT_TRIGGER_PRESETS} key={(p) => p.id}>
                    {(preset) => (
                      <ToneButton
                        size="sm"
                        variant="secondary"
                        selected={activePresetId() === preset().id}
                        label={preset().label}
                        testID={`bots-trigger-preset-${preset().id}`}
                        onPress={() => applyPreset(preset())}
                      />
                    )}
                  </Each>
                </View>
              </View>

              <ToneInput
                label="触发器名称"
                value={nameInput()}
                placeholder="例如：每日早报、新文件自动整理"
                testID="bots-trigger-name-input"
                onChange={(v) => nameInput.set(v)}
                onSubmit={() => void handleSubmitCreate()}
              />

              <View class="gap-1.5">
                <Text class="text-xs font-medium text-ink-secondary">触发方式</Text>
                <View class="flex-row items-center gap-1.5">
                  <Each of={BOT_TRIGGER_KIND_OPTIONS} key={(k) => k}>
                    {(kindOpt) => (
                      <ToneButton
                        size="sm"
                        variant="secondary"
                        selected={kindInput() === kindOpt()}
                        label={
                          kindOpt() === "cron"
                            ? "定时巡检"
                            : kindOpt() === "event"
                              ? "事件触发"
                              : "手动触发"
                        }
                        testID={`bots-trigger-kind-${kindOpt()}`}
                        onPress={() => kindInput.set(kindOpt())}
                      />
                    )}
                  </Each>
                </View>
              </View>

              <If when={kindInput() === "cron"}>
                <View class="gap-2">
                  <ToneInput
                    label="Cron 表达式（分 时 日 月 周）"
                    value={cronInput()}
                    placeholder="0 9 * * *"
                    error={cronValidation().valid ? null : (cronValidation().reason ?? null)}
                    testID="bots-trigger-cron-input"
                    onChange={(v) => cronInput.set(v)}
                    onSubmit={() => void handleSubmitCreate()}
                  />
                  <View class="gap-1.5">
                    <Text class="text-xs font-medium text-ink-secondary">执行时区（IANA）</Text>
                    <View class="flex-row flex-wrap gap-1.5">
                      <Each of={[...TIMEZONE_OPTIONS]} key={(tz) => tz}>
                        {(tz) => (
                          <ToneButton
                            size="sm"
                            variant="secondary"
                            selected={timeZoneInput() === tz()}
                            label={tz()}
                            testID={`bots-trigger-tz-${tz()}`}
                            onPress={() => timeZoneInput.set(tz())}
                          />
                        )}
                      </Each>
                    </View>
                  </View>
                </View>
              </If>

              <If when={kindInput() === "event"}>
                <View class="gap-1.5">
                  <Text class="text-xs font-medium text-ink-secondary">订阅事件</Text>
                  <View class="flex-row flex-wrap gap-1.5">
                    <Each of={BOT_TRIGGER_EVENT_OPTIONS} key={(ev) => ev}>
                      {(ev) => (
                        <ToneButton
                          size="sm"
                          variant="secondary"
                          selected={eventInput() === ev()}
                          label={BOT_TRIGGER_EVENT_LABELS[ev()]}
                          testID={`bots-trigger-event-${ev()}`}
                          onPress={() => eventInput.set(ev())}
                        />
                      )}
                    </Each>
                  </View>
                </View>
              </If>

              <ToneInput
                label="执行指令模板"
                value={promptInput()}
                multiline={true}
                placeholder="触发时交给 AI 同事执行的任务指令…"
                testID="bots-trigger-prompt-input"
                onChange={(v) => promptInput.set(v)}
              />

              <View class="flex-row items-center justify-between pt-0.5">
                <Text class="text-xs font-medium text-ink-secondary">执行前需人工审批</Text>
                <ToneSwitch
                  size="sm"
                  checked={requireHitlInput()}
                  accessibilityLabel="执行前需人工审批"
                  testID="bots-trigger-hitl-switch"
                  onChange={(next) => requireHitlInput.set(next)}
                />
              </View>

              <View class="flex-row items-center justify-between pt-0.5">
                <Text class="text-xs font-medium text-ink-secondary">无异常 (pass) 静默完成</Text>
                <ToneSwitch
                  size="sm"
                  checked={quietPassInput()}
                  accessibilityLabel="无异常 (pass) 静默完成"
                  testID="bots-trigger-quiet-pass-switch"
                  onChange={(next) => quietPassInput.set(next)}
                />
              </View>

              <View class="flex-row items-center justify-end gap-2 pt-1">
                <ToneButton
                  size="sm"
                  variant="ghost"
                  label="取消"
                  testID="bots-trigger-create-cancel"
                  onPress={() => formOpen.set(false)}
                />
                <ToneButton
                  size="sm"
                  variant="primary"
                  label="创建触发器"
                  busy={props.saving}
                  disabled={!canSubmit()}
                  testID="bots-trigger-create-submit"
                  onPress={() => void handleSubmitCreate()}
                />
              </View>
            </View>
          </If>

          <If
            when={botTriggers().length > 0}
            else={
              <ToneEmpty
                title="尚未配置值班触发器"
                description={`点击上方「+ 新建触发器」或选择预设，即可让 ${props.selectedBot!.name} 自动值班。`}
              />
            }
          >
            <View class="gap-2.5">
              <Each of={botTriggers()} key={(tr) => tr.id}>
                {(trig) => {
                  const isRunning = () => props.runningTriggerId === trig().id;
                  const isExpanded = () => expandedRunsId() === trig().id;
                  const displayRuns = () =>
                    foldRunsForDisplay(trig().name, props.runsByTriggerId[trig().id] ?? []);
                  const isLoadingRuns = () => props.loadingRunsId === trig().id;
                  const feedback = () => feedbackById()[trig().id] ?? "";
                  const sopSummary = () =>
                    summarizeTriggerSopGraph((trig() as BotTriggerWithSop).sop_graph_json);
                  const isSetupWait = () =>
                    trig().last_status === "setup_wait" || Boolean(trig().setup_wait_reason);
                  const needsManualRetry = () =>
                    trig().last_status === "failed" && !trig().retry_not_before;
                  const dotStatus = () =>
                    trig().last_status === "setup_wait"
                      ? "failed"
                      : trig().last_status === "passed"
                        ? "succeeded"
                        : trig().last_status;
                  return (
                    <View
                      testID={`bots-trigger-card-${trig().id}`}
                      class="rounded-[12px] border border-border bg-background p-3 gap-2"
                    >
                      <View class="flex-row items-center justify-between gap-2">
                        <View class="flex-row items-center gap-2 min-w-0 flex-1">
                          <View
                            testID={`bots-trigger-dot-${trig().id}`}
                            accessibilityLabel={triggerStatusLabel(dotStatus())}
                            class={`h-2 w-2 rounded-full shrink-0 ${triggerStatusDotClass(dotStatus())}`}
                          />
                          <Text class="text-sm font-medium text-foreground truncate flex-1">
                            {trig().name}
                          </Text>
                        </View>
                        <ToneSwitch
                          size="sm"
                          checked={trig().enabled}
                          accessibilityLabel={`启用或停用触发器 ${trig().name}`}
                          testID={`bots-trigger-toggle-${trig().id}`}
                          onChange={(checked) => void props.onToggleTrigger(trig().id, checked)}
                        />
                      </View>

                      <View class="flex-row items-center gap-2">
                        <Text class="text-xs font-medium text-ink-secondary shrink-0">
                          {triggerKindLabel(trig().kind)}
                        </Text>
                        <Text class="text-xs text-ink-tertiary truncate flex-1">
                          {scheduleSummary(trig())}
                        </Text>
                      </View>

                      <If when={isSetupWait()}>
                        <Text class="text-xs text-destructive">
                          {trig().setup_wait_reason ||
                            "触发器已因鉴权失效暂停，修复凭据后可点击人工重试恢复。"}
                        </Text>
                      </If>

                      <If when={Boolean(sopSummary())}>
                        <View
                          testID={`bots-trigger-sop-${trig().id}`}
                          class="flex-row items-center gap-1.5"
                        >
                          <Text class="text-[11px] font-medium text-ink-secondary shrink-0 tabular-nums">
                            {sopSummary()?.badgeLabel ?? ""}
                          </Text>
                          <Text class="text-[11px] text-ink-tertiary truncate flex-1">
                            {sopSummary()?.detailText ?? ""}
                          </Text>
                        </View>
                      </If>

                      <View class="flex-row items-center gap-3">
                        <Text class="text-[11px] text-ink-tertiary tabular-nums">
                          {`上次：${formatTriggerDateTime(trig().last_run_at)}`}
                        </Text>
                        <If when={Boolean(trig().retry_not_before)}>
                          <Text class="text-[11px] text-ink-tertiary tabular-nums">
                            {`自动重试：${formatTriggerDateTime(trig().retry_not_before)}`}
                          </Text>
                        </If>
                        <If
                          when={
                            !trig().retry_not_before &&
                            trig().kind === "cron" &&
                            Boolean(trig().next_run_at)
                          }
                        >
                          <Text class="text-[11px] text-ink-tertiary tabular-nums">
                            {`下次：${formatTriggerDateTime(trig().next_run_at)}`}
                          </Text>
                        </If>
                      </View>

                      <If when={feedback().length > 0}>
                        <Text class="text-xs text-added">{feedback()}</Text>
                      </If>

                      <View class="flex-row items-center justify-between gap-2 pt-0.5">
                        <View class="flex-row items-center gap-1.5">
                          <ToneButton
                            size="sm"
                            variant="secondary"
                            label={
                              isRunning()
                                ? "试跑中…"
                                : isSetupWait() || needsManualRetry()
                                  ? "人工重试"
                                  : "立即试跑"
                            }
                            busy={isRunning()}
                            disabled={isRunning() || props.saving}
                            testID={`bots-trigger-run-${trig().id}`}
                            onPress={() => void handleRun(trig().id)}
                          />
                          <Button
                            testID={`bots-trigger-runs-toggle-${trig().id}`}
                            style={MOTION.hover}
                            onPress={() => handleToggleRuns(trig().id)}
                            class="flex-row items-center gap-1 rounded-[8px] px-2 py-1 hover:bg-tint-field"
                          >
                            <Text class="text-xs text-ink-secondary">最近记录</Text>
                            <ToneIcon
                              name={isExpanded() ? "chevron-down" : "chevron-right"}
                              size={12}
                              class="tint-ink-tertiary"
                            />
                          </Button>
                        </View>

                        <ToneButton
                          size="sm"
                          variant="ghost"
                          label="删除"
                          disabled={props.saving}
                          testID={`bots-trigger-delete-${trig().id}`}
                          onPress={() => void props.onDeleteTrigger(trig().id)}
                        />
                      </View>

                      <If when={isExpanded()}>
                        <View
                          testID={`bots-trigger-runs-${trig().id}`}
                          class="rounded-[10px] bg-tint-group p-2.5 gap-1.5"
                        >
                          <If
                            when={!isLoadingRuns()}
                            else={
                              <Text class="text-xs text-ink-tertiary">正在加载运行记录…</Text>
                            }
                          >
                            <If
                              when={displayRuns().length > 0}
                              else={<Text class="text-xs text-ink-tertiary">暂无运行记录</Text>}
                            >
                              <Each of={displayRuns()} key={(r) => r.key}>
                                {(row) => (
                                  <View
                                    testID={`bots-trigger-run-row-${row().key}`}
                                    class="flex-row items-center justify-between gap-2 py-0.5"
                                  >
                                    <View class="flex-row items-center gap-1.5 min-w-0 flex-1">
                                      <View
                                        accessibilityLabel={triggerStatusLabel(row().status)}
                                        class={`h-1.5 w-1.5 rounded-full shrink-0 ${triggerStatusDotClass(row().status)}`}
                                      />
                                      <Text class="text-xs text-foreground truncate flex-1">
                                        {row().text}
                                      </Text>
                                    </View>
                                    <Text class="text-[11px] text-ink-tertiary tabular-nums shrink-0">
                                      {formatTriggerDateTime(row().startedAt)}
                                    </Text>
                                  </View>
                                )}
                              </Each>
                            </If>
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
    </View>
  );
}
