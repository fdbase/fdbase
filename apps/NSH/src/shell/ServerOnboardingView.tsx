/**
 * ServerOnboardingView — Handles non-ready boot states and the 60-second QuickStart Wizard (ZC-27 + P2-1):
 * - `booting`: 3-stage local startup progress (PG17 -> Local Runtime -> Ready)
 * - `local_failed`: real error surface + Retry Local Server + switch to remote
 * - `onboarding`:
 *   - Mode 1 (`remote`): remote server sign-in (OIDC PKCE, Pair Code, API Token, Email/Password)
 *     with reactive `bootError` sync (fixes stale `errorMsg` on async OIDC / Edge errors),
 *     strict server-list update BEFORE `activeServerId` switch, and non-empty credential guard.
 *   - Mode 2 (`quickstart`): 3-step 60-second onboarding wizard:
 *     Step 1: One-click local AI tool probe (Ollama / Claude Code / Codex / ZCode) with strictly
 *             redacted provider summaries (NEVER plaintext API keys) + AES-256-GCM Vault import.
 *     Step 2: Create first workspace Space with quick preset names.
 *     Step 3: One-click enable 2 practical duty Bot templates (Daily Workspace Brief + KB & Todo Patrol).
 */
import { computed, effect, type JSX, Scroll, signal, Text, View } from "nsh";
import { Progress } from "nsh/base";
import { apiClient } from "../lib/api";
import { resolvedLocale, t } from "../lib/i18n";
import { nativeBridge } from "../lib/native";
import {
  activeServer,
  activeServerId,
  activeSpaceId,
  authToken,
  bootError,
  bootState,
  createSpace,
  hydrateBootstrapData,
  hydrateServersAndBootstrap,
  localServerStatus,
  pendingPairLink,
  pushToast,
  servers,
  switchServer,
} from "../lib/store";
import type {
  CreateBotRequest,
  LocalAiToolKind,
  RedactedProviderCandidate,
  ServerProbeResult,
} from "../lib/types";
import {
  G2,
  ToneBadge,
  ToneButton,
  ToneIcon,
  ToneInput,
  ToneSegmented,
  type ToneSegmentedItem,
  ToneSwitch,
} from "../ui";
import { shellText } from "./shellHelpers";

type BootStageStatus = "pending" | "active" | "done";

interface BootStageSpec {
  id: "pg17" | "runtime" | "ready";
  labelZh: string;
  labelEn: string;
  status: BootStageStatus;
}

function resolveBootStages(): { stages: BootStageSpec[]; progressPct: number } {
  const status = localServerStatus();
  const hasToken = Boolean(authToken());
  const isReady = bootState() === "ready";

  const hasPgReady =
    status.phase === "running" ||
    Boolean(status.url) ||
    Boolean(status.baseUrl) ||
    Boolean(status.ready);
  const hasRuntimeReady = status.phase === "running" && (hasToken || Boolean(status.ready));

  const pgStatus: BootStageStatus = hasPgReady ? "done" : "active";
  const runtimeStatus: BootStageStatus = hasRuntimeReady
    ? "done"
    : hasPgReady
      ? "active"
      : "pending";
  const readyStatus: BootStageStatus = isReady
    ? "done"
    : hasRuntimeReady
      ? "active"
      : "pending";

  const progressPct = isReady ? 100 : hasRuntimeReady ? 82 : hasPgReady ? 52 : 22;

  return {
    progressPct,
    stages: [
      { id: "pg17", labelZh: "PG17 数据库", labelEn: "PG17 Database", status: pgStatus },
      { id: "runtime", labelZh: "本地内核", labelEn: "Local Runtime", status: runtimeStatus },
      { id: "ready", labelZh: "就绪", labelEn: "Ready", status: readyStatus },
    ],
  };
}

export type OnboardingMode = "remote" | "quickstart";
export type QuickStartStep = 1 | 2 | 3;

export interface PresetDutyBotTemplate {
  slug: string;
  nameZh: string;
  nameEn: string;
  descZh: string;
  descEn: string;
  avatarEmoji: string;
  systemPrompt: string;
}

export const SPACE_PRESETS_ZH = [
  "个人知识库",
  "研发工程空间",
  "团队协作空间",
  "AI 实验空间",
] as const;

export const SPACE_PRESETS_EN = [
  "Personal Knowledge",
  "Engineering",
  "Team Workspace",
  "AI Lab",
] as const;

