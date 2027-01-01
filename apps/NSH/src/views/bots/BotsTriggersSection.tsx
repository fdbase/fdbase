/**
 * BotsTriggersSection — Autonomous duty triggers panel (`core.bots`).
 * Supports dual-mode Cron builder (cadence presets + 5-field expression) with humanized preview
 * & next-3 local run timestamps, event templates with `{{input_context}}` pill, target room
 * selection, full edit mode, embedded `SopGraphBuilder` with pre-submit validation, sandbox
 * run-with-context, structured run history (duration, error stack copy, message jump), and
 * inline delete confirmation.
 *
 * Adheres strictly to NSH v0.12 rules: PascalCase tags, `<Text>` wrapping, zero props
 * destructuring, independent `signal("")` per controlled input (CJK IME guarded via `ToneInput`),
 * `<If when={...}>` conditional mounting, Tone UI 90/9/1, and Three Dots discipline.
 */
import { Clipboard, computed, type JSX, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { resolvedLocale } from "../../lib/i18n";
import { navigate } from "../../lib/store";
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
  G2,
  MOTION,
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
  evaluateTriggerPreflight,
  EVENT_TRIGGER_TEMPLATES,
  type EventTriggerTemplate,
  formatTriggerDateTime,
  humanizeCronExpr,
  summarizeTriggerSopGraph,
  triggerKindLabel,
  type TriggerPreflightIssue,
  triggerSourceLabel,
  triggerStatusDotClass,
  triggerStatusLabel,
  validateCronExpr,
} from "./botsData";
import { bt } from "./botsI18n";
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
  onNavigateSettings?: (section: "ai" | "plugins") => void;
  onSelectBot: (botId: string) => void;
  onCreateTrigger: (botId: string, req: CreateBotTriggerFullRequest) => Promise<boolean>;
  onUpdateTrigger?: (triggerId: string, req: UpdateBotTriggerFullRequest) => Promise<void>;
  onToggleTrigger: (triggerId: string, enabled: boolean) => Promise<void>;
  onDeleteTrigger: (triggerId: string) => Promise<void>;
  onRunTrigger: (triggerId: string) => Promise<RunBotTriggerResponse | null>;
  onRunTriggerWithContext?: (triggerId: string, inputContext?: string) => Promise<void>;
  onLoadRuns: (triggerId: string) => Promise<void>;
  onJumpToMessage?: (threadId: string, messageId: string) => void;
}

type CronBuilderMode = "simple" | "advanced";
type CronCadence = "every_n_min" | "hourly" | "daily" | "weekdays" | "weekly";

const cronModeItems = (): readonly ToneSegmentedItem<CronBuilderMode>[] => [
  { value: "simple", label: bt("triggers.cronModeSimple"), testID: "bots-trigger-cron-mode-simple" },
  { value: "advanced", label: bt("triggers.cronModeAdvanced"), testID: "bots-trigger-cron-mode-advanced" },
];

const cronCadenceOptions = (): readonly { id: CronCadence; label: string }[] => [
  { id: "every_n_min", label: bt("triggers.cadence.every_n_min") },
  { id: "hourly", label: bt("triggers.cadence.hourly") },
  { id: "daily", label: bt("triggers.cadence.daily") },
  { id: "weekdays", label: bt("triggers.cadence.weekdays") },
  { id: "weekly", label: bt("triggers.cadence.weekly") },
];

