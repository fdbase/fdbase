/**
 * BotsTriggersSection — Autonomous duty triggers panel (`core.bots`).
 * Supports dual-mode Cron builder (cadence presets + 5-field expression) with humanized preview
 * & next-3 local run timestamps, event templates with `{{input_context}}` pill, target room
 * selection, full edit mode, embedded `SopGraphBuilder` with pre-submit validation, sandbox
 * run-with-context, structured run history (duration, error stack copy, message jump),
 * inline delete confirmation, and `ZC-32` Provider / Model / MCP Preflight guard.
 *
 * Aligns with `ZC-14` (zero `text-[11px]`, semantic radii, `resolveMotionStyle`),
 * NSH v0.12 rules, Tone UI 90/9/1, and Three Dots discipline.
 */
import { Clipboard, computed, type JSX, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import type {
  BotPluginBinding,
  BotSummary,
  BotThreadSummary,
  BotTriggerDto,
  BotTriggerEventType,
  BotTriggerKind,
  BotTriggerRunDto,
  GatewayModelItem,
  McpServerSummary,
  ProviderSummary,
  RunBotTriggerResponse,
} from "../../lib/types";
import {
  MOTION,
  resolveMotionStyle,
  ToneBadge,
  ToneButton,
  ToneEmpty,
  ToneIcon,
  ToneInput,
  ToneSegmented,
  type ToneSegmentedItem,
  ToneSwitch,
} from "../../ui";
import type {
  CreateBotTriggerFullRequest,
  UpdateBotTriggerFullRequest,
} from "./botsApiExt";
import {
  BOT_TRIGGER_EVENT_LABELS,
  BOT_TRIGGER_EVENT_OPTIONS,
  BOT_TRIGGER_KIND_OPTIONS,
  BOT_TRIGGER_PRESETS,
  type BotTriggerPreset,
  type BotTriggerWithSop,
  computeAllowedToolsForBindings,
  computeNextCronRuns,
  EVENT_TRIGGER_TEMPLATES,
  type EventTriggerTemplate,
  formatTriggerDateTime,
  humanizeCronExpr,
  summarizeTriggerSopGraph,
  triggerKindLabel,
  triggerSourceLabel,
  triggerStatusDotClass,
  triggerStatusLabel,
  validateCronExpr,
} from "./botsData";
import { evaluateBotTriggerPreflight } from "./botsHelpers";
import {
  buildDefaultSopDoc,
  parseSopJsonSafe,
  SopGraphBuilder,
  validateSopDoc,
} from "./SopGraphBuilder";

export interface BotsTriggersSectionProps {
  bots: BotSummary[];
  selectedBot: BotSummary | null;
  triggers: BotTriggerDto[];
  runsByTriggerId: Record<string, BotTriggerRunDto[]>;
  loadingRunsId: string | null;
  runningTriggerId: string | null;
  saving: boolean;
  threads?: BotThreadSummary[];
  bindings?: BotPluginBinding[];
  providers?: ProviderSummary[];
  providersLoaded?: boolean;
  gatewayModels?: GatewayModelItem[];
  mcpServers?: McpServerSummary[];
  onSelectBot: (botId: string) => void;
  onCreateTrigger: (botId: string, req: CreateBotTriggerFullRequest) => Promise<boolean>;
  onUpdateTrigger?: (triggerId: string, req: UpdateBotTriggerFullRequest) => Promise<void>;
  onToggleTrigger: (triggerId: string, enabled: boolean) => Promise<void>;
  onDeleteTrigger: (triggerId: string) => Promise<void>;
  onRunTrigger: (triggerId: string) => Promise<RunBotTriggerResponse | null>;
  onRunTriggerWithContext?: (triggerId: string, inputContext?: string) => Promise<void>;
  onLoadRuns: (triggerId: string) => Promise<void>;
  onJumpToMessage?: (threadId: string, messageId: string) => void;
  onOpenProviderSettings?: () => void;
  onOpenMcpSettings?: () => void;
}

type CronBuilderMode = "simple" | "advanced";
type CronCadence = "every_n_min" | "hourly" | "daily" | "weekdays" | "weekly";

const CRON_MODE_ITEMS: readonly ToneSegmentedItem<CronBuilderMode>[] = [
  { value: "simple", label: "周期微调", testID: "bots-trigger-cron-mode-simple" },
  { value: "advanced", label: "高级 Cron", testID: "bots-trigger-cron-mode-advanced" },
];

const CRON_CADENCE_OPTIONS: readonly { id: CronCadence; label: string }[] = [
  { id: "every_n_min", label: "每 N 分钟" },
  { id: "hourly", label: "每小时" },
  { id: "daily", label: "每天" },
  { id: "weekdays", label: "工作日" },
  { id: "weekly", label: "每周" },
];

const INTERVAL_MIN_OPTIONS: readonly number[] = [5, 10, 15, 30];
const HOUR_OPTIONS: readonly number[] = [8, 9, 10, 12, 14, 18, 21];
const MINUTE_OPTIONS: readonly number[] = [0, 15, 30, 45];
const WEEKDAY_OPTIONS: readonly { value: number; label: string }[] = [
  { value: 1, label: "周一" },
  { value: 2, label: "周二" },
  { value: 3, label: "周三" },
  { value: 4, label: "周四" },
  { value: 5, label: "周五" },
  { value: 6, label: "周六" },
  { value: 0, label: "周日" },
];

function buildCronFromSimple(
  cadence: CronCadence,
  intervalMin: number,
  hour: number,
  minute: number,
  weekday: number,
): string {
  switch (cadence) {
    case "every_n_min":
      return `*/${intervalMin} * * * *`;
    case "hourly":
      return `${minute} * * * *`;
    case "daily":
      return `${minute} ${hour} * * *`;
    case "weekdays":
      return `${minute} ${hour} * * 1-5`;
    case "weekly":
      return `${minute} ${hour} * * ${weekday}`;
  }
}

function formatRunDuration(startedAt?: string | null, finishedAt?: string | null): string {
  if (!startedAt || !finishedAt) return "";
  const startMs = Date.parse(startedAt);
  const endMs = Date.parse(finishedAt);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) return "";
  const diffMs = endMs - startMs;
  if (diffMs < 1000) return `${diffMs}ms`;
  const secs = diffMs / 1000;
  if (secs < 60) return `${secs.toFixed(1)}s`;
  const mins = Math.floor(secs / 60);
  const remSecs = Math.round(secs % 60);
  return `${mins}m ${remSecs}s`;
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
    // Keep UI feedback resilient in headless test runners without OS clipboard
  }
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
  run?: BotTriggerRunDto;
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
          run: r,
        });
      }
    } else {
      const r = runs[i];
      out.push({
        key: r.id,
        status: r.status === "setup_wait" ? "failed" : r.status,
        text: `${r.error_message || r.summary || triggerSourceLabel(r.trigger_source)}${r.acted ? " · 已执行操作" : ""}`,
        startedAt: r.started_at,
        run: r,
      });
      i += 1;
    }
  }
  return out;
}