export const PRESET_DUTY_BOT_TEMPLATES: readonly PresetDutyBotTemplate[] = [
  {
    slug: "daily-workspace-brief",
    nameZh: "每日工作区简报 Bot",
    nameEn: "Daily Workspace Brief Bot",
    descZh: "每日汇总工作区新增页面、待办进展与关键变更，生成精炼晨间简报。",
    descEn: "Summarizes new pages, task progress, and key changes into a concise morning brief.",
    avatarEmoji: "DB",
    systemPrompt:
      "You are the Daily Workspace Brief Bot. Summarize recent workspace pages, key updates, and open priorities into a concise, actionable daily digest.",
  },
  {
    slug: "kb-todo-patrol",
    nameZh: "知识库与待办巡检 Bot",
    nameEn: "KB & Todo Patrol Bot",
    descZh: "定期巡检知识库过期条目、未闭环待办与潜在冲突，主动推送整理建议。",
    descEn: "Patrols stale knowledge entries and open tasks, surfacing cleanup recommendations.",
    avatarEmoji: "KP",
    systemPrompt:
      "You are the Knowledge Base & Todo Patrol Bot. Audit stale documents, unresolved todos, and inconsistent notes, and propose concrete cleanup actions.",
  },
];

export function formatToolKindLabel(kind: LocalAiToolKind): string {
  switch (kind) {
    case "ollama":
      return "Ollama";
    case "claude_code":
      return "Claude Code";
    case "codex":
      return "Codex";
    case "z_code":
      return "ZCode";
    default:
      return "OpenAI Compatible";
  }
}

export interface QuickStartOnboardingWizardProps {
  onComplete?: () => void;
}