const INTERVAL_MIN_OPTIONS: readonly number[] = [5, 10, 15, 30];
const HOUR_OPTIONS: readonly number[] = [8, 9, 10, 12, 14, 18, 21];
const MINUTE_OPTIONS: readonly number[] = [0, 15, 30, 45];
const weekdayOptions = (): readonly { value: number; label: string }[] => {
  const en = resolvedLocale() === "en";
  return [
    { value: 1, label: en ? "Mon" : "周一" },
    { value: 2, label: en ? "Tue" : "周二" },
    { value: 3, label: en ? "Wed" : "周三" },
    { value: 4, label: en ? "Thu" : "周四" },
    { value: 5, label: en ? "Fri" : "周五" },
    { value: 6, label: en ? "Sat" : "周六" },
    { value: 0, label: en ? "Sun" : "周日" },
  ];
};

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
  const eventInput = signal<BotTriggerEventType>("file.ingested");
  const threadIdInput = signal<string>("");
  const promptInput = signal("");
  const requireHitlInput = signal(false);
  const sopExpanded = signal(false);
  const sopJsonInput = signal("");
  const sopSubmitError = signal<string | null>(null);
  const showEventPayload = signal(false);

  const botTriggers = computed<BotTriggerDto[]>(() => {
    const bot = props.selectedBot;
    if (!bot) return [];
    return props.triggers.filter((tr) => tr.bot_id === bot.id);
  });

  const allowedTools = computed<string[]>(() =>
    computeAllowedToolsForBindings(props.bindings ?? []),
  );

  const cronValidation = computed(() =>
    kindInput() === "cron" ? validateCronExpr(cronInput()) : { valid: true as const },
  );

  const cronHumanized = computed<string>(() =>
    kindInput() === "cron" && cronValidation().valid
      ? humanizeCronExpr(cronInput(), resolvedLocale())
      : "",
  );

  // ZC-32: Duty trigger preflight check (enabled Provider, valid Bot model, non-tripped MCP server)
  const preflight = computed(() =>
    evaluateTriggerPreflight({
      providers: props.providers,
      providersLoaded: props.providersLoaded,
      gatewayModels: props.gatewayModels,
      selectedBot: props.selectedBot,
      mcpServers: props.mcpServers,
      bindings: props.bindings,
    }),
  );

  const preflightIssueText = (issue: TriggerPreflightIssue): string => {
    if (issue.code === "no_enabled_provider") {
      return bt("triggers.preflight.noProvider");
    }
    if (issue.code === "invalid_bot_model") {
      return bt("triggers.preflight.invalidModel", { model: issue.detail ?? "" });
    }
    return bt("triggers.preflight.trippedMcp", { names: issue.detail ?? "" });
  };

  const openPreflightSettings = (section: "ai" | "plugins") => {
    if (props.onNavigateSettings) {
      props.onNavigateSettings(section);
      return;
    }
    navigate("settings", { settingsSection: section });
  };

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
    eventInput.set("file.ingested");
    threadIdInput.set("");
    promptInput.set("");
    requireHitlInput.set(false);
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
    eventInput.set(trig.event_type ?? "file.ingested");
    threadIdInput.set(trig.thread_id ?? "");
    promptInput.set(trig.prompt_template);
    requireHitlInput.set(Boolean(trig.require_hitl));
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
    const label = resolvedLocale() === "en" ? "Event context: " : "事件上下文：";
    promptInput.set(`${cur}${sep}${label}${token}`);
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
      sopSubmitError.set(parsed.error ?? bt("triggers.sopInvalidJson"));
      return { ok: false };
    }
    const validation = validateSopDoc(
      parsed.doc,
      props.bindings ? allowedTools() : undefined,
    );
    if (!validation.valid) {
      const firstMsg = validation.issues[0]?.message ?? bt("triggers.sopInvalidJson");
      sopSubmitError.set(
        bt("triggers.sopInvalidCount", {
          count: validation.issues.length,
          detail: firstMsg,
        }),
      );
      return { ok: false };
    }
    sopSubmitError.set(null);
    return { ok: true, sopPayload: parsed.doc };
  };

  const handleSubmitForm = async () => {
    const bot = props.selectedBot;
    if (!bot || !canSubmit()) return;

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
      ...(sopCheck.sopPayload !== undefined
        ? { sop_graph_json: sopCheck.sopPayload }
        : {}),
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
      res.posted_messages.length > 0
        ? bt("triggers.feedbackSynced")
        : res.run.status === "failed"
          ? bt("triggers.feedbackFailed")
          : bt("triggers.feedbackDone");
    feedbackById.update((prev) => ({ ...prev, [triggerId]: msg }));
    expandedRunsId.set(triggerId);
  };

  const handleRunWithSandboxContext = async (triggerId: string) => {
    const ctx = sandboxContextInput().trim() || undefined;
    if (props.onRunTriggerWithContext) {
      await props.onRunTriggerWithContext(triggerId, ctx);
      feedbackById.update((prev) => ({ ...prev, [triggerId]: bt("triggers.feedbackSandbox") }));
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
    if (trig.kind === "cron") {
      return trig.cron_expr || bt("triggers.cronUnset");
    }
    if (trig.kind === "event" && trig.event_type) {
      return BOT_TRIGGER_EVENT_LABELS[trig.event_type] ?? trig.event_type;
    }
    return bt("triggers.manualHint");
  };

  const scheduleHumanized = (trig: BotTriggerDto): string => {
    if (trig.kind === "cron" && trig.cron_expr) {
      return humanizeCronExpr(trig.cron_expr, resolvedLocale());
    }
    return "";
  };

  const threadTitleById = (threadId?: string | null): string => {
    if (!threadId) return bt("triggers.threadAuto");
    const found = (props.threads ?? []).find((th) => th.id === threadId);
    return found ? found.title : threadId;
  };

  return (
    <View testID="bots-triggers-drawer" class="gap-4">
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
            title={bt("drawer.emptyBotTitle")}
            description={bt("drawer.emptyBotDesc")}
          />
        }
      >
        <View class="gap-3">
          {/* ZC-32: Restrained Inline Trigger Readiness Preflight Warning Bar */}
          <If when={!preflight().ready}>
            <View
              testID="bots-triggers-preflight-warning"
              style={G2}
              class="rounded-[10px] border border-warning/35 bg-warning/10 px-3 py-2.5 gap-2"
            >
              <View class="flex-row items-center gap-1.5">
                <ToneIcon name="alert-circle" size={13} class="tint-attention shrink-0" />
                <Text class="text-xs font-semibold text-attention">
                  {bt("triggers.preflight.title")}
                </Text>
              </View>
              <View class="gap-1.5">
                <Each of={preflight().issues} key={(it) => `${it.code}:${it.detail ?? ""}`}>
                  {(issue) => (
                    <View
                      testID={`bots-triggers-preflight-${issue().code}`}
                      class="flex-row items-center justify-between gap-2 flex-wrap"
                    >
                      <Text class="text-xs text-foreground flex-1 min-w-[180px]">
                        {preflightIssueText(issue())}
                      </Text>
                      <ToneButton
                        size="sm"
                        variant="secondary"
                        label={
                          issue().settingsSection === "plugins"
                            ? bt("triggers.preflight.openPlugins")
                            : bt("triggers.preflight.openProviders")
                        }
                        testID={`bots-triggers-preflight-fix-${issue().code}`}
                        onPress={() => openPreflightSettings(issue().settingsSection)}
                      />
                    </View>
                  )}
                </Each>
              </View>
            </View>
          </If>

          {/* Toolbar */}
          <View class="flex-row items-center justify-between">
            <Text class="text-xs font-medium text-ink-secondary">
              {bt("triggers.title")}
            </Text>
            <ToneButton
              size="sm"
              variant="secondary"
              label={
                formOpen() && !editingTriggerId()
                  ? bt("triggers.collapseForm")
                  : bt("triggers.new")
              }
              testID="bots-trigger-new-btn"
              onPress={openCreateForm}
            />
          </View>

          {/* Collapsible Create / Edit Trigger Form */}
          <If when={formOpen()}>
            <View
              testID="bots-trigger-create-form"
              class="rounded-[12px] border border-border bg-tint-group p-3 gap-3"
            >
              <View class="flex-row items-center justify-between">
                <Text class="text-xs font-medium text-foreground">
                  {editingTriggerId()
                    ? bt("triggers.editTitle")
                    : bt("triggers.createTitle")}
                </Text>
                <If when={Boolean(editingTriggerId())}>
                  <ToneBadge label={bt("triggers.editingBadge")} tone="accent" />
                </If>
              </View>

              <If when={!editingTriggerId()}>
                <View class="gap-1.5">
                  <Text class="text-xs font-medium text-ink-secondary">
                    {bt("triggers.presetLabel")}
                  </Text>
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
                label={bt("triggers.nameLabel")}
                value={nameInput()}
                placeholder={bt("triggers.namePlaceholder")}
                testID="bots-trigger-name-input"
                onChange={(v) => nameInput.set(v)}
                onSubmit={() => void handleSubmitForm()}
              />

              <View class="gap-1.5">
                <Text class="text-xs font-medium text-ink-secondary">
                  {bt("triggers.kindLabel")}
                </Text>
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
                            ? bt("triggers.kind.cron")
                            : kindOpt() === "event"
                              ? bt("triggers.kind.event")
                              : bt("triggers.kind.manual")
                        }
                        testID={`bots-trigger-kind-${kindOpt()}`}
                        onPress={() => kindInput.set(kindOpt())}
                      />
                    )}
                  </Each>
                </View>
              </View>

              {/* Dual-mode Cron Builder + Humanized Preview + Next 3 Runs */}
              <If when={kindInput() === "cron"}>
                <View testID="bots-trigger-cron-builder" class="gap-2">
                  <ToneSegmented
                    items={cronModeItems()}
                    value={() => cronMode()}
                    onChange={(next) => cronMode.set(next)}
                    size="sm"
                    accessibilityLabel={bt("triggers.cronModeA11y")}
                    testID="bots-trigger-cron-mode"
                  />

                  <If when={cronMode() === "simple"}>
                    <View class="gap-2">
                      <View class="flex-row flex-wrap gap-1.5">
                        <Each of={cronCadenceOptions()} key={(c) => c.id}>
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
                          <Text class="text-xs text-ink-secondary">
                            {bt("triggers.intervalLabel")}
                          </Text>
                          <Each of={INTERVAL_MIN_OPTIONS} key={(n) => String(n)}>
                            {(n) => (
                              <ToneButton
                                size="sm"
                                variant="secondary"
                                selected={cronIntervalMin() === n()}
                                label={bt("triggers.intervalUnit", { n: n() })}
                                testID={`bots-trigger-interval-${n()}`}
                                onPress={() => syncSimpleCron("every_n_min", n())}
                              />
                            )}
                          </Each>
                        </View>
                      </If>

                      <If when={cronCadence() === "weekly"}>
                        <View class="flex-row items-center flex-wrap gap-1">
                          <Each of={weekdayOptions()} key={(d) => String(d.value)}>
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
                          <Text class="text-xs text-ink-secondary">
                            {bt("triggers.hourLabel")}
                          </Text>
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
                          <Text class="text-xs text-ink-secondary">
                            {bt("triggers.minuteLabel")}
                          </Text>
                          <Each of={MINUTE_OPTIONS} key={(m) => String(m)}>
                            {(m) => (
                              <ToneButton
                                size="sm"
                                variant="secondary"
                                selected={cronMinute() === m()}
                                label={bt("triggers.minuteUnit", {
                                  n: String(m()).padStart(2, "0"),
                                })}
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
                      label={bt("triggers.cronLabel")}
                      value={cronInput()}
                      placeholder="0 9 * * *"
                      error={cronValidation().valid ? null : (cronValidation().reason ?? null)}
                      testID="bots-trigger-cron-input"
                      onChange={(v) => cronInput.set(v)}
                      onSubmit={() => void handleSubmitForm()}
                    />
                  </If>

                  {/* Humanized preview + next 3 local runs + UTC hint */}
                  <If when={cronValidation().valid && cronHumanized().length > 0}>
                    <View
                      testID="bots-trigger-cron-preview"
                      class="rounded-[8px] bg-background px-2.5 py-2 gap-1"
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
                          <Text class="text-xs text-ink-tertiary">
                            {bt("triggers.nextRunsTitle")}
                          </Text>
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
                        {bt("triggers.cronUtcHint")}
                      </Text>
                    </View>
                  </If>
                </View>
              </If>

              {/* Event Trigger Templates & {{input_context}} pill */}
              <If when={kindInput() === "event"}>
                <View class="gap-2">
                  <View class="gap-1.5">
                    <Text class="text-xs font-medium text-ink-secondary">
                      {bt("triggers.eventLabel")}
                    </Text>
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
                      class="rounded-[8px] bg-background px-2.5 py-2 gap-1.5"
                    >
                      <Text class="text-xs text-ink-secondary">
                        {activeEventTemplate()?.description ?? ""}
                      </Text>
                      <View class="flex-row items-center flex-wrap gap-1.5">
                        <ToneButton
                          size="sm"
                          variant="secondary"
                          label={bt("triggers.eventInsertVar", {
                            token: activeEventTemplate()?.variableToken ?? "{{input_context}}",
                          })}
                          testID="bots-trigger-insert-context-var"
                          onPress={insertContextVariable}
                        />
                        <ToneButton
                          size="sm"
                          variant="ghost"
                          label={
                            showEventPayload()
                              ? bt("triggers.eventHidePayload")
                              : bt("triggers.eventShowPayload")
                          }
                          testID="bots-trigger-toggle-payload-sample"
                          onPress={() => showEventPayload.update((v) => !v)}
                        />
                      </View>
                      <If when={showEventPayload()}>
                        <View class="rounded-[6px] bg-code-bg px-2 py-1.5">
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
                <Text class="text-xs font-medium text-ink-secondary">
                  {bt("triggers.threadLabel")}
                </Text>
                <View class="flex-row flex-wrap gap-1.5">
                  <ToneButton
                    size="sm"
                    variant="secondary"
                    selected={threadIdInput() === ""}
                    label={bt("triggers.threadAuto")}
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
                label={bt("triggers.promptLabel")}
                value={promptInput()}
                multiline={true}
                placeholder={bt("triggers.promptPlaceholder")}
                testID="bots-trigger-prompt-input"
                onChange={(v) => promptInput.set(v)}
              />

              {/* Collapsible Multi-step SOP Graph Builder */}
              <View class="gap-2 border-t border-border pt-2">
                <View class="flex-row items-center justify-between gap-2">
                  <Button
                    testID="bots-trigger-sop-toggle"
                    style={MOTION.hover}
                    onPress={toggleSopSection}
                    class="flex-row items-center gap-1.5 rounded-[8px] px-1.5 py-1 hover:bg-tint-field"
                  >
                    <ToneIcon
                      name={sopExpanded() ? "chevron-down" : "chevron-right"}
                      size={12}
                      class="tint-ink-secondary"
                    />
                    <Text class="text-xs font-medium text-foreground">
                      {bt("triggers.sopTitle")}
                    </Text>
                    <Text class="text-xs text-ink-tertiary">
                      {bt("triggers.sopOptional")}
                    </Text>
                  </Button>
                  <If when={sopExpanded() && sopJsonInput().trim().length > 0}>
                    <ToneButton
                      size="sm"
                      variant="ghost"
                      label={bt("triggers.sopClear")}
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
                      locale={resolvedLocale()}
                    />
                    <If when={Boolean(sopSubmitError())}>
                      <View
                        testID="bots-trigger-sop-submit-error"
                        class="rounded-[8px] bg-destructive/12 px-2.5 py-1.5"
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
                <Text class="text-xs font-medium text-ink-secondary">
                  {bt("triggers.requireHitl")}
                </Text>
                <ToneSwitch
                  size="sm"
                  checked={requireHitlInput()}
                  accessibilityLabel={bt("triggers.requireHitl")}
                  testID="bots-trigger-hitl-switch"
                  onChange={(next) => requireHitlInput.set(next)}
                />
              </View>

              <View class="flex-row items-center justify-end gap-2 pt-1">
                <ToneButton
                  size="sm"
                  variant="ghost"
                  label={bt("confirm.cancel")}
                  testID="bots-trigger-create-cancel"
                  onPress={() => {
                    resetForm();
                    formOpen.set(false);
                  }}
                />
                <ToneButton
                  size="sm"
                  variant="primary"
                  label={
                    editingTriggerId()
                      ? bt("triggers.saveEdit")
                      : bt("triggers.submitCreate")
                  }
                  busy={props.saving}
                  disabled={!canSubmit()}
                  testID="bots-trigger-create-submit"
                  onPress={() => void handleSubmitForm()}
                />
              </View>
            </View>
          </If>

          {/* Triggers List */}
          <If
            when={botTriggers().length > 0}
            else={
              <ToneEmpty
                title={bt("triggers.empty")}
                description={bt("triggers.emptyDesc", { name: props.selectedBot!.name })}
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
                  const runs = () => props.runsByTriggerId[trig().id] ?? [];
                  const isLoadingRuns = () => props.loadingRunsId === trig().id;
                  const feedback = () => feedbackById()[trig().id] ?? "";
                  const sopSummary = () =>
                    summarizeTriggerSopGraph((trig() as BotTriggerWithSop).sop_graph_json);
                  return (
                    <View
                      testID={`bots-trigger-card-${trig().id}`}
                      class="rounded-[12px] border border-border bg-background p-3 gap-2"
                    >
                      {/* Top row: Three Dots status dot + Name + Switch */}
                      <View class="flex-row items-center justify-between gap-2">
                        <View class="flex-row items-center gap-2 min-w-0 flex-1">
                          <View
                            testID={`bots-trigger-dot-${trig().id}`}
                            accessibilityLabel={triggerStatusLabel(trig().last_status)}
                            class={`h-2 w-2 rounded-full shrink-0 ${triggerStatusDotClass(trig().last_status)}`}
                          />
                          <Text class="text-sm font-medium text-foreground truncate flex-1">
                            {trig().name}
                          </Text>
                        </View>
                        <ToneSwitch
                          size="sm"
                          checked={trig().enabled}
                          accessibilityLabel={bt("triggers.toggleA11y", { name: trig().name })}
                          testID={`bots-trigger-toggle-${trig().id}`}
                          onChange={(checked) => void props.onToggleTrigger(trig().id, checked)}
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

                      {/* Target delivery room indicator */}
                      <If when={Boolean(trig().thread_id) || (props.threads?.length ?? 0) > 0}>
                        <Text class="text-xs text-ink-tertiary truncate">
                          {bt("triggers.threadDelivery", {
                            title: threadTitleById(trig().thread_id),
                          })}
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

                      {/* Last / Next run timestamps */}
                      <View class="flex-row items-center gap-3">
                        <Text class="text-xs text-ink-tertiary tabular-nums">
                          {bt("triggers.lastRun", {
                            time: formatTriggerDateTime(trig().last_run_at),
                          })}
                        </Text>
                        <If when={trig().kind === "cron" && Boolean(trig().next_run_at)}>
                          <Text class="text-xs text-ink-tertiary tabular-nums">
                            {bt("triggers.nextRun", {
                              time: formatTriggerDateTime(trig().next_run_at),
                            })}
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
                              isRunning() ? bt("triggers.running") : bt("triggers.runNow")
                            }
                            busy={isRunning()}
                            disabled={isRunning() || props.saving}
                            testID={`bots-trigger-run-${trig().id}`}
                            onPress={() => void handleRun(trig().id)}
                          />
                          <ToneButton
                            size="sm"
                            variant="ghost"
                            label={bt("triggers.runWithContext")}
                            selected={isSandboxOpen()}
                            disabled={isRunning() || props.saving}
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
                            style={MOTION.hover}
                            onPress={() => handleToggleRuns(trig().id)}
                            class="flex-row items-center gap-1 rounded-[8px] px-2 py-1 hover:bg-tint-field"
                          >
                            <Text class="text-xs text-ink-secondary">
                              {bt("triggers.history")}
                            </Text>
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
                              label={bt("triggers.edit")}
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
                                  label={bt("triggers.confirmDelete")}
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
                                  label={bt("confirm.cancel")}
                                  testID={`bots-trigger-delete-cancel-${trig().id}`}
                                  onPress={() => confirmDeleteId.set(null)}
                                />
                              </View>
                            }
                          >
                            <ToneButton
                              size="sm"
                              variant="ghost"
                              label={bt("triggers.delete")}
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
                          class="rounded-[10px] bg-tint-group p-2.5 gap-2"
                        >
                          <ToneInput
                            label={bt("triggers.sandboxLabel")}
                            value={sandboxContextInput()}
                            multiline={true}
                            placeholder={bt("triggers.sandboxPlaceholder")}
                            testID={`bots-trigger-sandbox-input-${trig().id}`}
                            onChange={(v) => sandboxContextInput.set(v)}
                          />
                          <View class="flex-row items-center justify-end gap-1.5">
                            <ToneButton
                              size="sm"
                              variant="ghost"
                              label={bt("confirm.cancel")}
                              onPress={() => sandboxTriggerId.set(null)}
                            />
                            <ToneButton
                              size="sm"
                              variant="primary"
                              label={bt("triggers.sandboxRun")}
                              busy={isRunning()}
                              disabled={isRunning() || props.saving}
                              testID={`bots-trigger-sandbox-run-${trig().id}`}
                              onPress={() => void handleRunWithSandboxContext(trig().id)}
                            />
                          </View>
                        </View>
                      </If>

                      {/* Collapsible Structured Run History */}
                      <If when={isExpanded()}>
                        <View
                          testID={`bots-trigger-runs-${trig().id}`}
                          class="rounded-[10px] bg-tint-group p-2.5 gap-1.5"
                        >
                          <If
                            when={!isLoadingRuns()}
                            else={
                              <Text class="text-xs text-ink-tertiary">
                                {bt("triggers.loadingRuns")}
                              </Text>
                            }
                          >
                            <If
                              when={runs().length > 0}
                              else={
                                <Text class="text-xs text-ink-tertiary">
                                  {bt("triggers.noRuns")}
                                </Text>
                              }
                            >
                              <Each of={runs()} key={(r) => r.id}>
                                {(run) => {
                                  const duration = () =>
                                    formatRunDuration(run().started_at, run().finished_at);
                                  const isDetailOpen = () => expandedRunDetailId() === run().id;
                                  const targetThreadId = () =>
                                    run().thread_id || trig().thread_id || "";
                                  return (
                                    <View
                                      testID={`bots-trigger-run-row-${run().id}`}
                                      class="gap-1 py-1 border-b border-border last:border-b-0"
                                    >
                                      <Button
                                        testID={`bots-trigger-run-toggle-${run().id}`}
                                        style={MOTION.hover}
                                        onPress={() =>
                                          expandedRunDetailId.set(isDetailOpen() ? null : run().id)
                                        }
                                        class="w-full flex-row items-center justify-between gap-2 rounded-[6px] px-1 py-0.5 hover:bg-tint-field"
                                      >
                                        <View class="flex-row items-center gap-1.5 min-w-0 flex-1">
                                          <View
                                            accessibilityLabel={triggerStatusLabel(run().status)}
                                            class={`h-1.5 w-1.5 rounded-full shrink-0 ${triggerStatusDotClass(run().status)}`}
                                          />
                                          <Text class="text-xs font-medium text-ink-secondary shrink-0">
                                            {triggerSourceLabel(run().trigger_source)}
                                          </Text>
                                          <Text class="text-xs text-foreground truncate flex-1">
                                            {run().error_message ||
                                              run().summary ||
                                              bt("triggers.runDone")}
                                          </Text>
                                        </View>
                                        <View class="flex-row items-center gap-2 shrink-0">
                                          <If when={duration().length > 0}>
                                            <Text class="text-xs text-ink-secondary tabular-nums">
                                              {duration()}
                                            </Text>
                                          </If>
                                          <Text class="text-xs text-ink-tertiary tabular-nums">
                                            {formatTriggerDateTime(run().started_at)}
                                          </Text>
                                        </View>
                                      </Button>

                                      <If when={isDetailOpen()}>
                                        <View
                                          testID={`bots-trigger-run-detail-${run().id}`}
                                          class="pl-3 pt-1 gap-1.5"
                                        >
                                          <If when={Boolean(run().summary)}>
                                            <Text class="text-xs text-ink-secondary">
                                              {run().summary}
                                            </Text>
                                          </If>
                                          <If when={Boolean(run().error_message)}>
                                            <View class="rounded-[6px] bg-destructive/12 p-2 gap-1.5">
                                              <Text class="text-xs font-mono text-destructive">
                                                {run().error_message ?? ""}
                                              </Text>
                                              <View class="flex-row justify-end">
                                                <ToneButton
                                                  size="sm"
                                                  variant="ghost"
                                                  label={
                                                    copiedErrorRunId() === run().id
                                                      ? bt("triggers.copiedErr")
                                                      : bt("triggers.copyErr")
                                                  }
                                                  testID={`bots-trigger-run-copy-err-${run().id}`}
                                                  onPress={() =>
                                                    void handleCopyError(
                                                      run().id,
                                                      run().error_message ?? "",
                                                    )
                                                  }
                                                />
                                              </View>
                                            </View>
                                          </If>
                                          <If
                                            when={
                                              Boolean(run().output_message_id) &&
                                              Boolean(targetThreadId()) &&
                                              Boolean(props.onJumpToMessage)
                                            }
                                          >
                                            <View class="flex-row justify-start">
                                              <ToneButton
                                                size="sm"
                                                variant="ghost"
                                                label={bt("triggers.jumpToMessage")}
                                                testID={`bots-trigger-run-jump-${run().id}`}
                                                onPress={() =>
                                                  props.onJumpToMessage?.(
                                                    targetThreadId(),
                                                    run().output_message_id!,
                                                  )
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