export function BotsTriggersSection(props: BotsTriggersSectionProps): JSX.Element {
  const formOpen = signal(false);
  const editingTriggerId = signal<string | null>(null);
  const expandedRunsId = signal<string | null>(null);
  const expandedRunDetailId = signal<string | null>(null);
  const copiedErrorRunId = signal<string | null>(null);
  const confirmDeleteId = signal<string | null>(null);
  const sandboxTriggerId = signal<string | null>(null);
  const sandboxContextInput = signal("");
  const feedbackById = signal<Record<string, string>>({});
  const preflightBlockNotice = signal<string | null>(null);

  // Controlled form inputs: one independent signal per field (NSH v0.12)
  const activePresetId = signal("");
  const nameInput = signal("");
  const kindInput = signal<BotTriggerKind>("cron");
  const cronMode = signal<CronBuilderMode>("simple");
  const cronCadence = signal<CronCadence>("daily");
  const cronIntervalMin = signal(15);
  const cronHour = signal(9);
  const cronMinute = signal(0);
  const cronWeekday = signal(1);
  const cronInput = signal("0 9 * * *");
  const timeZoneInput = signal("Asia/Shanghai");
  const eventInput = signal<BotTriggerEventType>("file.ingested");
  const threadIdInput = signal<string>("");
  const promptInput = signal("");
  const requireHitlInput = signal(false);
  const quietPassInput = signal(true);
  const sopExpanded = signal(false);
  const sopJsonInput = signal("");
  const sopSubmitError = signal<string | null>(null);
  const showEventPayload = signal(false);

  const botTriggers = computed<BotTriggerDto[]>(() => {
    const bot = props.selectedBot;
    if (!bot) return [];
    return props.triggers.filter((tr) => tr.bot_id === bot.id);
  });

  const preflight = computed(() =>
    evaluateBotTriggerPreflight({
      providers: props.providers ?? [],
      providersLoaded: Boolean(props.providersLoaded),
      selectedBot: props.selectedBot,
      gatewayModels: props.gatewayModels ?? [],
      mcpServers: props.mcpServers ?? [],
      bindings: props.bindings ?? [],
    }),
  );

  const allowedTools = computed<string[]>(() =>
    computeAllowedToolsForBindings(props.bindings ?? []),
  );

  const cronValidation = computed(() =>
    kindInput() === "cron" ? validateCronExpr(cronInput()) : { valid: true as const },
  );

  const cronHumanized = computed<string>(() =>
    kindInput() === "cron" && cronValidation().valid
      ? humanizeCronExpr(cronInput(), "zh-CN")
      : "",
  );

  const nextCronRuns = computed<Date[]>(() =>
    kindInput() === "cron" && cronValidation().valid
      ? computeNextCronRuns(cronInput(), 3, new Date(), true)
      : [],
  );

  const activeEventTemplate = computed<EventTriggerTemplate | null>(
    () => EVENT_TRIGGER_TEMPLATES.find((t) => t.eventType === eventInput()) ?? null,
  );

  const canSubmit = computed<boolean>(
    () =>
      Boolean(props.selectedBot) &&
      !preflight().blocked &&
      nameInput().trim().length > 0 &&
      promptInput().trim().length > 0 &&
      cronValidation().valid &&
      !props.saving,
  );

  const resetForm = () => {
    editingTriggerId.set(null);
    activePresetId.set("");
    nameInput.set("");
    kindInput.set("cron");
    cronMode.set("simple");
    cronCadence.set("daily");
    cronIntervalMin.set(15);
    cronHour.set(9);
    cronMinute.set(0);
    cronWeekday.set(1);
    cronInput.set("0 9 * * *");
    timeZoneInput.set("Asia/Shanghai");
    eventInput.set("file.ingested");
    threadIdInput.set("");
    promptInput.set("");
    requireHitlInput.set(false);
    quietPassInput.set(true);
    sopExpanded.set(false);
    sopJsonInput.set("");
    sopSubmitError.set(null);
    showEventPayload.set(false);
  };

  const syncSimpleCron = (
    nextCadence = cronCadence(),
    nextInterval = cronIntervalMin(),
    nextHour = cronHour(),
    nextMinute = cronMinute(),
    nextWeekday = cronWeekday(),
  ) => {
    cronCadence.set(nextCadence);
    cronIntervalMin.set(nextInterval);
    cronHour.set(nextHour);
    cronMinute.set(nextMinute);
    cronWeekday.set(nextWeekday);
    cronInput.set(
      buildCronFromSimple(nextCadence, nextInterval, nextHour, nextMinute, nextWeekday),
    );
  };

  const applyPreset = (preset: BotTriggerPreset) => {
    activePresetId.set(preset.id);
    nameInput.set(preset.name);
    kindInput.set(preset.kind);
    if (preset.kind === "cron") {
      cronInput.set(preset.cronExpr);
      if (preset.cronExpr === "0 9 * * *") {
        cronCadence.set("daily");
        cronHour.set(9);
        cronMinute.set(0);
      } else if (preset.cronExpr === "0 * * * *") {
        cronCadence.set("hourly");
        cronMinute.set(0);
      }
    }
    if (preset.eventType) {
      eventInput.set(preset.eventType);
    }
    promptInput.set(preset.promptTemplate);
  };

  const openCreateForm = () => {
    if (formOpen() && !editingTriggerId()) {
      formOpen.set(false);
      return;
    }
    resetForm();
    formOpen.set(true);
  };

  const openEditForm = (trig: BotTriggerDto) => {
    const withSop = trig as BotTriggerWithSop;
    editingTriggerId.set(trig.id);
    activePresetId.set("");
    nameInput.set(trig.name);
    kindInput.set(trig.kind);
    cronMode.set("advanced");
    cronInput.set(trig.cron_expr || "0 9 * * *");
    timeZoneInput.set(trig.time_zone || "Asia/Shanghai");
    eventInput.set(trig.event_type ?? "file.ingested");
    threadIdInput.set(trig.thread_id ?? "");
    promptInput.set(trig.prompt_template);
    requireHitlInput.set(Boolean(trig.require_hitl));
    quietPassInput.set(trig.quiet_pass_enabled ?? true);
    sopSubmitError.set(null);

    if (withSop.sop_graph_json) {
      const raw =
        typeof withSop.sop_graph_json === "string"
          ? withSop.sop_graph_json
          : JSON.stringify(withSop.sop_graph_json, null, 2);
      sopJsonInput.set(raw);
      sopExpanded.set(true);
    } else {
      sopJsonInput.set("");
      sopExpanded.set(false);
    }
    formOpen.set(true);
  };

  const insertContextVariable = () => {
    const token = activeEventTemplate()?.variableToken ?? "{{input_context}}";
    const cur = promptInput();
    if (cur.includes(token)) return;
    const sep = cur.length === 0 || /\s$/.test(cur) ? "" : "\n";
    promptInput.set(`${cur}${sep}事件上下文：${token}`);
  };

  const toggleSopSection = () => {
    const next = !sopExpanded();
    sopExpanded.set(next);
    sopSubmitError.set(null);
    if (next && !sopJsonInput().trim()) {
      const starter = buildDefaultSopDoc(nameInput().trim() || undefined);
      sopJsonInput.set(JSON.stringify(starter, null, 2));
    }
  };

  const validateSopBeforeSubmit = (): {
    ok: boolean;
    sopPayload?: unknown;
  } => {
    const raw = sopJsonInput().trim();
    if (!sopExpanded() || !raw) {
      sopSubmitError.set(null);
      return { ok: true, sopPayload: undefined };
    }
    const parsed = parseSopJsonSafe(raw);
    if (!parsed.ok || !parsed.doc) {
      sopSubmitError.set(parsed.error ?? "SOP 流程 JSON 格式无效，请修正后再提交");
      return { ok: false };
    }
    const validation = validateSopDoc(
      parsed.doc,
      props.bindings ? allowedTools() : undefined,
    );
    if (!validation.valid) {
      const firstMsg = validation.issues[0]?.message ?? "SOP 流程校验未通过";
      sopSubmitError.set(
        `SOP 校验失败（共 ${validation.issues.length} 处）：${firstMsg}`,
      );
      return { ok: false };
    }
    sopSubmitError.set(null);
    return { ok: true, sopPayload: parsed.doc };
  };

  const handleSubmitForm = async () => {
    const bot = props.selectedBot;
    if (!bot) return;
    if (preflight().blocked) {
      preflightBlockNotice.set(preflight().blockingReason);
      return;
    }
    if (!canSubmit()) return;
    preflightBlockNotice.set(null);

    const sopCheck = validateSopBeforeSubmit();
    if (!sopCheck.ok) return;

    const kind = kindInput();
    const targetThreadId = threadIdInput().trim() || null;
    const editId = editingTriggerId();

    if (editId && props.onUpdateTrigger) {
      await props.onUpdateTrigger(editId, {
        name: nameInput().trim(),
        cron_expr: kind === "cron" ? cronInput().trim() : null,
        event_type: kind === "event" ? eventInput() : null,
        thread_id: targetThreadId,
        prompt_template: promptInput().trim(),
        require_hitl: requireHitlInput(),
        time_zone: timeZoneInput(),
        quiet_pass_enabled: quietPassInput(),
        ...(sopCheck.sopPayload !== undefined
          ? { sop_graph_json: sopCheck.sopPayload }
          : { sop_graph_json: null }),
      });
      resetForm();
      formOpen.set(false);
      return;
    }

    const ok = await props.onCreateTrigger(bot.id, {
      name: nameInput().trim(),
      kind,
      cron_expr: kind === "cron" ? cronInput().trim() : null,
      event_type: kind === "event" ? eventInput() : null,
      thread_id: targetThreadId,
      prompt_template: promptInput().trim(),
      enabled: true,
      require_hitl: requireHitlInput(),
      time_zone: timeZoneInput(),
      quiet_pass_enabled: quietPassInput(),
      ...(sopCheck.sopPayload !== undefined
        ? { sop_graph_json: sopCheck.sopPayload }
        : {}),
    });
    if (ok) {
      resetForm();
      formOpen.set(false);
    }
  };

  const handleToggleEnabled = async (triggerId: string, nextEnabled: boolean) => {
    if (nextEnabled && preflight().blocked) {
      preflightBlockNotice.set(preflight().blockingReason);
      return;
    }
    preflightBlockNotice.set(null);
    await props.onToggleTrigger(triggerId, nextEnabled);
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
    if (preflight().blocked) {
      preflightBlockNotice.set(preflight().blockingReason);
      return;
    }
    preflightBlockNotice.set(null);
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

  const handleRunWithSandboxContext = async (triggerId: string) => {
    if (preflight().blocked) {
      preflightBlockNotice.set(preflight().blockingReason);
      return;
    }
    preflightBlockNotice.set(null);
    const ctx = sandboxContextInput().trim() || undefined;
    if (props.onRunTriggerWithContext) {
      await props.onRunTriggerWithContext(triggerId, ctx);
      feedbackById.update((prev) => ({ ...prev, [triggerId]: "已携带测试上下文试跑" }));
      sandboxTriggerId.set(null);
      sandboxContextInput.set("");
      expandedRunsId.set(triggerId);
      void props.onLoadRuns(triggerId);
      return;
    }
    await handleRun(triggerId);
    sandboxTriggerId.set(null);
    sandboxContextInput.set("");
  };

  const handleCopyError = async (runId: string, errorText: string) => {
    await copyTextSafe(errorText);
    copiedErrorRunId.set(runId);
    setTimeout(() => {
      if (copiedErrorRunId() === runId) {
        copiedErrorRunId.set(null);
      }
    }, 1800);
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

  const scheduleHumanized = (trig: BotTriggerDto): string => {
    if (trig.kind === "cron" && trig.cron_expr) {
      return humanizeCronExpr(trig.cron_expr, "zh-CN");
    }
    return "";
  };

  const threadTitleById = (threadId?: string | null): string => {
    if (!threadId) return "自动值班专窗";
    const found = (props.threads ?? []).find((th) => th.id === threadId);
    return found ? found.title : threadId;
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

      {/* ZC-32: Provider / Model / MCP Preflight Guard Banner */}
      <If when={preflight().issues.length > 0}>
        <View
          testID="bots-triggers-preflight-warning"
          class={`rounded-lg border p-3 gap-2 ${
            preflight().blocked
              ? "bg-panel border-destructive/40"
              : "bg-surface border-outline"
          }`}
        >
          <View class="flex-row items-center gap-2">
            <View
              class={`h-2 w-2 rounded-full shrink-0 ${
                preflight().blocked ? "bg-destructive" : "bg-warning"
              }`}
            />
            <Text class="text-xs font-semibold text-foreground">
              {preflight().blocked ? "上线预检未通过：缺少可用模型供应商" : "值班上线提醒"}
            </Text>
          </View>

          <View class="gap-1">
            <Each of={preflight().issues} key={(item) => item.code}>
              {(issue) => (
                <Text class="text-xs text-ink-secondary leading-relaxed">
                  {issue().message}
                </Text>
              )}
            </Each>
          </View>

          <View class="flex-row flex-wrap items-center gap-2 pt-0.5">
            <If
              when={
                Boolean(props.onOpenProviderSettings) &&
                preflight().issues.some((i) => i.action === "providers")
              }
            >
              <ToneButton
                size="sm"
                variant={preflight().blocked ? "primary" : "secondary"}
                label="前往设置 → 模型与供应商"
                testID="bots-triggers-open-providers-btn"
                onPress={() => props.onOpenProviderSettings?.()}
              />
            </If>
            <If
              when={
                Boolean(props.onOpenMcpSettings) &&
                preflight().issues.some((i) => i.action === "mcp")
              }
            >
              <ToneButton
                size="sm"
                variant="secondary"
                label="检查 MCP 服务"
                testID="bots-triggers-open-mcp-btn"
                onPress={() => props.onOpenMcpSettings?.()}
              />
            </If>
          </View>
        </View>
      </If>

      <If when={Boolean(preflightBlockNotice())}>
        <Text testID="bots-triggers-preflight-blocked-msg" class="text-xs text-destructive">
          {preflightBlockNotice() ?? ""}
        </Text>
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
              label={formOpen() && !editingTriggerId() ? "收起表单" : "+ 新建触发器"}
              testID="bots-trigger-new-btn"
              onPress={openCreateForm}
            />
          </View>

          {/* Collapsible Create / Edit Trigger Form */}
          <If when={formOpen()}>
            <View
              testID="bots-trigger-create-form"
              class="rounded-lg border border-border bg-tint-group p-3 gap-3"
            >
              <View class="flex-row items-center justify-between">
                <Text class="text-xs font-medium text-foreground">
                  {editingTriggerId() ? "编辑值班触发器" : "新建值班触发器"}
                </Text>
                <If when={Boolean(editingTriggerId())}>
                  <ToneBadge label="编辑中" tone="accent" />
                </If>
              </View>

              <If when={!editingTriggerId()}>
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
              </If>

              <ToneInput
                label="触发器名称"
                value={nameInput()}
                placeholder="例如：每日早报、新文件自动整理"
                testID="bots-trigger-name-input"
                onChange={(v) => nameInput.set(v)}
                onSubmit={() => void handleSubmitForm()}
              />

              <View class="gap-1.5">
                <Text class="text-xs font-medium text-ink-secondary">触发方式</Text>
                <View class="flex-row items-center gap-1.5">
                  <Each of={BOT_TRIGGER_KIND_OPTIONS} key={(k) => k}>
                    {(kindOpt) => (
                      <ToneButton
                        size="sm"
                        variant="secondary"
                        disabled={Boolean(editingTriggerId())}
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

              {/* Dual-mode Cron Builder + IANA Timezone + Humanized Preview + Next 3 Runs */}
              <If when={kindInput() === "cron"}>
                <View testID="bots-trigger-cron-builder" class="gap-2">
                  <ToneSegmented
                    items={CRON_MODE_ITEMS}
                    value={() => cronMode()}
                    onChange={(next) => cronMode.set(next)}
                    size="sm"
                    accessibilityLabel="切换 Cron 编辑模式"
                    testID="bots-trigger-cron-mode"
                  />

                  <If when={cronMode() === "simple"}>
                    <View class="gap-2">
                      <View class="flex-row flex-wrap gap-1.5">
                        <Each of={CRON_CADENCE_OPTIONS} key={(c) => c.id}>
                          {(opt) => (
                            <ToneButton
                              size="sm"
                              variant="secondary"
                              selected={cronCadence() === opt().id}
                              label={opt().label}
                              testID={`bots-trigger-cadence-${opt().id}`}
                              onPress={() => syncSimpleCron(opt().id)}
                            />
                          )}
                        </Each>
                      </View>

                      <If when={cronCadence() === "every_n_min"}>
                        <View class="flex-row items-center flex-wrap gap-1.5">
                          <Text class="text-xs text-ink-secondary">间隔：</Text>
                          <Each of={INTERVAL_MIN_OPTIONS} key={(n) => String(n)}>
                            {(n) => (
                              <ToneButton
                                size="sm"
                                variant="secondary"
                                selected={cronIntervalMin() === n()}
                                label={`${n()} 分钟`}
                                testID={`bots-trigger-interval-${n()}`}
                                onPress={() => syncSimpleCron("every_n_min", n())}
                              />
                            )}
                          </Each>
                        </View>
                      </If>

                      <If when={cronCadence() === "weekly"}>
                        <View class="flex-row items-center flex-wrap gap-1">
                          <Each of={WEEKDAY_OPTIONS} key={(d) => String(d.value)}>
                            {(day) => (
                              <ToneButton
                                size="sm"
                                variant="secondary"
                                selected={cronWeekday() === day().value}
                                label={day().label}
                                testID={`bots-trigger-dow-${day().value}`}
                                onPress={() =>
                                  syncSimpleCron(
                                    "weekly",
                                    cronIntervalMin(),
                                    cronHour(),
                                    cronMinute(),
                                    day().value,
                                  )
                                }
                              />
                            )}
                          </Each>
                        </View>
                      </If>

                      <If
                        when={
                          cronCadence() === "daily" ||
                          cronCadence() === "weekdays" ||
                          cronCadence() === "weekly"
                        }
                      >
                        <View class="flex-row items-center flex-wrap gap-1">
                          <Text class="text-xs text-ink-secondary">小时：</Text>
                          <Each of={HOUR_OPTIONS} key={(h) => String(h)}>
                            {(h) => (
                              <ToneButton
                                size="sm"
                                variant="secondary"
                                selected={cronHour() === h()}
                                label={`${String(h()).padStart(2, "0")}:00`}
                                testID={`bots-trigger-hour-${h()}`}
                                onPress={() =>
                                  syncSimpleCron(
                                    cronCadence(),
                                    cronIntervalMin(),
                                    h(),
                                    cronMinute(),
                                    cronWeekday(),
                                  )
                                }
                              />
                            )}
                          </Each>
                        </View>
                      </If>

                      <If when={cronCadence() !== "every_n_min"}>
                        <View class="flex-row items-center flex-wrap gap-1">
                          <Text class="text-xs text-ink-secondary">分钟：</Text>
                          <Each of={MINUTE_OPTIONS} key={(m) => String(m)}>
                            {(m) => (
                              <ToneButton
                                size="sm"
                                variant="secondary"
                                selected={cronMinute() === m()}
                                label={`${String(m()).padStart(2, "0")} 分`}
                                testID={`bots-trigger-min-${m()}`}
                                onPress={() =>
                                  syncSimpleCron(
                                    cronCadence(),
                                    cronIntervalMin(),
                                    cronHour(),
                                    m(),
                                    cronWeekday(),
                                  )
                                }
                              />
                            )}
                          </Each>
                        </View>
                      </If>
                    </View>
                  </If>

                  <If when={cronMode() === "advanced"}>
                    <ToneInput
                      label="Cron 表达式（分 时 日 月 周）"
                      value={cronInput()}
                      placeholder="0 9 * * *"
                      error={cronValidation().valid ? null : (cronValidation().reason ?? null)}
                      testID="bots-trigger-cron-input"
                      onChange={(v) => cronInput.set(v)}
                      onSubmit={() => void handleSubmitForm()}
                    />
                  </If>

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

                  {/* Humanized preview + next 3 local runs */}
                  <If when={cronValidation().valid && cronHumanized().length > 0}>
                    <View
                      testID="bots-trigger-cron-preview"
                      class="rounded-md bg-background px-2.5 py-2 gap-1"
                    >
                      <View class="flex-row items-center justify-between gap-2">
                        <Text class="text-xs font-medium text-foreground">
                          {cronHumanized()}
                        </Text>
                        <Text class="text-xs font-mono text-ink-tertiary">
                          {cronInput().trim()}
                        </Text>
                      </View>
                      <If when={nextCronRuns().length > 0}>
                        <View class="flex-row flex-wrap items-center gap-1.5">
                          <Text class="text-xs text-ink-tertiary">未来 3 次：</Text>
                          <Each of={nextCronRuns()} key={(d) => d.toISOString()}>
                            {(dt) => (
                              <Text class="text-xs text-ink-secondary tabular-nums">
                                {formatTriggerDateTime(dt().toISOString())}
                              </Text>
                            )}
                          </Each>
                        </View>
                      </If>
                      <Text class="text-xs text-ink-tertiary">
                        {`调度时区：${timeZoneInput()}（预览已换算为本机时区）`}
                      </Text>
                    </View>
                  </If>
                </View>
              </If>

              {/* Event Trigger Templates & {{input_context}} pill */}
              <If when={kindInput() === "event"}>
                <View class="gap-2">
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

                  <If when={Boolean(activeEventTemplate())}>
                    <View
                      testID="bots-trigger-event-template"
                      class="rounded-md bg-background px-2.5 py-2 gap-1.5"
                    >
                      <Text class="text-xs text-ink-secondary">
                        {activeEventTemplate()?.description ?? ""}
                      </Text>
                      <View class="flex-row items-center flex-wrap gap-1.5">
                        <ToneButton
                          size="sm"
                          variant="secondary"
                          label={`+ 插入 ${activeEventTemplate()?.variableToken ?? "{{input_context}}"}`}
                          testID="bots-trigger-insert-context-var"
                          onPress={insertContextVariable}
                        />
                        <ToneButton
                          size="sm"
                          variant="ghost"
                          label={showEventPayload() ? "收起载荷示例" : "查看载荷示例"}
                          testID="bots-trigger-toggle-payload-sample"
                          onPress={() => showEventPayload.update((v) => !v)}
                        />
                      </View>
                      <If when={showEventPayload()}>
                        <View class="rounded-sm bg-code-bg px-2 py-1.5">
                          <Text class="text-xs font-mono text-ink-secondary">
                            {activeEventTemplate()?.samplePayload ?? ""}
                          </Text>
                        </View>
                      </If>
                    </View>
                  </If>
                </View>
              </If>

              {/* Target Delivery Room (thread_id) */}
              <View class="gap-1.5">
                <Text class="text-xs font-medium text-ink-secondary">汇报投递房间</Text>
                <View class="flex-row flex-wrap gap-1.5">
                  <ToneButton
                    size="sm"
                    variant="secondary"
                    selected={threadIdInput() === ""}
                    label="自动值班专窗"
                    testID="bots-trigger-thread-auto"
                    onPress={() => threadIdInput.set("")}
                  />
                  <Each of={props.threads ?? []} key={(th) => th.id}>
                    {(th) => (
                      <ToneButton
                        size="sm"
                        variant="secondary"
                        selected={threadIdInput() === th().id}
                        label={th().title}
                        testID={`bots-trigger-thread-${th().id}`}
                        onPress={() => threadIdInput.set(th().id)}
                      />
                    )}
                  </Each>
                </View>
              </View>

              <ToneInput
                label="执行指令模板"
                value={promptInput()}
                multiline={true}
                placeholder="触发时交给 AI 同事执行的任务指令…"
                testID="bots-trigger-prompt-input"
                onChange={(v) => promptInput.set(v)}
              />

              {/* Collapsible Multi-step SOP Graph Builder */}
              <View class="gap-2 border-t border-border pt-2">
                <View class="flex-row items-center justify-between gap-2">
                  <Button
                    testID="bots-trigger-sop-toggle"
                    style={resolveMotionStyle(MOTION.hover)}
                    onPress={toggleSopSection}
                    class="flex-row items-center gap-1.5 rounded-md px-1.5 py-1 hover:bg-tint-field"
                  >
                    <ToneIcon
                      name={sopExpanded() ? "chevron-down" : "chevron-right"}
                      size={12}
                      class="tint-ink-secondary"
                    />
                    <Text class="text-xs font-medium text-foreground">多步 SOP 流程编排</Text>
                    <Text class="text-xs text-ink-tertiary">（可选）</Text>
                  </Button>
                  <If when={sopExpanded() && sopJsonInput().trim().length > 0}>
                    <ToneButton
                      size="sm"
                      variant="ghost"
                      label="清空 SOP"
                      testID="bots-trigger-sop-clear"
                      onPress={() => {
                        sopJsonInput.set("");
                        sopExpanded.set(false);
                        sopSubmitError.set(null);
                      }}
                    />
                  </If>
                </View>

                <If when={sopExpanded()}>
                  <View testID="bots-trigger-sop-builder-box" class="gap-2">
                    <SopGraphBuilder
                      value={sopJsonInput()}
                      onChange={(next) => {
                        sopJsonInput.set(next);
                        if (sopSubmitError()) sopSubmitError.set(null);
                      }}
                      triggerLabel={nameInput().trim() || undefined}
                      allowedTools={props.bindings ? allowedTools() : undefined}
                    />
                    <If when={Boolean(sopSubmitError())}>
                      <View
                        testID="bots-trigger-sop-submit-error"
                        class="rounded-md bg-destructive/12 px-2.5 py-1.5"
                      >
                        <Text class="text-xs font-medium text-destructive">
                          {sopSubmitError() ?? ""}
                        </Text>
                      </View>
                    </If>
                  </View>
                </If>
              </View>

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
                  onPress={() => {
                    resetForm();
                    formOpen.set(false);
                  }}
                />
                <ToneButton
                  size="sm"
                  variant="primary"
                  label={editingTriggerId() ? "保存修改" : "创建触发器"}
                  busy={props.saving}
                  disabled={!canSubmit()}
                  testID="bots-trigger-create-submit"
                  onPress={() => void handleSubmitForm()}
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
                  const isSandboxOpen = () => sandboxTriggerId() === trig().id;
                  const isConfirmingDelete = () => confirmDeleteId() === trig().id;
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
                      class="rounded-lg border border-border bg-background p-3 gap-2"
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
                          onChange={(checked) => void handleToggleEnabled(trig().id, checked)}
                        />
                      </View>

                      {/* Kind & schedule expression / event label */}
                      <View class="flex-row items-center gap-2 flex-wrap">
                        <Text class="text-xs font-medium text-ink-secondary shrink-0">
                          {triggerKindLabel(trig().kind)}
                        </Text>
                        <If when={scheduleHumanized(trig()).length > 0}>
                          <Text class="text-xs text-ink-secondary shrink-0">
                            {scheduleHumanized(trig())}
                          </Text>
                        </If>
                        <Text class="text-xs font-mono text-ink-tertiary truncate flex-1">
                          {scheduleSummary(trig())}
                        </Text>
                      </View>

                      <If when={isSetupWait()}>
                        <Text class="text-xs text-destructive">
                          {trig().setup_wait_reason ||
                            "触发器已因鉴权失效暂停，修复凭据后可点击人工重试恢复。"}
                        </Text>
                      </If>

                      {/* Target delivery room indicator */}
                      <If when={Boolean(trig().thread_id) || (props.threads?.length ?? 0) > 0}>
                        <Text class="text-xs text-ink-tertiary truncate">
                          {`投递房间：${threadTitleById(trig().thread_id)}`}
                        </Text>
                      </If>

                      {/* Optional restrained SOP graph summary */}
                      <If when={Boolean(sopSummary())}>
                        <View
                          testID={`bots-trigger-sop-${trig().id}`}
                          class="flex-row items-center gap-1.5"
                        >
                          <Text class="text-xs font-medium text-ink-secondary shrink-0 tabular-nums">
                            {sopSummary()?.badgeLabel ?? ""}
                          </Text>
                          <Text class="text-xs text-ink-tertiary truncate flex-1">
                            {sopSummary()?.detailText ?? ""}
                          </Text>
                        </View>
                      </If>

                      <View class="flex-row items-center gap-3">
                        <Text class="text-xs text-ink-tertiary tabular-nums">
                          {`上次：${formatTriggerDateTime(trig().last_run_at)}`}
                        </Text>
                        <If when={Boolean(trig().retry_not_before)}>
                          <Text class="text-xs text-ink-tertiary tabular-nums">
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
                          <Text class="text-xs text-ink-tertiary tabular-nums">
                            {`下次：${formatTriggerDateTime(trig().next_run_at)}`}
                          </Text>
                        </If>
                      </View>

                      <If when={feedback().length > 0}>
                        <Text class="text-xs text-added">{feedback()}</Text>
                      </If>

                      {/* Actions row */}
                      <View class="flex-row items-center justify-between gap-2 pt-0.5 flex-wrap">
                        <View class="flex-row items-center gap-1.5 flex-wrap">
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
                            disabled={isRunning() || props.saving || preflight().blocked}
                            testID={`bots-trigger-run-${trig().id}`}
                            onPress={() => void handleRun(trig().id)}
                          />
                          <ToneButton
                            size="sm"
                            variant="ghost"
                            label="带参数试跑"
                            selected={isSandboxOpen()}
                            disabled={isRunning() || props.saving || preflight().blocked}
                            testID={`bots-trigger-sandbox-toggle-${trig().id}`}
                            onPress={() => {
                              if (isSandboxOpen()) {
                                sandboxTriggerId.set(null);
                              } else {
                                sandboxTriggerId.set(trig().id);
                                sandboxContextInput.set("");
                              }
                            }}
                          />
                          <Button
                            testID={`bots-trigger-runs-toggle-${trig().id}`}
                            style={resolveMotionStyle(MOTION.hover)}
                            onPress={() => handleToggleRuns(trig().id)}
                            class="flex-row items-center gap-1 rounded-md px-2 py-1 hover:bg-tint-field"
                          >
                            <Text class="text-xs text-ink-secondary">最近记录</Text>
                            <ToneIcon
                              name={isExpanded() ? "chevron-down" : "chevron-right"}
                              size={12}
                              class="tint-ink-tertiary"
                            />
                          </Button>
                        </View>

                        <View class="flex-row items-center gap-1">
                          <If when={Boolean(props.onUpdateTrigger)}>
                            <ToneButton
                              size="sm"
                              variant="ghost"
                              label="编辑"
                              disabled={props.saving}
                              testID={`bots-trigger-edit-${trig().id}`}
                              onPress={() => openEditForm(trig())}
                            />
                          </If>

                          <If
                            when={!isConfirmingDelete()}
                            else={
                              <View class="flex-row items-center gap-1">
                                <ToneButton
                                  size="sm"
                                  variant="danger"
                                  label="确认删除？"
                                  disabled={props.saving}
                                  testID={`bots-trigger-delete-confirm-${trig().id}`}
                                  onPress={() => {
                                    confirmDeleteId.set(null);
                                    void props.onDeleteTrigger(trig().id);
                                  }}
                                />
                                <ToneButton
                                  size="sm"
                                  variant="ghost"
                                  label="取消"
                                  testID={`bots-trigger-delete-cancel-${trig().id}`}
                                  onPress={() => confirmDeleteId.set(null)}
                                />
                              </View>
                            }
                          >
                            <ToneButton
                              size="sm"
                              variant="ghost"
                              label="删除"
                              disabled={props.saving}
                              testID={`bots-trigger-delete-${trig().id}`}
                              onPress={() => confirmDeleteId.set(trig().id)}
                            />
                          </If>
                        </View>
                      </View>

                      {/* Sandbox Run with Context Input */}
                      <If when={isSandboxOpen()}>
                        <View
                          testID={`bots-trigger-sandbox-${trig().id}`}
                          class="rounded-md bg-tint-group p-2.5 gap-2"
                        >
                          <ToneInput
                            label="测试输入上下文（input_context）"
                            value={sandboxContextInput()}
                            multiline={true}
                            placeholder='例如：{"file_name":"demo.pdf"} 或任意测试文本…'
                            testID={`bots-trigger-sandbox-input-${trig().id}`}
                            onChange={(v) => sandboxContextInput.set(v)}
                          />
                          <View class="flex-row items-center justify-end gap-1.5">
                            <ToneButton
                              size="sm"
                              variant="ghost"
                              label="取消"
                              onPress={() => sandboxTriggerId.set(null)}
                            />
                            <ToneButton
                              size="sm"
                              variant="primary"
                              label="开始沙盒试跑"
                              busy={isRunning()}
                              disabled={isRunning() || props.saving || preflight().blocked}
                              testID={`bots-trigger-sandbox-run-${trig().id}`}
                              onPress={() => void handleRunWithSandboxContext(trig().id)}
                            />
                          </View>
                        </View>
                      </If>

                      {/* Collapsible Structured Run History (with consecutive passed folding) */}
                      <If when={isExpanded()}>
                        <View
                          testID={`bots-trigger-runs-${trig().id}`}
                          class="rounded-md bg-tint-group p-2.5 gap-1.5"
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
                                {(row) => {
                                  const run = () => row().run;
                                  const duration = () =>
                                    run()
                                      ? formatRunDuration(run()!.started_at, run()!.finished_at)
                                      : "";
                                  const isDetailOpen = () =>
                                    Boolean(run()) && expandedRunDetailId() === run()!.id;
                                  const targetThreadId = () =>
                                    run()?.thread_id || trig().thread_id || "";
                                  return (
                                    <View
                                      testID={`bots-trigger-run-row-${row().key}`}
                                      class="gap-1 py-1 border-b border-border last:border-b-0"
                                    >
                                      <If
                                        when={Boolean(run())}
                                        else={
                                          <View class="flex-row items-center justify-between gap-2 py-0.5">
                                            <View class="flex-row items-center gap-1.5 min-w-0 flex-1">
                                              <View
                                                accessibilityLabel={triggerStatusLabel(row().status)}
                                                class={`h-1.5 w-1.5 rounded-full shrink-0 ${triggerStatusDotClass(row().status)}`}
                                              />
                                              <Text class="text-xs text-foreground truncate flex-1">
                                                {row().text}
                                              </Text>
                                            </View>
                                            <Text class="text-xs text-ink-tertiary tabular-nums shrink-0">
                                              {formatTriggerDateTime(row().startedAt)}
                                            </Text>
                                          </View>
                                        }
                                      >
                                        <Button
                                          testID={`bots-trigger-run-toggle-${run()!.id}`}
                                          style={resolveMotionStyle(MOTION.hover)}
                                          onPress={() =>
                                            expandedRunDetailId.set(isDetailOpen() ? null : run()!.id)
                                          }
                                          class="w-full flex-row items-center justify-between gap-2 rounded-sm px-1 py-0.5 hover:bg-tint-field"
                                        >
                                          <View class="flex-row items-center gap-1.5 min-w-0 flex-1">
                                            <View
                                              accessibilityLabel={triggerStatusLabel(row().status)}
                                              class={`h-1.5 w-1.5 rounded-full shrink-0 ${triggerStatusDotClass(row().status)}`}
                                            />
                                            <Text class="text-xs font-medium text-ink-secondary shrink-0">
                                              {triggerSourceLabel(run()!.trigger_source)}
                                            </Text>
                                            <Text class="text-xs text-foreground truncate flex-1">
                                              {row().text}
                                            </Text>
                                          </View>
                                          <View class="flex-row items-center gap-2 shrink-0">
                                            <If when={duration().length > 0}>
                                              <Text class="text-xs text-ink-secondary tabular-nums">
                                                {duration()}
                                              </Text>
                                            </If>
                                            <Text class="text-xs text-ink-tertiary tabular-nums">
                                              {formatTriggerDateTime(row().startedAt)}
                                            </Text>
                                          </View>
                                        </Button>

                                        <If when={isDetailOpen()}>
                                          <View
                                            testID={`bots-trigger-run-detail-${run()!.id}`}
                                            class="pl-3 pt-1 gap-1.5"
                                          >
                                            <If when={Boolean(run()!.summary)}>
                                              <Text class="text-xs text-ink-secondary">
                                                {run()!.summary}
                                              </Text>
                                            </If>
                                            <If when={Boolean(run()!.error_message)}>
                                              <View class="rounded-sm bg-destructive/12 p-2 gap-1.5">
                                                <Text class="text-xs font-mono text-destructive">
                                                  {run()!.error_message ?? ""}
                                                </Text>
                                                <View class="flex-row justify-end">
                                                  <ToneButton
                                                    size="sm"
                                                    variant="ghost"
                                                    label={
                                                      copiedErrorRunId() === run()!.id
                                                        ? "已复制错误栈"
                                                        : "复制错误栈"
                                                    }
                                                    testID={`bots-trigger-run-copy-err-${run()!.id}`}
                                                    onPress={() =>
                                                      void handleCopyError(
                                                        run()!.id,
                                                        run()!.error_message ?? "",
                                                      )
                                                    }
                                                  />
                                                </View>
                                              </View>
                                            </If>
                                            <If
                                              when={
                                                Boolean(run()!.output_message_id) &&
                                                Boolean(targetThreadId()) &&
                                                Boolean(props.onJumpToMessage)
                                              }
                                            >
                                              <View class="flex-row justify-start">
                                                <ToneButton
                                                  size="sm"
                                                  variant="ghost"
                                                  label="跳转到对话消息 →"
                                                  testID={`bots-trigger-run-jump-${run()!.id}`}
                                                  onPress={() =>
                                                    props.onJumpToMessage?.(
                                                      targetThreadId(),
                                                      run()!.output_message_id!,
                                                    )
                                                  }
                                                />
                                              </View>
                                            </If>
                                          </View>
                                        </If>
                                      </If>
                                    </View>
                                  );
                                }}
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