export function QuickStartOnboardingWizard(props: QuickStartOnboardingWizardProps): JSX.Element {
  const isEn = () => resolvedLocale() === "en";
  const step = signal<QuickStartStep>(1);

  // Step 1: Local AI tool probe & Vault encrypted import
  const probingAi = signal(false);
  const importingAi = signal(false);
  const aiCandidates = signal<RedactedProviderCandidate[]>([]);
  const selectedIds = signal<Record<string, boolean>>({});
  const importedIds = signal<Record<string, boolean>>({});
  const step1Error = signal<string | null>(null);
  const probeDone = signal(false);

  // Step 2: Create first Space (per-field signal per NSH #7538)
  const spaceName = signal(isEn() ? "Personal Workspace" : "个人知识库");
  const creatingSpace = signal(false);
  const createdSpaceId = signal<string | null>(null);
  const createdSpaceName = signal<string | null>(null);
  const step2Error = signal<string | null>(null);

  // Step 3: 2 preset duty Bot templates
  const selectedBots = signal<Record<string, boolean>>({
    "daily-workspace-brief": true,
    "kb-todo-patrol": true,
  });
  const enablingBots = signal(false);
  const enabledBotSlugs = signal<string[]>([]);
  const step3Error = signal<string | null>(null);

  const handleProbeLocalAi = async () => {
    probingAi.set(true);
    step1Error.set(null);
    try {
      const found = await nativeBridge.localAiProbe();
      aiCandidates.set(found);
      const nextSel: Record<string, boolean> = {};
      for (const item of found) {
        nextSel[item.id] = true;
      }
      selectedIds.set(nextSel);
      probeDone.set(true);
    } catch (err) {
      step1Error.set(err instanceof Error ? err.message : String(err));
    } finally {
      probingAi.set(false);
    }
  };

  const toggleCandidate = (id: string, checked: boolean) => {
    selectedIds.update((prev) => ({ ...prev, [id]: checked }));
  };

  const selectedCandidateCount = () =>
    aiCandidates().filter((c) => Boolean(selectedIds()[c.id]) && !importedIds()[c.id]).length;

  const handleImportSelectedAi = async () => {
    const targets = aiCandidates().filter(
      (c) => Boolean(selectedIds()[c.id]) && !importedIds()[c.id],
    );
    if (targets.length === 0) {
      step.set(2);
      return;
    }
    importingAi.set(true);
    step1Error.set(null);
    let successCount = 0;
    try {
      for (const item of targets) {
        const res = await nativeBridge.localAiImportProvider({
          candidateId: item.id,
          serverId: activeServerId() || "local",
          isDefault: successCount === 0,
        });
        if (res.imported) {
          successCount += 1;
          importedIds.update((prev) => ({ ...prev, [item.id]: true }));
        }
      }
      pushToast({
        title: isEn()
          ? `Imported ${successCount} provider(s) into Vault`
          : `已加密导入 ${successCount} 个本机模型配置至 Vault`,
        severity: "success",
      });
    } catch (err) {
      step1Error.set(err instanceof Error ? err.message : String(err));
    } finally {
      importingAi.set(false);
    }
  };

  const handleCreateFirstSpace = async () => {
    const cleanName = spaceName().trim();
    if (!cleanName) {
      step2Error.set(isEn() ? "Please enter a workspace name." : "请输入工作空间名称。");
      return;
    }
    creatingSpace.set(true);
    step2Error.set(null);
    try {
      const created = await createSpace(cleanName);
      if (!created) {
        step2Error.set(
          isEn()
            ? "Failed to create Space. Please check server connection."
            : "创建工作空间失败，请检查实例连接状态。",
        );
        return;
      }
      createdSpaceId.set(created.id);
      createdSpaceName.set(created.name);
      pushToast({
        title: isEn() ? `Space "${created.name}" created` : `已创建工作空间「${created.name}」`,
        severity: "success",
      });
      step.set(3);
    } catch (err) {
      step2Error.set(err instanceof Error ? err.message : String(err));
    } finally {
      creatingSpace.set(false);
    }
  };

  const toggleBotTemplate = (slug: string, checked: boolean) => {
    selectedBots.update((prev) => ({ ...prev, [slug]: checked }));
  };

  const handleFinishWizard = async () => {
    const chosen = PRESET_DUTY_BOT_TEMPLATES.filter((tpl) => Boolean(selectedBots()[tpl.slug]));
    const targetSpaceId = createdSpaceId() || activeSpaceId() || "default";
    enablingBots.set(true);
    step3Error.set(null);
    const createdSlugs: string[] = [];
    try {
      for (const tpl of chosen) {
        const payload: CreateBotRequest = {
          slug: tpl.slug,
          name: isEn() ? tpl.nameEn : tpl.nameZh,
          description: isEn() ? tpl.descEn : tpl.descZh,
          system_prompt: tpl.systemPrompt,
          avatar_emoji: tpl.avatarEmoji,
          enabled: true,
        };
        await apiClient.createBot(targetSpaceId, payload);
        createdSlugs.push(tpl.slug);
      }
      enabledBotSlugs.set(createdSlugs);
      pushToast({
        title: isEn()
          ? `Quickstart complete (${createdSlugs.length} duty bots enabled)`
          : `60 秒开箱完成，已启用 ${createdSlugs.length} 个值班 Bot`,
        severity: "success",
      });
      if (props.onComplete) {
        props.onComplete();
      } else {
        bootState.set("ready");
      }
    } catch (err) {
      step3Error.set(err instanceof Error ? err.message : String(err));
    } finally {
      enablingBots.set(false);
    }
  };

  const presets = () => (isEn() ? SPACE_PRESETS_EN : SPACE_PRESETS_ZH);

  return (
    <View testID="quickstart-wizard" style={G2} class="rounded-[16px] bg-surface p-5 gap-4">
      {/* 3-Step Indicator */}
      <View testID="wizard-step-indicator" class="flex-row items-center justify-between gap-2">
        <View class="flex-row items-center gap-2">
          <ToneBadge
            label={isEn() ? `Step ${step()} / 3` : `步骤 ${step()} / 3`}
            tone="accent"
          />
          <Text class="text-sm font-semibold text-foreground">
            {step() === 1
              ? isEn()
                ? "Detect Local AI Tools"
                : "一键探测本机 AI 工具"
              : step() === 2
                ? isEn()
                  ? "Create Your First Space"
                  : "创建首个工作空间 Space"
                : isEn()
                  ? "Enable Preset Duty Bots"
                  : "启用预置实用值班 Bot"}
          </Text>
        </View>
        <ToneBadge label="AES-256-GCM Vault" tone="neutral" />
      </View>

      {/* Step 1: Probe & Import Local AI Providers */}
      <If when={step() === 1}>
        <View testID="wizard-step-1" class="gap-3">
          <Text class="text-xs text-ink-secondary">
            {isEn()
              ? "Detect Ollama, Claude Code, Codex, and ZCode locally. Only redacted metadata is shown; keys are encrypted directly into Vault without plaintext exposure."
              : "一键探测本机 Ollama / Claude Code / Codex / ZCode 配置。界面仅展示脱敏摘要，密钥全程在 Rust 层经 AES-256-GCM Vault 加密导入，零明文暴露。"}
          </Text>

          <View class="flex-row items-center justify-between gap-2">
            <ToneButton
              variant="secondary"
              size="sm"
              label={isEn() ? "Probe Local AI Tools" : "一键探测本机 AI 工具"}
              busy={probingAi()}
              testID="wizard-probe-ai-btn"
              onPress={() => void handleProbeLocalAi()}
            />
            <If when={probeDone()}>
              <Text testID="wizard-probe-count" class="text-xs text-ink-tertiary tabular-nums">
                {isEn()
                  ? `Detected ${aiCandidates().length} tool(s)`
                  : `已探测到 ${aiCandidates().length} 个本机工具`}
              </Text>
            </If>
          </View>

          <If when={probeDone() && aiCandidates().length === 0}>
            <View
              testID="wizard-probe-empty"
              style={G2}
              class="rounded-[12px] bg-background border border-border p-3"
            >
              <Text class="text-xs text-ink-secondary">
                {isEn()
                  ? "No local AI tool configs detected. You can skip and configure providers later in Settings."
                  : "未探测到本机 AI 工具配置，可直接进入下一步，稍后在设置中配置模型。"}
              </Text>
            </View>
          </If>

          <If when={aiCandidates().length > 0}>
            <View testID="wizard-ai-candidate-list" class="gap-2">
              <Each of={aiCandidates()} key={(c) => c.id}>
                {(cand) => {
                  const isChecked = () => Boolean(selectedIds()[cand().id]);
                  const isImported = () => Boolean(importedIds()[cand().id]);
                  return (
                    <View
                      testID={`wizard-ai-card-${cand().id}`}
                      style={G2}
                      class="rounded-[12px] bg-background border border-border px-3.5 py-2.5 flex-row items-center justify-between gap-3"
                    >
                      <View class="flex-1 min-w-0 gap-1">
                        <View class="flex-row items-center gap-1.5 flex-wrap">
                          <Text class="text-sm font-medium text-foreground">{cand().name}</Text>
                          <ToneBadge label={formatToolKindLabel(cand().sourceTool)} tone="neutral" />
                          <If when={cand().hasApiKey}>
                            <ToneBadge
                              label={isEn() ? "Key Detected" : "密钥已检测"}
                              tone="accent"
                            />
                          </If>
                          <If when={isImported()}>
                            <ToneBadge
                              label={isEn() ? "Vault Imported" : "已加密导入"}
                              tone="success"
                            />
                          </If>
                        </View>
                        <Text class="text-xs font-mono text-ink-tertiary truncate">
                          {cand().baseUrl}
                        </Text>
                        <Text class="text-xs text-ink-secondary tabular-nums">
                          {isEn()
                            ? `${cand().models.length} model(s) · default: ${cand().defaultModel}`
                            : `${cand().models.length} 个模型 · 默认：${cand().defaultModel}`}
                        </Text>
                      </View>
                      <ToneSwitch
                        checked={isChecked()}
                        disabled={isImported() || importingAi()}
                        accessibilityLabel={cand().name}
                        testID={`wizard-ai-toggle-${cand().id}`}
                        onChange={(next) => toggleCandidate(cand().id, next)}
                      />
                    </View>
                  );
                }}
              </Each>
            </View>
          </If>

          <If when={Boolean(step1Error())}>
            <Text testID="wizard-step1-error" class="text-xs text-destructive">
              {step1Error() ?? ""}
            </Text>
          </If>

          <View class="flex-row items-center justify-between gap-2 pt-1">
            <ToneButton
              variant="ghost"
              size="sm"
              label={isEn() ? "Skip Step" : "跳过此步"}
              testID="wizard-step1-next-btn"
              onPress={() => step.set(2)}
            />
            <View class="flex-row items-center gap-2">
              <If when={selectedCandidateCount() > 0}>
                <ToneButton
                  variant="primary"
                  size="sm"
                  label={
                    isEn()
                      ? `Encrypt & Import (${selectedCandidateCount()})`
                      : `一键加密导入 (${selectedCandidateCount()})`
                  }
                  busy={importingAi()}
                  testID="wizard-import-ai-btn"
                  onPress={() => void handleImportSelectedAi()}
                />
              </If>
              <If when={selectedCandidateCount() === 0 && probeDone()}>
                <ToneButton
                  variant="primary"
                  size="sm"
                  label={isEn() ? "Next Step" : "下一步"}
                  testID="wizard-step1-continue-btn"
                  onPress={() => step.set(2)}
                />
              </If>
            </View>
          </View>
        </View>
      </If>

      {/* Step 2: Create First Workspace Space */}
      <If when={step() === 2}>
        <View testID="wizard-step-2" class="gap-3">
          <Text class="text-xs text-ink-secondary">
            {isEn()
              ? "Spaces organize your knowledge pages, tables, files, memory, and duty bots."
              : "工作空间用于隔离与组织你的知识页面、多维表、文件、记忆与值班 Bot。"}
          </Text>

          <ToneInput
            label={isEn() ? "Space Name" : "工作空间名称"}
            value={spaceName()}
            placeholder={isEn() ? "e.g. Personal Knowledge" : "例如：个人知识库"}
            testID="wizard-space-name-input"
            onChange={(v) => spaceName.set(v)}
          />

          <View class="flex-row items-center gap-1.5 flex-wrap">
            <Each of={presets()} key={(p) => p}>
              {(preset, idx) => (
                <ToneButton
                  variant="ghost"
                  size="sm"
                  label={preset()}
                  testID={`wizard-space-preset-${idx()}`}
                  onPress={() => spaceName.set(preset())}
                />
              )}
            </Each>
          </View>

          <If when={Boolean(createdSpaceName())}>
            <View testID="wizard-space-created-badge" class="flex-row items-center gap-2">
              <ToneBadge
                label={
                  isEn()
                    ? `Created: ${createdSpaceName()}`
                    : `已创建：${createdSpaceName()}`
                }
                tone="success"
              />
            </View>
          </If>

          <If when={Boolean(step2Error())}>
            <Text testID="wizard-step2-error" class="text-xs text-destructive">
              {step2Error() ?? ""}
            </Text>
          </If>

          <View class="flex-row items-center justify-between gap-2 pt-1">
            <ToneButton
              variant="ghost"
              size="sm"
              label={isEn() ? "Back" : "上一步"}
              testID="wizard-step2-back-btn"
              onPress={() => step.set(1)}
            />
            <View class="flex-row items-center gap-2">
              <ToneButton
                variant="ghost"
                size="sm"
                label={isEn() ? "Use Default" : "使用默认空间"}
                testID="wizard-step2-skip-btn"
                onPress={() => step.set(3)}
              />
              <ToneButton
                variant="primary"
                size="sm"
                label={isEn() ? "Create Space & Next" : "创建并继续"}
                busy={creatingSpace()}
                testID="wizard-create-space-btn"
                onPress={() => void handleCreateFirstSpace()}
              />
            </View>
          </View>
        </View>
      </If>

      {/* Step 3: Enable 2 Preset Duty Bot Templates */}
      <If when={step() === 3}>
        <View testID="wizard-step-3" class="gap-3">
          <Text class="text-xs text-ink-secondary">
            {isEn()
              ? "Select practical duty bot templates to activate immediately in your workspace."
              : "勾选一键启用 2 个预置实用值班 Bot 模板，开箱即刻开始为你值守工作区。"}
          </Text>

          <View class="gap-2">
            <Each of={PRESET_DUTY_BOT_TEMPLATES} key={(tpl) => tpl.slug}>
              {(tpl) => (
                <View
                  testID={`wizard-bot-card-${tpl().slug}`}
                  style={G2}
                  class="rounded-[12px] bg-background border border-border px-3.5 py-3 flex-row items-center justify-between gap-3"
                >
                  <View class="flex-1 min-w-0 gap-1">
                    <View class="flex-row items-center gap-1.5">
                      <Text class="text-sm font-medium text-foreground">
                        {`${tpl().avatarEmoji} ${isEn() ? tpl().nameEn : tpl().nameZh}`}
                      </Text>
                    </View>
                    <Text class="text-xs text-ink-secondary">
                      {isEn() ? tpl().descEn : tpl().descZh}
                    </Text>
                  </View>
                  <ToneSwitch
                    checked={Boolean(selectedBots()[tpl().slug])}
                    disabled={enablingBots()}
                    accessibilityLabel={isEn() ? tpl().nameEn : tpl().nameZh}
                    testID={`wizard-bot-toggle-${tpl().slug}`}
                    onChange={(next) => toggleBotTemplate(tpl().slug, next)}
                  />
                </View>
              )}
            </Each>
          </View>

          <If when={enabledBotSlugs().length > 0}>
            <Text testID="wizard-bots-enabled-summary" class="text-xs text-ink-secondary">
              {isEn()
                ? `Enabled: ${enabledBotSlugs().join(", ")}`
                : `已启用：${enabledBotSlugs().join("、")}`}
            </Text>
          </If>

          <If when={Boolean(step3Error())}>
            <Text testID="wizard-step3-error" class="text-xs text-destructive">
              {step3Error() ?? ""}
            </Text>
          </If>

          <View class="flex-row items-center justify-between gap-2 pt-1">
            <ToneButton
              variant="ghost"
              size="sm"
              label={isEn() ? "Back" : "上一步"}
              testID="wizard-step3-back-btn"
              onPress={() => step.set(2)}
            />
            <ToneButton
              variant="primary"
              size="sm"
              label={isEn() ? "Activate & Enter Workbench" : "一键启用并进入工作台"}
              busy={enablingBots()}
              testID="wizard-finish-btn"
              onPress={() => void handleFinishWizard()}
            />
          </View>
        </View>
      </If>
    </View>
  );
}

export interface ServerOnboardingViewProps {
  initialMode?: OnboardingMode;
  onQuickStartComplete?: () => void;
}

export function ServerOnboardingView(props?: ServerOnboardingViewProps): JSX.Element {
  const isEn = () => resolvedLocale() === "en";
  const initialSrv = activeServer();
  const mode = signal<OnboardingMode>(props?.initialMode ?? "remote");
  const origin = signal(initialSrv && !initialSrv.isLocal ? initialSrv.origin : "");
  const pairCode = signal("");
  const apiToken = signal("");
  const email = signal("");
  const password = signal("");
  const busy = signal(false);
  const probing = signal(false);
  const oidcBusySlug = signal<string | null>(null);
  const oidcPending = signal(false);
  const probed = signal<ServerProbeResult | null>(null);
  const localError = signal<string | null>(null);
  // Fix ZC-27: reactive derived error surfaces both local validation errors and async `bootError` updates
  const errorMsg = computed<string | null>(() => localError() ?? bootError());
  const isOidcPending = computed<boolean>(() => oidcPending() && !bootError());
  const bootProgress = computed(() => resolveBootStages());

  // Apply incoming `fdb://pair` deep-link parameters automatically
  effect(() => {
    const pair = pendingPairLink();
    if (!pair) return;
    mode.set("remote");
    if (pair.origin) origin.set(pair.origin);
    if (pair.code) pairCode.set(pair.code);
  });

  const modeItems = (): readonly ToneSegmentedItem<OnboardingMode>[] => [
    {
      value: "remote",
      label: isEn() ? "Connect Server" : "连接远端实例",
      testID: "onboarding-mode-remote",
    },
    {
      value: "quickstart",
      label: isEn() ? "60s Quickstart" : "60 秒开箱引导",
      testID: "onboarding-mode-quickstart",
    },
  ];

  const normalizeOrigin = (): string | null => {
    const targetOrigin = origin().trim().replace(/\/$/, "");
    if (!targetOrigin.startsWith("http://") && !targetOrigin.startsWith("https://")) {
      localError.set(t("onboarding.invalidUrl"));
      return null;
    }
    return targetOrigin;
  };

  const upsertAndSelectRemoteServer = async (targetOrigin: string) => {
    const current = activeServer();
    const pair = pendingPairLink();
    const saved = await nativeBridge.serversUpsert({
      id: current && !current.isLocal ? current.id : undefined,
      name:
        current && !current.isLocal && current.name
          ? current.name
          : targetOrigin.replace(/^https?:\/\//, ""),
      origin: targetOrigin,
      pinnedSpkiSha256: pair?.origin === targetOrigin ? (pair.fingerprint ?? null) : undefined,
    });
    // CRITICAL: update `servers` signal BEFORE setting `activeServerId` so apiClient.getOrigin()
    // resolves the target remote server immediately instead of falling back to 127.0.0.1!
    servers.update((list) => [...list.filter((s) => s.id !== saved.id), saved]);
    activeServerId.set(saved.id);
    return saved;
  };

  const handleProbe = async () => {
    const targetOrigin = normalizeOrigin();
    if (!targetOrigin) return;
    probing.set(true);
    bootError.set(null);
    localError.set(null);
    try {
      const res = await nativeBridge.serversProbe(targetOrigin);
      probed.set(res);
      if (!res.reachable) {
        localError.set(res.error ?? t("onboarding.connectFailed"));
      }
    } catch (err) {
      localError.set(err instanceof Error ? err.message : String(err));
    } finally {
      probing.set(false);
    }
  };

  const handleOidcLogin = async (providerSlug: string) => {
    const targetOrigin = normalizeOrigin();
    if (!targetOrigin) return;
    oidcBusySlug.set(providerSlug);
    bootError.set(null);
    localError.set(null);
    try {
      const saved = await upsertAndSelectRemoteServer(targetOrigin);
      const started = await nativeBridge.oidcStart(saved.id, providerSlug);
      oidcPending.set(true);
      await nativeBridge.openExternal(started.loginUrl);
    } catch (err) {
      oidcPending.set(false);
      localError.set(err instanceof Error ? err.message : t("onboarding.oidcFailed"));
    } finally {
      oidcBusySlug.set(null);
    }
  };

  const connectRemote = async () => {
    const targetOrigin = normalizeOrigin();
    if (!targetOrigin) return;

    const cleanPair = pairCode().trim();
    const cleanToken = apiToken().trim();
    const cleanEmail = email().trim();
    const rawPassword = password();

    busy.set(true);
    bootError.set(null);
    localError.set(null);
    try {
      const probe = await nativeBridge.serversProbe(targetOrigin);
      probed.set(probe);
      if (!probe.reachable) {
        localError.set(probe.error ?? t("onboarding.connectFailed"));
        return;
      }

      if (!cleanPair && !cleanToken && !(cleanEmail && rawPassword)) {
        localError.set(t("onboarding.credentialsRequired"));
        return;
      }

      const saved = await upsertAndSelectRemoteServer(targetOrigin);

      let token = "";
      if (cleanPair) {
        const res = await apiClient.redeemPairCode(cleanPair);
        token = res.token;
      } else if (cleanToken) {
        authToken.set(cleanToken);
        try {
          await apiClient.getMe();
          token = cleanToken;
        } catch (err) {
          authToken.set(null);
          throw err;
        }
      } else if (cleanEmail && rawPassword) {
        const res = await apiClient.loginWithPassword(cleanEmail, rawPassword);
        token = res.token;
      }

      if (!token) {
        localError.set(t("onboarding.credentialsRequired"));
        return;
      }

      await nativeBridge.vaultSetSecret(`server:${saved.id}:token`, token);
      servers.update((list) =>
        list.map((s) => (s.id === saved.id ? { ...s, hasToken: true } : s)),
      );
      authToken.set(token);
      pendingPairLink.set(null);
      await hydrateBootstrapData();
    } catch (err) {
      localError.set(err instanceof Error ? err.message : String(err));
    } finally {
      busy.set(false);
    }
  };

  return (
    <View testID="server-onboarding-view" class="flex-1 bg-background items-center justify-center p-8">
      <If when={bootState() === "booting"}>
        <View
          testID="boot-loading-state"
          style={G2}
          class="w-[380px] max-w-full rounded-[16px] bg-surface p-5 gap-4"
        >
          <View class="gap-1">
            <Text class="text-base font-semibold text-foreground">
              {t("onboarding.booting")}
            </Text>
            <Text class="text-xs text-ink-secondary">
              {shellText(
                "正在按序初始化本地数据库与工作区内核",
                "Initializing embedded database and local runtime",
              )}
            </Text>
          </View>

          <Progress
            value={bootProgress().progressPct}
            accessibilityLabel={t("onboarding.booting")}
            trackClass="h-1.5 w-full rounded-full bg-tint-field overflow-hidden"
            indicatorClass="h-full rounded-full bg-foreground"
          />

          <View class="gap-2">
            <Each of={bootProgress().stages} key={(s) => s.id}>
              {(stage) => (
                <View
                  testID={`boot-stage-${stage().id}`}
                  class="flex-row items-center justify-between gap-2"
                >
                  <View class="flex-row items-center gap-2 min-w-0 flex-1">
                    <If
                      when={stage().status === "done"}
                      else={
                        <View
                          class={`h-2 w-2 rounded-full shrink-0 ${
                            stage().status === "active"
                              ? "bg-foreground"
                              : "bg-tint-strong"
                          }`}
                        />
                      }
                    >
                      <ToneIcon name="check" size={14} class="tint-added shrink-0" />
                    </If>
                    <Text
                      class={`text-xs truncate ${
                        stage().status === "pending"
                          ? "text-ink-tertiary"
                          : "font-medium text-foreground"
                      }`}
                    >
                      {shellText(stage().labelZh, stage().labelEn)}
                    </Text>
                  </View>
                  <Text class="text-xs text-ink-tertiary shrink-0">
                    {stage().status === "done"
                      ? shellText("已完成", "Done")
                      : stage().status === "active"
                        ? shellText("进行中", "Running")
                        : shellText("等待", "Pending")}
                  </Text>
                </View>
              )}
            </Each>
          </View>
        </View>
      </If>

      <If when={bootState() === "local_failed"}>
        <View testID="boot-local-failed-state" class="w-[400px] max-w-full gap-4">
          <Text class="text-xl font-semibold text-foreground">{t("onboarding.localFailedTitle")}</Text>
          <View style={G2} class="rounded-[16px] bg-surface p-4 gap-3">
            <If when={Boolean(bootError())}>
              <Text class="text-xs text-destructive">{bootError()}</Text>
            </If>
            <View class="flex-row items-center justify-between gap-2 pt-1">
              <ToneButton
                variant="ghost"
                label={t("onboarding.title")}
                testID="local-failed-connect-remote-btn"
                onPress={() => {
                  mode.set("remote");
                  bootState.set("onboarding");
                }}
              />
              <ToneButton
                variant="primary"
                label={t("onboarding.retryLocal")}
                testID="local-failed-retry-btn"
                onPress={() => void hydrateServersAndBootstrap("local")}
              />
            </View>
          </View>
        </View>
      </If>

      <If when={bootState() === "onboarding"}>
        <Scroll class="w-full max-w-[540px]" contentClass="gap-4 py-2">
          <View class="flex-row items-center justify-between gap-3">
            <Text class="text-xl font-semibold text-foreground">
              {mode() === "quickstart"
                ? isEn()
                  ? "60-Second Quickstart"
                  : "FDBase 60 秒开箱引导"
                : t("onboarding.title")}
            </Text>
            <ToneSegmented
              items={modeItems()}
              value={mode}
              accessibilityLabel={isEn() ? "Onboarding mode" : "引导模式切换"}
              onChange={(next) => mode.set(next)}
            />
          </View>

          <If when={mode() === "quickstart"}>
            <QuickStartOnboardingWizard onComplete={props?.onQuickStartComplete} />
          </If>

          <If when={mode() === "remote"}>
            <View style={G2} class="rounded-[16px] bg-surface p-4 gap-3">
              <View class="flex-row items-end gap-2">
                <ToneInput
                  label={t("onboarding.serverUrl")}
                  value={origin()}
                  placeholder="https://fdbase.example.com"
                  testID="onboarding-origin-input"
                  class="flex-1"
                  onChange={(v) => origin.set(v)}
                />
                <ToneButton
                  variant="secondary"
                  size="sm"
                  label={t("onboarding.probeServer")}
                  busy={probing()}
                  testID="onboarding-probe-btn"
                  onPress={() => void handleProbe()}
                />
              </View>

              <If when={Boolean(probed()?.oidcProviders && probed()!.oidcProviders!.length > 0)}>
                <View class="gap-1.5" testID="onboarding-oidc-providers">
                  <Each of={probed()?.oidcProviders ?? []} key={(p) => p.slug}>
                    {(prov) => (
                      <ToneButton
                        variant="secondary"
                        label={t("settings.servers.oidcLogin", { name: prov().name })}
                        busy={oidcBusySlug() === prov().slug}
                        testID={`onboarding-oidc-${prov().slug}`}
                        onPress={() => void handleOidcLogin(prov().slug)}
                      />
                    )}
                  </Each>
                  <If when={isOidcPending()}>
                    <Text class="text-xs text-ink-secondary">{t("onboarding.oidcPending")}</Text>
                  </If>
                </View>
              </If>

              <ToneInput
                label={t("onboarding.pairCode")}
                value={pairCode()}
                placeholder={t("onboarding.pairCodePlaceholder")}
                testID="onboarding-pair-code-input"
                onChange={(v) => pairCode.set(v)}
              />
              <ToneInput
                label={t("onboarding.apiToken")}
                value={apiToken()}
                masked={true}
                placeholder={t("onboarding.apiTokenPlaceholder")}
                testID="onboarding-api-token-input"
                onChange={(v) => apiToken.set(v)}
              />
              <View class="flex-row gap-2">
                <ToneInput
                  label={t("onboarding.email")}
                  value={email()}
                  placeholder="name@company.com"
                  testID="onboarding-email-input"
                  class="flex-1"
                  onChange={(v) => email.set(v)}
                />
                <ToneInput
                  label={t("onboarding.password")}
                  value={password()}
                  masked={true}
                  placeholder={t("onboarding.password")}
                  testID="onboarding-password-input"
                  class="flex-1"
                  onChange={(v) => password.set(v)}
                />
              </View>
              <If when={Boolean(errorMsg())}>
                <Text testID="onboarding-error" class="text-xs text-destructive">
                  {errorMsg()}
                </Text>
              </If>
              <View class="flex-row items-center justify-between pt-1">
                <ToneButton
                  variant="ghost"
                  label={t("onboarding.backLocal")}
                  testID="onboarding-back-local-btn"
                  onPress={() => void switchServer("local")}
                />
                <ToneButton
                  variant="primary"
                  label={t("onboarding.connect")}
                  busy={busy()}
                  testID="onboarding-connect-btn"
                  onPress={() => void connectRemote()}
                />
              </View>
            </View>
          </If>
        </Scroll>
      </If>
    </View>
  );
}
